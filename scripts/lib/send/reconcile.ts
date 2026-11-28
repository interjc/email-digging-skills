import type { DatabaseSync } from 'node:sqlite';
import { PreconditionError } from '../errors.ts';
import type { Delivery, DeliveryContent, DeliveryStatus, RecipientOutcome, Sender, SenderContext, SenderPreflight, SuppressionReason } from '../types.ts';
import { HOUR, normalizedAddress } from './campaign.ts';
import {
  batchesFor, journalState, latestPlan, readJournal, requireDeliveryAccount, requireMatchingAccount,
  RESOLVED_NOT_SENT, saver, testsFor, transaction,
} from './records.ts';
import type { BatchRow, CampaignRow, TestRow } from './records.ts';

const ACCOUNT_ONLY_CONTENT: DeliveryContent = {
  subject: '', preheader: null, html: '', text: null, from: { email: '', name: '' },
  reply_to: null, uses_name: false, scheduled_at: null,
};

export function requireAccountRef(checks: SenderPreflight): string {
  if (typeof checks.account_ref !== 'string' || !checks.account_ref.trim()) {
    const details = checks.problems.length ? ' ' + checks.problems.join(' ') : '';
    throw new PreconditionError('The current provider account could not be identified.' + details);
  }
  return checks.account_ref;
}

export async function currentAccount(sender: Sender, ctx: SenderContext): Promise<string> {
  return requireAccountRef(await sender.preflight(ctx, ACCOUNT_ONLY_CONTENT));
}

export function suppressionCursor(db: DatabaseSync, provider: string, accountRef: string): string | null {
  const previous = db.prepare(`
    SELECT started_at, json_extract(counts, '$.account_ref') AS account_ref FROM sync_log
    WHERE provider = ? AND direction = 'pull' AND dry_run = 0 AND status = 'ok'
    ORDER BY started_at DESC, id DESC LIMIT 1`).get(provider);
  if (!previous) return null;
  requireMatchingAccount(previous.account_ref, accountRef, 'suppression cursor');
  return String(previous.started_at);
}

export async function pullSuppressions(db: DatabaseSync, sender: Sender, ctx: SenderContext, accountRef?: string) {
  const account_ref = accountRef ?? await currentAccount(sender, ctx);
  const since = suppressionCursor(db, sender.name, account_ref);
  const started = ctx.now().toISOString();
  const account = JSON.stringify({ account_ref });
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO sync_log (provider, direction, dry_run, started_at, status, counts)
    VALUES (?, 'pull', 0, ?, 'running', ?)`).run(sender.name, started, account);
  const finish = db.prepare('UPDATE sync_log SET finished_at = ?, status = ?, counts = ? WHERE id = ?');
  try {
    const entries = await sender.pullSuppressions(ctx, since);
    return transaction(db, () => {
      const add = db.prepare(`
        INSERT INTO suppressions (email, reason, source, note, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(email, reason, source) DO NOTHING`);
      const counts = { received: entries.length, added: 0, invalid: 0 };
      const finished = ctx.now().toISOString();
      for (const entry of entries) {
        const email = normalizedAddress(entry.email);
        if (!email) { counts.invalid++; continue; }
        const note = /^[a-zA-Z0-9_-]{1,64}$/.test(entry.note) ? entry.note : 'provider-blocklist';
        counts.added += Number(add.run(email, entry.reason, sender.name, note, finished).changes);
      }
      finish.run(finished, 'ok', JSON.stringify({ ...counts, account_ref }), lastInsertRowid);
      return { provider: sender.name, ...counts };
    });
  } catch (err) {
    finish.run(ctx.now().toISOString(), 'failed', account, lastInsertRowid);
    throw err;
  }
}

const OUTCOMES: RecipientOutcome[] = ['soft_bounced', 'hard_bounced', 'unsubscribed', 'complained'];
const SUPPRESSION: Partial<Record<RecipientOutcome, SuppressionReason>> = {
  hard_bounced: 'bounced', unsubscribed: 'unsubscribed', complained: 'complained',
};
const MEMBERSHIP_NOTE = 'list-membership-count-mismatch';

const RULES = [
  { key: 'hard_bounces', outcome: 'hard_bounced', minimum: 0.01 },
  { key: 'unsubscribes', outcome: 'unsubscribed', minimum: 0.005 },
  { key: 'complaints', outcome: 'complained', minimum: 0.001 },
] as const;

type Check = { row: BatchRow; status: DeliveryStatus };

export function hasVerifiedSend(batch: Pick<BatchRow, 'state' | 'reconciled_at'> & {
  statistics?: DeliveryStatus | null;
}): boolean {
  const stats = batch.statistics;
  return batch.state === 'submitted' && Boolean(batch.reconciled_at) &&
    stats?.provider_status?.toLowerCase() === 'sent' && stats.sent !== null && stats.sent > 0;
}

async function reconcileBatch(
  db: DatabaseSync, sender: Sender, ctx: SenderContext, { row, status }: Check,
): Promise<void> {
  // A sent campaign's contact list may already have been deleted after its first reconciliation.
  const { journal, local } = readJournal(row);
  const previous = local.statistics;
  if (row.reconciled_at && previous && (Object.keys(status) as Array<keyof DeliveryStatus>).every((key) =>
    previous[key] === status[key])) return;
  const members = row.reconciled_at === null && row.accepted_count !== null && row.accepted_count < row.planned_count
    ? new Set((await sender.accepted(ctx, journal)).map(normalizedAddress).filter((email) => email !== null))
    : null;
  const results = new Map<string, Set<RecipientOutcome>>();
  for (const entry of await sender.results(ctx, journal)) {
    const email = normalizedAddress(entry.email);
    if (!email) continue;
    const outcomes = results.get(email) ?? new Set<RecipientOutcome>();
    outcomes.add(entry.outcome);
    results.set(email, outcomes);
  }
  const time = ctx.now().toISOString();
  transaction(db, () => {
    const outcome = db.prepare(`
      UPDATE campaign_recipients SET status = ?, updated_at = ?
      WHERE campaign_id = ? AND email = ? AND batch_no = ?`);
    const rows = db.prepare('SELECT email, status FROM campaign_recipients WHERE campaign_id = ? AND batch_no = ?')
      .all(row.campaign_id, row.batch_no);
    const mismatch = members !== null && (members.size !== row.accepted_count ||
      rows.filter((entry) => members.has(String(entry.email))).length !== row.accepted_count);
    const accepted = mismatch ? null : members;
    const note = mismatch ? MEMBERSHIP_NOTE : journal.note;
    const suppress = db.prepare(`
      INSERT INTO suppressions (email, reason, source, note, created_at) VALUES (?, ?, ?, 'campaign-result', ?)
      ON CONFLICT(email, reason, source) DO NOTHING`);
    for (const entry of rows) {
      const email = String(entry.email);
      const current = String(entry.status) as RecipientOutcome;
      const reported = results.get(email);
      for (const state of reported ?? []) {
        const reason = SUPPRESSION[state];
        if (reason) suppress.run(email, reason, sender.name, time);
      }
      const next = OUTCOMES.findLast((state) => reported?.has(state));
      if (next && OUTCOMES.indexOf(next) > OUTCOMES.indexOf(current)) {
        outcome.run(next, time, row.campaign_id, email, row.batch_no);
      } else if (accepted && !accepted.has(email) && entry.status === 'submitted') {
        outcome.run('skipped', time, row.campaign_id, email, row.batch_no);
      }
    }
    db.prepare('UPDATE campaign_batches SET reconciled_at = ?, provider_state = ?, note = ? WHERE campaign_id = ? AND batch_no = ?')
      .run(time, journalState(journal.provider_state, { ...local, statistics: status }), note, row.campaign_id, row.batch_no);
  });
}

function threshold(db: DatabaseSync, id: string, checks: Check[]) {
  const sent = checks.reduce((sum, { row, status }) => sum + (status.sent && status.sent > 0 ? status.sent : row.accepted_count ?? 0), 0);
  const local = new Map(db.prepare(`
    SELECT batch_no, status, COUNT(*) AS count FROM campaign_recipients WHERE campaign_id = ?
    GROUP BY batch_no, status`).all(id).map(({ batch_no, status, count }) => [`${batch_no}:${status}`, Number(count)]));
  const rates: Record<string, number | null> = {};
  let halt: string | null = null;
  for (const { key, outcome, minimum } of RULES) {
    const events = checks.reduce((sum, { row, status }) =>
      sum + Math.max(status[key] ?? 0, local.get(`${row.batch_no}:${outcome}`) ?? 0), 0);
    const rate = sent > 0 ? events / sent : null;
    rates[key] = rate;
    if ((events >= 2 && rate !== null && rate >= minimum) || (key === 'complaints' && events >= 1 && sent < 1000)) {
      halt ??= `${key}-threshold`;
    }
  }
  return { sent, rates, halt };
}

async function readRequested(
  db: DatabaseSync, sender: Sender, ctx: SenderContext, row: BatchRow | TestRow,
) {
  const { local, journal } = readJournal(row);
  if (journal.state !== 'send_requested') return journal;
  const delivery: Delivery = {
    campaign_id: row.campaign_id, kind: 'id' in row ? 'test' : 'batch', batch_no: 'id' in row ? 0 : row.batch_no,
    name: local.name, recipients: [],
    // The recovery path only needs the provider reference in the journal. It can run after
    // the operator has removed or edited the campaign files.
    content: ACCOUNT_ONLY_CONTENT,
  };
  // This state is a read-only recovery by the Sender contract. Limit the transport as well.
  const readOnly: SenderContext = { ...ctx, fetch: (input, init) => {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method.toUpperCase() !== 'GET') throw new Error('Send request recovery may only read provider status.');
    return ctx.fetch(input, init);
  } };
  const next = await sender.submit(readOnly, delivery, journal, saver(db, row, local, ctx.now));
  return { ...next, provider_state: { ...next.provider_state, account_ref: journal.provider_state.account_ref } };
}

export async function reconcile(
  db: DatabaseSync, sender: Sender, ctx: SenderContext, recorded: CampaignRow,
  { complete = true, accountRef }: { complete?: boolean; accountRef?: string } = {},
) {
  const id = recorded.id;
  const liveBatches = batchesFor(db, id).filter(canReconcile);
  const tests = testsFor(db, id);
  const liveTests = tests.filter((row) => canReconcile(row) && !row.reconciled_at);
  await checkDeliveryAccounts(db, sender, ctx, [...liveBatches, ...liveTests], accountRef);
  const checked: Check[] = [];
  for (const row of liveBatches) {
    const journal = await readRequested(db, sender, ctx, row);
    if (journal.state !== 'submitted') continue;
    checked.push({ row: { ...row, ...journal, provider_state: journalState(journal.provider_state, readJournal(row).local) },
      status: await sender.status(ctx, journal) });
  }
  let totals;
  try {
    for (const check of checked) {
      if (check.status.provider_status.toLowerCase() === 'sent') await reconcileBatch(db, sender, ctx, check);
    }
  } finally {
    totals = threshold(db, id, checked);
    if (totals.halt && recorded.status !== 'halted' && recorded.status !== 'cancelled') {
      db.prepare("UPDATE campaigns SET status = 'halted', halt_reason = ?, updated_at = ? WHERE id = ?")
        .run(totals.halt, ctx.now().toISOString(), id);
    }
  }

  const time = ctx.now().toISOString();
  const testStatuses = [];
  for (const row of tests) {
    if (!canReconcile(row) || row.reconciled_at) {
      testStatuses.push({ id: row.id, state: row.state, reconciled: Boolean(row.reconciled_at) });
      continue;
    }
    const journal = await readRequested(db, sender, ctx, row);
    if (journal.state !== 'submitted') {
      testStatuses.push({ id: row.id, state: journal.state, reconciled: false });
      continue;
    }
    const status = await sender.status(ctx, journal);
    const sent = status.provider_status.toLowerCase() === 'sent';
    if (sent) db.prepare('UPDATE campaign_tests SET reconciled_at = ? WHERE id = ?').run(time, row.id);
    testStatuses.push({ id: row.id, state: journal.state, reconciled: sent });
  }

  const statistics = new Map(checked.map(({ row, status }) => [row.batch_no, status]));
  const batches = batchesFor(db, id).map((row) => ({ ...row, statistics: statistics.get(row.batch_no) ?? null }));
  const plannedBatches = batches.filter((row) => row.note !== RESOLVED_NOT_SENT);
  const plan = latestPlan(db, id);
  const lastRequest = plannedBatches.at(-1)?.requested_at;
  if (complete && !totals.halt && recorded.status === 'sending' && plan && lastRequest &&
      Date.parse(time) - Date.parse(lastRequest) >= 48 * HOUR &&
      plannedBatches.filter((row) => row.plan_id === plan.id).length === (JSON.parse(plan.batches) as number[]).length &&
      plannedBatches.every(hasVerifiedSend)) {
    db.prepare("UPDATE campaigns SET status = 'completed', updated_at = ? WHERE id = ?").run(time, id);
  }
  return {
    campaign: id, status: db.prepare('SELECT status FROM campaigns WHERE id = ?').get(id)?.status,
    sent: totals.sent, rates: totals.rates,
    batches: batches.map(({ batch_no, state, reconciled_at, note, statistics }) => ({
      batch_no, state, reconciled_at, statistics,
      ...(note === MEMBERSHIP_NOTE ? { note } : {}),
    })),
    tests: testStatuses,
  };
}

export async function cleanup(db: DatabaseSync, sender: Sender, ctx: SenderContext, id: string) {
  const rows = [...batchesFor(db, id), ...testsFor(db, id)]
    .filter((row) => row.state === 'submitted' && row.reconciled_at !== null);
  await checkDeliveryAccounts(db, sender, ctx, rows);
  for (const row of rows) {
    const { journal, local } = readJournal(row);
    const next = await sender.cleanup(ctx, journal);
    saver(db, row, local, ctx.now)(next);
  }
  return { campaign: id, reconciled: rows.length };
}

function canReconcile(row: BatchRow | TestRow): boolean {
  return row.state === 'submitted' || row.state === 'send_requested';
}

async function checkDeliveryAccounts(
  db: DatabaseSync, sender: Sender, ctx: SenderContext, rows: (BatchRow | TestRow)[], accountRef?: string,
) {
  if (!rows.length) return;
  const current = accountRef ?? await currentAccount(sender, ctx);
  for (const row of rows) requireDeliveryAccount(db, row, current, ctx.now);
}

export type Resolution =
  | { campaign: 'resume' | 'cancel' }
  | ({ batch: number } | { test: number }) & { as: 'sent' | 'not-sent' };

export function resolveCampaign(db: DatabaseSync, recorded: CampaignRow, action: 'resume' | 'cancel', now: Date) {
  if (recorded.status !== 'halted') throw new PreconditionError('Only a halted campaign can be resumed or cancelled.');
  const status = action === 'resume' ? 'sending' : 'cancelled';
  db.prepare('UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?').run(status, now.toISOString(), recorded.id);
  return { campaign: recorded.id, status };
}

export async function resolveDelivery(
  db: DatabaseSync, sender: Sender, ctx: SenderContext, id: string, resolution: Exclude<Resolution, { campaign: string }>,
) {
  const row = 'batch' in resolution
    ? batchesFor(db, id).find((entry) => entry.batch_no === resolution.batch)
    : testsFor(db, id).find((entry) => entry.id === resolution.test);
  if (!row || !['needs_human', 'failed'].includes(row.state) || row.note === RESOLVED_NOT_SENT) {
    throw new PreconditionError('Choose an unresolved delivery in needs_human or failed state.');
  }
  await checkDeliveryAccounts(db, sender, ctx, [row]);
  const { journal, local } = readJournal(row);
  const time = ctx.now().toISOString();
  const batch = 'batch_no' in row ? row.batch_no : undefined;
  const target = 'id' in row ? { test: row.id } : { batch };
  if (resolution.as === 'sent') {
    local.requested_at ??= ('batch_no' in row ? row.requested_at : null) ?? time;
    saver(db, row, local, ctx.now)({ ...journal, state: 'submitted', note: 'human-resolved-sent' });
    return { campaign: id, ...target, state: 'submitted' };
  }
  const status = (await sender.status(ctx, journal)).provider_status.toLowerCase();
  if (status !== 'draft' && status !== 'absent') {
    throw new PreconditionError('The provider must show the campaign as draft or absent to resolve it as not sent.');
  }
  transaction(db, () => {
    if ('id' in row) {
      db.prepare("UPDATE campaign_tests SET state = 'failed', note = ?, updated_at = ? WHERE id = ?")
        .run(RESOLVED_NOT_SENT, time, row.id);
    } else {
      local.resolved_plan_file = latestPlan(db, id)?.plan_file;
      db.prepare("UPDATE campaign_batches SET state = 'failed', provider_state = ?, note = ?, updated_at = ? WHERE campaign_id = ? AND batch_no = ?")
        .run(journalState(journal.provider_state, local), RESOLVED_NOT_SENT, time, id, row.batch_no);
      db.prepare('DELETE FROM campaign_recipients WHERE campaign_id = ? AND batch_no = ?').run(id, row.batch_no);
    }
  });
  return { campaign: id, ...target, state: 'failed' };
}

export function requireTerminal(journal: { state: string }): void {
  if (journal.state === 'needs_human') {
    throw new PreconditionError('The delivery needs human review before it can continue.', 'Inspect the delivery in the provider account and use send resolve.');
  }
  if (journal.state === 'failed') {
    throw new PreconditionError('The delivery failed before sending.', 'Inspect the recorded delivery in the provider account and use send resolve.');
  }
}
