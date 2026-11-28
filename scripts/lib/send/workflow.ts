import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PreconditionError } from '../errors.ts';
import { writeFileInWorkspace } from '../fsafe.ts';
import { sanitizeDeep } from '../sanitize.ts';
import type { Delivery, DeliveryRecipient, PipelineConfig, Sender, SenderContext, SenderPreflight } from '../types.ts';
import { audienceHash, batchHashes, batchSizes, getAudience } from './audience.ts';
import type { AudienceRecipient } from './audience.ts';
import { checkDns, checkOverrides, hash, HOUR, normalizedAddress, quietUntil } from './campaign.ts';
import type { Campaign, TxtResolver } from './campaign.ts';
import {
  batchesFor, ensureCampaign, initialState, latestPlan, readJournal, requireDeliveryAccount, RESOLVED_NOT_SENT,
  saver, testsFor, transaction,
} from './records.ts';
import type { BatchRow, PlanRow, TestRow } from './records.ts';
import {
  currentAccount, hasVerifiedSend, pullSuppressions, reconcile, requireAccountRef, requireTerminal, suppressionCursor,
} from './reconcile.ts';

export interface Sending {
  db: DatabaseSync;
  sender: Sender;
  ctx: SenderContext;
  config: PipelineConfig;
  campaign: Campaign;
  resolver: TxtResolver;
  maskKey: string | undefined;
}

async function preflight(run: Sending) {
  const { config, campaign, sender, ctx, resolver } = run;
  const content = { ...campaign.content, scheduled_at: quietUntil(ctx.now(), config.sending.quiet_hours) };
  const checks = await sender.preflight(ctx, content);
  validatePreflight(checks);
  // With no credentials, a local-only plan still works without making any network request.
  const credentials = sender.envKeys.filter((key) => key !== 'MASK_HMAC_KEY');
  const dns = credentials.length > 0 && credentials.every((key) => !ctx.env[key])
    ? [] : await checkDns(content, resolver);
  const scheduled = content.scheduled_at ? [`Quiet hours end at ${content.scheduled_at}.`] : [];
  return {
    content,
    checks: { ...checks, warnings: [...campaign.warnings, ...checks.warnings, ...dns, ...scheduled] },
  };
}

function validatePreflight(checks: SenderPreflight): void {
  if (checks.daily_cap !== null && (!Number.isSafeInteger(checks.daily_cap) || checks.daily_cap < 1)) {
    throw new Error('The provider returned an invalid daily cap.');
  }
}

function requirePreflight(checks: SenderPreflight): void {
  if (checks.problems.length) throw new PreconditionError(`Provider preflight refused delivery. ${checks.problems.join(' ')}`);
}

interface PlanDetails {
  first_batch: number;
  batch_hashes: string[];
}

function planTime(now: Date, previous?: PlanRow): string {
  return new Date(Math.max(now.getTime(), previous ? Date.parse(previous.created_at) + 1 : 0)).toISOString();
}

export async function planCampaign(run: Sending) {
  const { db, campaign, ctx } = run;
  checkOverrides(db, ctx.workspace);
  const now = ctx.now();
  const key = requireMaskKey(run);
  const audience = getAudience(db, campaign, now);
  const completed = db.prepare("SELECT 1 FROM campaigns WHERE provider = ? AND status = 'completed' LIMIT 1").get(campaign.provider);
  const warmup = !completed || audience.mailed * 2 < audience.recipients.length;
  const { content, checks } = await preflight(run);
  const recent = batchesFor(db, campaign.id).at(-1);
  const unfinished = recent?.state !== 'submitted' && recent?.note !== RESOLVED_NOT_SENT ? recent : undefined;
  const original = latestPlan(db, campaign.id);
  const first = recent && recent.state !== 'submitted' ? recent.batch_no : (recent?.batch_no ?? 0) + 1;
  let ordered = audience.recipients;
  let sizes = batchSizes(ordered.length, campaign.batches, warmup, checks.daily_cap, first);
  if (unfinished) {
    requireTerminal(unfinished);
    if (!original || unfinished.plan_id !== original.id || original.content_hash !== campaign.contentHash) {
      throw new PreconditionError('An unfinished delivery already owns this campaign.');
    }
    const saved = readPlan(ctx.workspace, original);
    const queued = queuedAddresses(db, unfinished);
    const batch = ordered.filter(({ email }) => queued.has(email));
    verifyAudience(batch, saved.batch_hashes[first - saved.first_batch], unfinished.planned_count, key);
    ordered = [...batch, ...ordered.filter(({ email }) => !queued.has(email))];
    sizes = [batch.length, ...batchSizes(ordered.length - batch.length, campaign.batches, warmup, checks.daily_cap, first + 1)];
  }
  const cap = checks.daily_cap;
  if (cap !== null && [...campaign.batches, ...sizes].some((size) => size > cap)) {
    throw new PreconditionError('A planned batch exceeds the daily cap.', 'Set smaller batches and make a new plan.');
  }
  const audienceHashForPlan = audienceHash(ordered, key);
  const hashes = batchHashes(ordered, sizes, key);
  const id = hash([campaign.id, campaign.contentHash, audienceHashForPlan, sizes]).slice(0, 16);
  const created_at = planTime(now, original);
  const result = {
    campaign: campaign.id, provider: campaign.provider, list: campaign.list, plan_id: id,
    content_hash: campaign.contentHash, audience_hash: audienceHashForPlan, counts: audience.counts, batches: sizes, first_batch: first, next_batch: first,
    scheduled_at: content.scheduled_at, preflight: checks, created_at,
  };
  const relativeDir = path.join('output', 'campaigns', campaign.id);
  const file = `plan-${created_at.replaceAll(':', '')}.json`;
  const relative = path.join(relativeDir, file);
  let published: string | undefined;
  try {
    transaction(db, () => {
      ensureCampaign(db, campaign, created_at);
      published = writeFileInWorkspace(path.join(ctx.workspace, relativeDir), file, JSON.stringify(sanitizeDeep({
        ...result, batch_hashes: hashes,
      }), null, 2) + '\n', { workspace: ctx.workspace });
      db.prepare(`
        INSERT INTO campaign_plans (id, campaign_id, content_hash, audience_hash, audience_count, batches, plan_file, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET plan_file = excluded.plan_file, created_at = excluded.created_at`)
        .run(id, campaign.id, campaign.contentHash, audienceHashForPlan, sizes.reduce((sum, size) => sum + size, 0), JSON.stringify(sizes), relative, created_at);
      if (unfinished && unfinished.plan_id !== id) {
        db.prepare('UPDATE campaign_batches SET plan_id = ? WHERE campaign_id = ? AND batch_no = ?')
          .run(id, campaign.id, unfinished.batch_no);
      }
    });
  } catch (err) {
    if (published) fs.rmSync(published, { force: true });
    throw err;
  }
  return { ...result, samples: audience.samples, plan_file: relative };
}

function readPlan(workspace: string, plan: PlanRow): PlanDetails {
  const dir = path.join('output', 'campaigns', plan.campaign_id);
  const file = path.join(workspace, plan.plan_file);
  try {
    if (path.dirname(plan.plan_file) !== dir || !/^plan-[\dTZ.-]+\.json$/.test(path.basename(file)) ||
        fs.realpathSync(file) !== path.join(fs.realpathSync(workspace), plan.plan_file)) throw new Error();
    const details = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (details.plan_id !== plan.id || details.audience_hash !== plan.audience_hash || details.content_hash !== plan.content_hash ||
        !Number.isSafeInteger(details.first_batch) || details.first_batch < 1 ||
        !Array.isArray(details.batch_hashes) || details.batch_hashes.length !== JSON.parse(plan.batches).length ||
        details.batch_hashes.some((digest: unknown) => typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))) throw new Error();
    return details;
  } catch {
    throw new PreconditionError('The saved plan file is missing or invalid.', 'Run send plan again.');
  }
}

function configuredPrefix(config: Record<string, unknown>): string {
  const prefix = config.list_prefix ?? 'edp';
  if (typeof prefix !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(prefix)) {
    throw new PreconditionError('provider list_prefix must use letters, digits, underscores or hyphens.');
  }
  return prefix;
}

function providerRecipients(recipients: DeliveryRecipient[], usesName: boolean): DeliveryRecipient[] {
  return recipients.map(({ email, name }) => ({ email, name: usesName ? name : null }));
}

function deliveryHash(run: Sending, recipients: DeliveryRecipient[]): string {
  return hash([run.campaign.contentHash, recipients, run.ctx.config.name_attribute ?? null]);
}

function requireAllowance(run: Sending, count: number, checks: SenderPreflight): void {
  const day = run.ctx.now().toISOString().slice(0, 10);
  const { used } = run.db.prepare(`
    SELECT
      (SELECT COALESCE(SUM(b.planned_count), 0) FROM campaign_batches b JOIN campaigns c ON c.id = b.campaign_id
        WHERE c.provider = ? AND substr(b.requested_at, 1, 10) = ?) +
      (SELECT COALESCE(SUM(t.recipients), 0) FROM campaign_tests t JOIN campaigns c ON c.id = t.campaign_id
        WHERE c.provider = ? AND substr(json_extract(t.provider_state, '$._local.requested_at'), 1, 10) = ?) AS used`)
    .get(run.sender.name, day, run.sender.name, day)!;
  if (checks.daily_cap !== null && Number(used) + count > checks.daily_cap) {
    throw new PreconditionError('The delivery would exceed the provider daily cap.', 'Wait for the next UTC day or replan with smaller batches.');
  }
  if (checks.credits_left !== null && count > checks.credits_left) {
    throw new PreconditionError('The provider has too few credits for this delivery.');
  }
}

async function submit(run: Sending, row: BatchRow | TestRow, content: Delivery['content'], recipients: DeliveryRecipient[]) {
  const { db, sender, ctx, campaign } = run;
  const { journal, local } = readJournal(row);
  requireTerminal(journal);
  if (journal.state !== 'send_requested' && local.input_hash !== deliveryHash(run, recipients)) {
    throw new PreconditionError('The recorded delivery inputs changed.', 'Restore the original content, recipients and name attribute for this delivery.');
  }
  const delivery: Delivery = {
    campaign_id: campaign.id, kind: 'id' in row ? 'test' : 'batch', batch_no: 'id' in row ? 0 : row.batch_no,
    name: local.name, recipients, content,
  };
  const persist = saver(db, row, local, ctx.now);
  const next = await sender.submit(ctx, delivery, journal, (update) => {
    if (update.state === 'send_requested' && journal.state !== 'send_requested') {
      if (content.scheduled_at === null && quietUntil(ctx.now(), run.config.sending.quiet_hours) !== null) {
        throw new PreconditionError('Quiet hours began during delivery preparation.', 'Resume after quiet hours.');
      }
      if (delivery.kind === 'batch') checkOverrides(db, ctx.workspace);
    }
    persist(update);
  });
  persist(next);
  requireTerminal(next);
  if (next.state !== 'submitted') throw new Error('The sender did not complete the delivery journal.');
  return { campaign: campaign.id, state: next.state, recipients: 'id' in row ? row.recipients : row.planned_count };
}

export async function testCampaign(run: Sending, aliases: string[]) {
  const { db, campaign, config, ctx } = run;
  const addresses = aliases.map((alias) => {
    const configured = Object.hasOwn(config.sending.test_recipients, alias) ? config.sending.test_recipients[alias] : undefined;
    const email = configured ? normalizedAddress(configured) : null;
    if (email === null) throw new PreconditionError('Unknown or invalid test recipient alias.', 'Use aliases from sending.test_recipients.');
    return email;
  });
  const recipients = [...new Set(addresses)].sort().map((email) => ({ email, name: null }));
  const now = ctx.now().toISOString();
  ensureCampaign(db, campaign, now);
  const unfinished = testsFor(db, campaign.id).find((row) => !['submitted', 'failed', 'needs_human'].includes(row.state));
  const { content, checks } = await preflight(run);
  const accountRef = requireAccountRef(checks);
  if (unfinished) {
    requireDeliveryAccount(db, unfinished, accountRef, ctx.now);
    if (unfinished.state === 'send_requested') {
      throw new PreconditionError('The preceding test has an unresolved send request.', 'Run send status to recover its provider state.');
    }
    if (unfinished.content_hash !== campaign.contentHash || readJournal(unfinished).local.input_hash !== deliveryHash(run, recipients)) {
      throw new PreconditionError('An unfinished test has different inputs.', 'Repeat the original test to resume its journal.');
    }
  }
  requirePreflight(checks);
  requireAllowance(run, recipients.length, checks);
  const row = unfinished ?? transaction(db, () => {
    const id = Number(db.prepare('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM campaign_tests').get()!.id);
    const name = `${configuredPrefix(ctx.config)}-${campaign.id}-t${id}`;
    const state = initialState({ name, input_hash: deliveryHash(run, recipients) }, accountRef);
    db.prepare(`
      INSERT INTO campaign_tests (id, campaign_id, content_hash, state, provider_state, recipients, created_at, updated_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`).run(id, campaign.id, campaign.contentHash, state, recipients.length, now, now);
    return testsFor(db, campaign.id).at(-1)!;
  });
  return { ...await submit(run, row, content, recipients), test: row.id };
}

function requireSpacing(run: Sending, prior: BatchRow, accountRef: string): void {
  const { db, ctx, sender } = run;
  const hours = prior.batch_no === 1 ? 48 : 24;
  if (!prior.requested_at || ctx.now().getTime() - Date.parse(prior.requested_at) < hours * HOUR) {
    throw new PreconditionError(`Allow at least ${hours} hours after the previous batch's send request.`);
  }
  const pulled = db.prepare(`
    SELECT 1 FROM sync_log WHERE provider = ? AND direction = 'pull' AND dry_run = 0
      AND status = 'ok' AND started_at > ? AND json_extract(counts, '$.account_ref') = ? LIMIT 1`)
    .get(sender.name, prior.requested_at, accountRef);
  if (!pulled) throw new PreconditionError('No suppression pull ran after the previous batch.', 'Run send pull after the previous send.');
}

function requireMaskKey(run: Sending): string {
  if (!run.maskKey?.trim()) throw new PreconditionError('MASK_HMAC_KEY is missing; run init-workspace.');
  return run.maskKey;
}

function queuedAddresses(db: DatabaseSync, row: BatchRow): Set<string> {
  return new Set(db.prepare(`
    SELECT email FROM campaign_recipients WHERE campaign_id = ? AND batch_no = ? AND status = 'queued'`)
    .all(row.campaign_id, row.batch_no).map(({ email }) => String(email)));
}

function verifyAudience(audience: AudienceRecipient[], expected: string | undefined, size: number, key: string): AudienceRecipient[] {
  const batch = audience.slice(0, size);
  if (batch.length !== size || audienceHash(batch, key) !== expected) {
    throw new PreconditionError(`Batch audience changed. Planned ${size}, currently in this batch ${batch.length}; ${audience.length} eligible remaining.`,
      'Run send plan and confirm the new batch count.');
  }
  return batch;
}

function hasCompletedStrictCampaign(db: DatabaseSync): boolean {
  const completed = db.prepare("SELECT id FROM campaigns WHERE list = 'strict' AND status = 'completed' AND halt_reason IS NULL");
  for (const { id } of completed.iterate()) {
    const batches = batchesFor(db, String(id)).filter((row) => row.note !== RESOLVED_NOT_SENT);
    if (batches.length && batches.every((row) => hasVerifiedSend({ ...row, statistics: readJournal(row).local?.statistics }))) {
      return true;
    }
  }
  return false;
}

function requireTestApproval(run: Sending, accountRef: string): void {
  if (!run.db.prepare(`
    SELECT 1 FROM campaign_tests WHERE campaign_id = ? AND content_hash = ? AND state = 'submitted'
      AND json_extract(provider_state, '$.account_ref') = ? LIMIT 1`)
    .get(run.campaign.id, run.campaign.contentHash, accountRef)) {
    throw new PreconditionError('No submitted test matches this content hash and provider account.',
      'Run send test again with the current content and account.');
  }
}

export async function runCampaign(run: Sending, planId: string, count: number) {
  const { db, campaign, ctx, sender } = run;
  const plan = latestPlan(db, campaign.id);
  if (!plan || plan.id !== planId) throw new PreconditionError('The supplied plan is not the latest campaign plan.');
  if (ctx.now().getTime() - Date.parse(plan.created_at) >= 24 * HOUR) throw new PreconditionError('The plan is at least 24 hours old.', 'Run send plan again.');
  if (plan.content_hash !== campaign.contentHash) throw new PreconditionError('Campaign content changed.', 'Run send plan and send test again.');
  checkOverrides(db, ctx.workspace);
  const recorded = ensureCampaign(db, campaign, ctx.now().toISOString());
  if (recorded.status !== 'planned' && recorded.status !== 'sending') {
    throw new PreconditionError(`This campaign is ${recorded.status}.`);
  }
  if (campaign.list === 'not_blocked' && !hasCompletedStrictCampaign(db)) {
    throw new PreconditionError('Complete a strict campaign without a halt before sending a not_blocked campaign.');
  }
  const existing = batchesFor(db, campaign.id);
  const current = existing.at(-1);
  const released = current?.state === 'failed' && current.note === RESOLVED_NOT_SENT ? current : undefined;
  const unfinished = current?.state !== 'submitted' && !released ? current : undefined;
  if (unfinished) {
    requireTerminal(unfinished);
    if (unfinished.plan_id !== plan.id) throw new PreconditionError('An unfinished batch belongs to a different plan.');
  }
  if (released && readJournal(released).local.resolved_plan_file === plan.plan_file) {
    throw new PreconditionError('Make a new plan after resolving a batch as not sent.');
  }
  const delivery = unfinished?.state === 'send_requested' ? null : await preflight(run);
  const accountRef = delivery ? requireAccountRef(delivery.checks) : await currentAccount(sender, ctx);
  if (unfinished) requireDeliveryAccount(db, unfinished, accountRef, ctx.now);
  requireTestApproval(run, accountRef);

  const number = (unfinished ?? released)?.batch_no ?? (current?.batch_no ?? 0) + 1;
  const details = readPlan(ctx.workspace, plan);
  const index = number - details.first_batch;
  const sizes = JSON.parse(plan.batches) as number[];
  const size = sizes[index];
  if (size === undefined || index < 0) throw new PreconditionError('There are no more batches in this plan.');
  if (count !== size) throw new PreconditionError(`Confirmation count must equal the next batch size (${size}).`);
  if (!delivery) {
    return { ...await submit(run, unfinished!, campaign.content, []), batch: number, plan_id: plan.id };
  }
  const { content, checks } = delivery;
  // Reject an incompatible cursor before reconciliation can request provider report exports.
  suppressionCursor(db, sender.name, accountRef);
  const prior = unfinished || released ? existing.at(-2) : current;
  if (prior) {
    const status = await reconcile(db, sender, ctx, recorded, { complete: false, accountRef });
    if (status.status === 'halted') throw new PreconditionError('This campaign is halted.');
    const previous = status.batches.find((entry) => entry.batch_no === prior.batch_no);
    if (!previous || !hasVerifiedSend(previous)) {
      throw new PreconditionError('The previous batch must be reconciled with a positive provider sent count.');
    }
    requireSpacing(run, prior, accountRef);
  }

  const key = requireMaskKey(run);
  requirePreflight(checks);
  requireAllowance(run, size, checks);
  await pullSuppressions(db, sender, ctx, accountRef);
  checkOverrides(db, ctx.workspace);
  const audience = getAudience(db, campaign, ctx.now());
  const queued = unfinished ? queuedAddresses(db, unfinished) : null;
  const candidates = queued ? audience.recipients.filter(({ email }) => queued.has(email)) : audience.recipients;
  const batch = verifyAudience(candidates, details.batch_hashes[index], size, key);
  const recipients = providerRecipients(batch, content.uses_name);
  const now = ctx.now().toISOString();
  const row = unfinished ?? transaction(db, () => {
    const attempt = released ? (readJournal(released).local.attempt ?? 1) + 1 : 1;
    const suffix = attempt === 1 ? '' : `-a${attempt}`;
    const name = `${configuredPrefix(ctx.config)}-${campaign.id}-b${number}-${plan.id.slice(0, 8)}${suffix}`;
    const state = initialState({ name, input_hash: deliveryHash(run, recipients), attempt }, accountRef);
    if (released) {
      db.prepare(`
        UPDATE campaign_batches SET plan_id = ?, content_hash = ?, planned_count = ?, state = 'pending', provider_state = ?,
          accepted_count = NULL, provider_ref = NULL, note = NULL, requested_at = NULL, reconciled_at = NULL, updated_at = ?
        WHERE campaign_id = ? AND batch_no = ?`).run(plan.id, campaign.contentHash, size, state, now, campaign.id, number);
    } else {
      db.prepare(`
        INSERT INTO campaign_batches (campaign_id, batch_no, plan_id, content_hash, planned_count, state, provider_state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(campaign.id, number, plan.id, campaign.contentHash, size, state, now, now);
    }
    const queue = db.prepare(`
      INSERT INTO campaign_recipients (campaign_id, email, contact_id, batch_no, status, updated_at)
      VALUES (?, ?, ?, ?, 'queued', ?)`);
    for (const recipient of batch) queue.run(campaign.id, recipient.email, recipient.id, number, now);
    db.prepare("UPDATE campaigns SET status = 'sending', updated_at = ? WHERE id = ?").run(now, campaign.id);
    return batchesFor(db, campaign.id).at(-1)!;
  });
  return { ...await submit(run, row, content, recipients), batch: number, plan_id: plan.id };
}
