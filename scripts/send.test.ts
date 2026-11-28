import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sender as brevo } from '../providers/brevo/index.ts';
import { ACCOUNT_EMAIL, API_KEY, MASK_KEY, mockBrevo, SENDER_EMAIL } from '../providers/brevo/test-fixture.ts';
import { runCli } from './lib/cli.ts';
import { migrate, openDb } from './lib/db.ts';
import { layoutDirs, workspaceLayout } from './lib/paths.ts';
import { batchSizes } from './lib/send/audience.ts';
import { HOUR, quietUntil } from './lib/send/campaign.ts';
import { main } from './send.ts';

const migrations = path.resolve(import.meta.dirname, '../schema/migrations');
const campaign = 'launch';
const recentDate = '2026-11-01';
const fixed = '2026-11-28T10:00:00.000Z';
const OTHER_ACCOUNT = 'another-owner@example.org';

function accountRef(email = ACCOUNT_EMAIL): string {
  return createHmac('sha256', MASK_KEY).update(JSON.stringify(['brevo-account', email])).digest('hex');
}

interface Plan {
  plan_id: string;
  plan_file: string;
  audience_hash: string;
  content_hash: string;
  batches: number[];
  first_batch: number;
  counts: {
    audience: number;
    role: number;
    never_mailed: number;
    never_mailed_older_than_six_months: number;
    never_mailed_unknown_activity: number;
    excluded: Record<string, number>;
  };
  preflight: { problems: string[]; warnings: string[] };
}

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'send-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'ws');
  const layout = workspaceLayout(workspace);
  for (const dir of layoutDirs(layout)) fs.mkdirSync(dir, { recursive: true });
  const db = openDb(layout.dbPath);
  migrate(db, migrations);
  db.exec(`
    INSERT INTO runs (id, command, started_at, finished_at, status)
      VALUES ('fixture', 'clean-and-merge', '2026-11-27T10:00:00.000Z', '2026-11-27T10:00:00.000Z', 'ok');
    INSERT INTO sources (name, kind, priority, updated_at) VALUES ('source', 'other', 1, '2026');
  `);
  db.close();
  const mock = mockBrevo();
  const dns: string[] = [];
  const state = {
    now: new Date(fixed), env: { BREVO_API_KEY: API_KEY, MASK_HMAC_KEY: MASK_KEY } as Record<string, string>,
    sender: brevo,
  };
  function config(options: { cap?: number; from?: string; alias?: string } = {}) {
    fs.writeFileSync(path.join(root, 'config.yaml'), JSON.stringify({
      sending: { senders: { [options.alias ?? 'default']: { email: options.from ?? SENDER_EMAIL, name: 'Example Sender' } },
        test_recipients: { me: 'tester@example.org', other: 'check@example.net', duplicate: 'TESTER@example.org' } },
      providers: { brevo: { daily_cap: options.cap ?? 300, folder_id: 39 } },
    }));
  }
  function writeCampaign(options: Record<string, unknown> = {}, html = '<p>Newsletter</p><address>Example Sender, 1 Sample Street</address>') {
    const dir = path.join(workspace, 'campaigns', campaign);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'campaign.md'), `---\n${JSON.stringify({ provider: 'brevo', subject: 'Example launch', ...options })}\n---\n`);
    fs.writeFileSync(path.join(dir, 'content.html'), html);
  }
  function useDb<T>(call: (db: ReturnType<typeof openDb>) => T): T {
    const db = openDb(layout.dbPath);
    try { return call(db); } finally { db.close(); }
  }
  function contact(local: string, options: {
    tags?: string[]; date?: string | null; status?: string; consent?: string; suppressed?: boolean; domain?: string;
  } = {}) {
    const email = `${local}@${options.domain ?? 'example.org'}`;
    useDb((db) => {
      const activity = options.date === undefined ? recentDate : options.date;
      const result = db.prepare(`
        INSERT INTO contacts (email, name, email_domain, email_status, first_seen_at, created_at, updated_at)
        VALUES (?, 'Example Contact', ?, ?, ?, ?, ?)`)
        .run(email, email.split('@')[1]!, options.status ?? 'valid', activity, recentDate, recentDate);
      db.prepare("INSERT INTO contact_sources (contact_id, source, raw_email, last_seen_at) VALUES (?, 'source', ?, ?)")
        .run(result.lastInsertRowid, email, activity);
      db.prepare("INSERT INTO consents (contact_id, source, status) VALUES (?, 'source', ?)")
        .run(result.lastInsertRowid, options.consent ?? 'granted');
      for (const tag of options.tags ?? []) {
        db.prepare("INSERT INTO contact_tags VALUES (?, ?, 'source', 'fixture')").run(result.lastInsertRowid, tag);
      }
      if (options.suppressed) db.prepare("INSERT INTO suppressions (email, reason, source, created_at) VALUES (?, 'manual', 'override', '2026')").run(email);
    });
    return email;
  }

  async function cli(...args: string[]) {
    let stdout = '';
    let stderr = '';
    const out = t.mock.method(process.stdout, 'write', (value: string) => { stdout += value; return true; });
    const err = t.mock.method(process.stderr, 'write', (value: string) => { stderr += value; return true; });
    const previous = process.exitCode;
    try {
      await runCli(() => main([...args, '--workspace', workspace, '--json'], root, {
        env: state.env, fetch: mock.fetch, now: () => state.now,
        loadSender: async (name) => {
          assert.equal(name, 'brevo');
          return state.sender;
        },
        resolver: { async resolveTxt(domain) {
          dns.push(domain);
          return domain.startsWith('_dmarc.') ? [['v=DMARC1; p=none']] : [['v=spf1 ', '-all']];
        } },
      }));
      return { code: process.exitCode, stdout, stderr };
    } finally {
      process.exitCode = previous;
      err.mock.restore();
      out.mock.restore();
    }
  }
  async function plan(): Promise<Plan> {
    const result = await cli('plan', campaign);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout) as Plan;
  }
  function run(plan: Plan, count = plan.batches[0]!) {
    return cli('run', campaign, '--plan', plan.plan_id, '--confirm', String(count));
  }
  async function seedTest() {
    const result = await cli('test', campaign, '--to', 'me', '--confirm');
    assert.equal(result.code, 0, result.stderr);
  }
  function priorBatch(plan: Plan, number: number, hoursAgo: number) {
    const request = new Date(state.now.getTime() - hoursAgo * HOUR).toISOString();
    const providerId = 100 + number;
    mock.campaigns.set(providerId, { name: 'prior', list: 999, status: 'sent' });
    useDb((db) => {
      db.prepare(`
        INSERT INTO campaign_batches (campaign_id, batch_no, plan_id, content_hash, planned_count, accepted_count, state,
          requested_at, created_at, updated_at, provider_ref, provider_state)
        VALUES (?, ?, ?, ?, 1, 1, 'submitted', ?, ?, ?, ?, ?)`)
        .run(campaign, number, plan.plan_id, plan.content_hash, request, request, request, String(providerId),
          JSON.stringify({ account_ref: accountRef(), _local: { name: 'prior', input_hash: 'fixture', requested_at: request } }));
      db.prepare("UPDATE campaigns SET status = 'sending' WHERE id = ?").run(campaign);
    });
    return mock.campaigns.get(providerId)!;
  }
  config();
  writeCampaign();
  return { workspace, layout, mock, dns, state, config, writeCampaign, contact, useDb, cli, plan, run, seedTest, priorBatch };
}

function refused(result: { code: unknown; stderr: string }, reason: RegExp) {
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, reason);
}

test('init rejects invalid IDs and leaves existing campaigns untouched', async (t) => {
  const f = fixture(t);
  const existing = path.join(f.workspace, 'campaigns', campaign, 'campaign.md');
  const original = fs.readFileSync(existing, 'utf8');
  refused(await f.cli('init', '../invalid'), /valid campaign id/);
  refused(await f.cli('init', 'new', '--list', 'other'), /--list strict or not_blocked/);
  refused(await f.cli('init', campaign), /already exists/);
  assert.equal(fs.readFileSync(existing, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(existing)).sort(), ['campaign.md', 'content.html']);
});

test('init creates a strict draft and plan accepts it with a completed contact line', async (t) => {
  const f = fixture(t);
  const id = 'draft';
  const dir = path.join(f.workspace, 'campaigns', id);
  const created = await f.cli('init', id);
  assert.equal(created.code, 0, created.stderr);
  assert.deepEqual(JSON.parse(created.stdout), {
    campaign: id,
    files: ['campaign.md', 'content.html', 'content.txt'].map((file) => path.join(dir, file)),
    next: `send preview ${id}`,
  });

  const html = path.join(dir, 'content.html');
  const body = fs.readFileSync(html, 'utf8');
  assert.match(body, /<!-- <p>{{reason}}<\/p> -->/);
  fs.writeFileSync(html, body.replace('[Sender name]', 'Example Sender'));
  const preview = await f.cli('preview', id);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(JSON.parse(preview.stdout).warnings.join(' '), /contact or postal address/);
  assert.deepEqual(f.mock.requests, []);
  assert.deepEqual(f.dns, []);

  for (const file of ['campaign.md', 'content.html', 'content.txt']) {
    const target = path.join(dir, file);
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8')
      .replace('[Write the email subject]', 'Example news')
      .replace('[Write your message here.]', 'Here is the news.')
      .replace('[Sender name]', 'Example Sender')
      .replace('[Postal or contact address]', '1 Sample Street'));
  }
  f.contact('recipient');
  const result = await f.cli('plan', id);
  assert.equal(result.code, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.list, 'strict');
  assert.equal(plan.counts.audience, 1);
  assert.doesNotMatch(plan.preflight.warnings.join(' '), /contact or postal address/);
});

test('not_blocked drafts carry a visible reason in both bodies and require a reason from the author', async (t) => {
  const f = fixture(t);
  f.config({ alias: 'true' });
  const result = await f.cli('init', 'loose', '--list', 'not_blocked', '--sender', 'true');
  assert.equal(result.code, 0, result.stderr);
  const [metadata, html, text] = (JSON.parse(result.stdout).files as string[]).map((file) => fs.readFileSync(file, 'utf8'));
  assert.match(metadata!, /^list: not_blocked$/m);
  assert.match(metadata!, /^sender: "true"/m);
  assert.match(html!, /^\s*<p>{{reason}}<\/p>$/m);
  assert.match(text!, /^{{reason}}$/m);

  const plan = await f.cli('plan', 'loose');
  refused(plan, /requires reason/);
  const preview = await f.cli('preview', 'loose');
  assert.equal(preview.code, 2);
  assert.deepEqual(JSON.parse(preview.stdout).problems, [plan.stderr.trimEnd().split('\n').at(-1)]);
  assert.equal(fs.existsSync(path.join(f.layout.output, 'campaigns', 'loose')), false);
});

test('preview renders fallback, sample and reason into both files without opening SQLite or contacting a provider', async (t) => {
  const f = fixture(t);
  f.writeCampaign({ subject: 'Hi {{name|reader}} from ' + SENDER_EMAIL, preheader: 'News for {{name}}', reason: 'You chose news & updates.' },
    '<p>Hi {{name|there}}. {{reason}}</p><address>Example Sender, 1 Sample Street</address>');
  fs.writeFileSync(path.join(f.workspace, 'campaigns', campaign, 'content.txt'), 'Hi {{name|there}}. {{reason}}');
  fs.writeFileSync(f.layout.dbPath, 'not a SQLite database');

  const fallback = await f.cli('preview', campaign);
  assert.equal(fallback.code, 0, fallback.stderr);
  const first = JSON.parse(fallback.stdout);
  const out = path.join(f.layout.output, 'campaigns', campaign);
  const html = path.join(out, 'preview.html');
  const plain = path.join(out, 'preview.txt');
  assert.deepEqual(first.files, [html, plain]);
  assert.equal(first.sender, 'default');
  assert.match(first.sender_address, /\*\*\*@/);
  assert.ok(!fallback.stdout.includes(SENDER_EMAIL));
  assert.match(first.subject, /^Hi reader from /);
  assert.equal(first.preheader, 'News for ');
  assert.deepEqual(first.warnings, []);
  assert.deepEqual(first.problems, []);
  assert.match(fs.readFileSync(html, 'utf8'), /Hi there\. You chose news &amp; updates\./);
  assert.equal(fs.readFileSync(plain, 'utf8'), 'Hi there. You chose news & updates.');

  // Replacing a preview must never write through an existing target symlink.
  fs.unlinkSync(html);
  const original = path.join(f.workspace, 'campaigns', campaign, 'content.html');
  fs.symlinkSync(original, html);
  const named = await f.cli('preview', campaign, '--name', '<Alex & Co.>');
  assert.equal(named.code, 0, named.stderr);
  const second = JSON.parse(named.stdout);
  assert.match(second.subject, /^Hi <Alex & Co\.> from /);
  assert.equal(second.preheader, 'News for <Alex & Co.>');
  assert.match(fs.readFileSync(html, 'utf8'), /Hi &lt;Alex &amp; Co\.&gt;\. You chose news &amp; updates\./);
  assert.equal(fs.readFileSync(plain, 'utf8'), 'Hi <Alex & Co.>. You chose news & updates.');
  assert.match(fs.readFileSync(original, 'utf8'), /{{name\|there}}/);
  assert.equal(fs.readFileSync(f.layout.dbPath, 'utf8'), 'not a SQLite database');
  assert.deepEqual(f.mock.requests, []);
  assert.deepEqual(f.dns, []);
});

test('preview of a campaign without content.txt writes an empty text file and explains why', async (t) => {
  const f = fixture(t);
  const result = await f.cli('preview', campaign);
  assert.equal(result.code, 0, result.stderr);
  const { files, warnings } = JSON.parse(result.stdout);
  assert.equal(fs.readFileSync(files[1], 'utf8'), '');
  assert.deepEqual(warnings, ['No content.txt was provided. The text preview is empty.']);
});

test('plan intersects the consent view and tags, subtracts exclusions, and masks its report and samples', async (t) => {
  const f = fixture(t);
  f.writeCampaign({ list: 'not_blocked', tags: ['include'], exclude_tags: ['exclude'], reason: 'You signed up for an example event.' },
    '<p>{{reason}}</p><address>Example Sender, 1 Sample Street</address>');
  const role = f.contact('help', { tags: ['include'], status: 'role' });
  f.contact('allow', { tags: ['include'], consent: 'unknown' });
  f.contact('old', { tags: ['include'], date: '2025-06-26' });
  f.contact('excluded', { tags: ['include', 'exclude'] });
  f.contact('unmatched', { tags: ['other'] });
  f.contact('suppressed', { tags: ['include'], suppressed: true });
  f.contact('suspect', { tags: ['include'], status: 'typo_suspect', domain: 'example.con' });
  f.contact('denied', { tags: ['include'], consent: 'denied' });
  const handled = f.contact('handled', { tags: ['include'] });
  f.useDb((db) => {
    db.prepare("INSERT INTO campaigns VALUES (?, 'brevo', 'not_blocked', 'planned', NULL, ?, ?)").run(campaign, fixed, fixed);
    db.prepare("INSERT INTO campaign_recipients VALUES (?, ?, NULL, 1, 'submitted', NULL, ?)").run(campaign, handled, fixed);
  });
  const first = await f.cli('plan', campaign);
  assert.equal(first.code, 0, first.stderr);
  const plan = JSON.parse(first.stdout) as Plan;
  assert.equal(plan.counts.audience, 2);
  assert.equal(plan.counts.role, 1);
  assert.equal(plan.counts.never_mailed, 3);
  assert.equal(plan.counts.never_mailed_older_than_six_months, 1);
  assert.deepEqual(plan.counts.excluded, {
    include_tags: 1, exclude_tags: 1, suppressed: 1, typo_suspect: 1, list_view: 1, handled: 1, unverified: 1,
  });
  assert.deepEqual(f.dns, ['example.org', '_dmarc.example.org']);
  assert.doesNotMatch(first.stdout, /[\w.]+@example\./);
  assert.ok(!first.stdout.includes(role));
  assert.doesNotMatch(fs.readFileSync(path.join(f.workspace, plan.plan_file), 'utf8'), /@/);

  f.writeCampaign({ list: 'not_blocked', tags: ['include'], exclude_tags: ['exclude'], reason: 'You signed up for an example event.', accept_unverified: true },
    '<p>{{reason}}</p><address>Example Sender, 1 Sample Street</address>');
  const accepted = await f.plan();
  assert.equal(accepted.counts.audience, 3);
  assert.equal(accepted.counts.excluded.unverified, 0);
  assert.notEqual(accepted.audience_hash, plan.audience_hash);

  f.state.env = { MASK_HMAC_KEY: MASK_KEY };
  const requestCount = f.mock.requests.length;
  const dnsCount = f.dns.length;
  const noKey = await f.plan();
  assert.equal(noKey.counts.audience, 3);
  assert.deepEqual(noKey.preflight.problems, ['BREVO_API_KEY is missing.']);
  assert.equal(f.mock.requests.length, requestCount);
  assert.equal(f.dns.length, dnsCount);
});

test('plan refuses a freemail sender, unknown placeholder, missing visible reason, and unmerged overrides', async (t) => {
  const f = fixture(t);
  f.config({ from: 'sender-test@gmail.com' }); // email-scan:allow
  refused(await f.cli('plan', campaign), /freemail/);
  f.config();
  f.writeCampaign({}, '<p>{{private}}</p>');
  refused(await f.cli('plan', campaign), /placeholder/);
  f.writeCampaign({ list: 'not_blocked', reason: 'You applied for an event.' }, '<p>News</p><!-- {{reason}} -->');
  refused(await f.cli('plan', campaign), /requires reason/);
  f.writeCampaign();
  const override = path.join(f.layout.overrides, 'suppressions.yaml');
  fs.writeFileSync(override, '[]\n');
  const touch = new Date('2026-11-27T11:00:00.000Z');
  fs.utimesSync(override, touch, touch);
  refused(await f.cli('plan', campaign), /Overrides changed/);
  assert.equal(f.mock.requests.length, 0);
});

test('default batches use warmup or daily-cap chunks and quiet hours resolve in the local time zone', () => {
  assert.deepEqual(batchSizes(950, [], true, 300, 1), [200, 300, 200, 250]);
  assert.deepEqual(batchSizes(750, [], true, 300, 2), [300, 200, 250]);
  assert.deepEqual(batchSizes(950, [], true, 150, 2), [50, 150, 150, 150, 50, 150, 150, 100]);
  assert.deepEqual(batchSizes(950, [], false, 300, 1), [300, 300, 300, 50]);
  assert.deepEqual(batchSizes(5, [1, 2], false, 10, 2), [2, 3]);
  assert.equal(quietUntil(new Date('2026-11-28T15:15:00Z'), { start: '21:00', end: '08:00', tz: 'Asia/Tokyo' }),
    '2026-11-28T23:00:00.000Z');
  assert.equal(quietUntil(new Date('2026-11-28T09:00:00Z'), { start: '21:00', end: '08:00', tz: 'Asia/Tokyo' }), null);
});

test('test sends only to resolved aliases, deduplicates addresses, requires confirmation and records the journal', async (t) => {
  const f = fixture(t);
  refused(await f.cli('test', campaign, '--to', 'me'), /requires --confirm/);
  refused(await f.cli('test', campaign, '--to', 'unknown', '--confirm'), /Unknown or invalid test recipient alias/);
  const raw = await f.cli('test', campaign, '--to', 'tester@example.org', '--confirm');
  refused(raw, /configured aliases/);
  assert.doesNotMatch(raw.stderr, /tester@example\.org/);
  assert.equal(f.mock.requests.length, 0);
  const result = await f.cli('test', campaign, '--to', 'me,duplicate,other', '--confirm');
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /@/);
  assert.deepEqual(f.mock.calls('POST', '/contacts/import')[0]?.body?.jsonBody, [
    { email: 'check@example.net' }, { email: 'tester@example.org' },
  ]);
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 1);
  const recorded = f.useDb((db) => db.prepare('SELECT state, recipients, content_hash, provider_state FROM campaign_tests').get());
  assert.equal(recorded?.state, 'submitted');
  assert.equal(recorded?.recipients, 2);
  assert.match(String(recorded?.content_hash), /^[a-f0-9]{64}$/);
  assert.equal(JSON.parse(String(recorded?.provider_state)).account_ref, accountRef());
});

test('database-backed send commands require migration 0004 and name the command that applies it', async (t) => {
  const f = fixture(t);
  f.useDb((db) => db.exec("DELETE FROM schema_migrations WHERE version = '0004_campaigns'"));
  const commands = [
    ['plan', campaign], ['test', campaign, '--to', 'me', '--confirm'],
    ['run', campaign, '--plan', '0123456789abcdef', '--confirm', '1'], ['status', campaign],
    ['pull'], ['cleanup', campaign, '--confirm'], ['resolve', campaign, '--campaign', 'resume', '--confirm'],
  ];
  for (const args of commands) {
    const result = await f.cli(...args);
    refused(result, /migration 0004/);
    assert.match(result.stderr, /Run clean-and-merge/);
  }
  f.useDb((db) => db.exec('DROP TABLE schema_migrations'));
  refused(await f.cli('plan', campaign), /migration 0004/);
  assert.equal(f.mock.requests.length, 0);
});

test('run requires a matching test approval for the current provider account', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  f.mock.state.accountEmail = OTHER_ACCOUNT;
  const start = f.mock.requests.length;
  const wrongAccount = await f.run(plan);
  refused(wrongAccount, /No submitted test matches this content hash and provider account/);
  assert.match(wrongAccount.stderr, /Run send test again/);
  assert.ok(f.mock.requests.slice(start).every(({ method }) => method === 'GET'));
  f.mock.state.accountEmail = ACCOUNT_EMAIL;
  f.useDb((db) => db.exec("UPDATE campaign_tests SET provider_state = json_remove(provider_state, '$.account_ref')"));
  refused(await f.run(plan), /Run send test again/);
  await f.seedTest();
  assert.equal((await f.run(plan)).code, 0);
});

test('test and run refuse a null preflight account reference even when no problems are reported', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  f.state.sender = { ...brevo, async preflight() {
    return { problems: [], warnings: [], daily_cap: null, credits_left: null,
      sender_verified: null, domain_authenticated: null, account_ref: null };
  } };
  const start = f.mock.requests.length;
  refused(await f.cli('test', campaign, '--to', 'me', '--confirm'), /provider account could not be identified/);
  refused(await f.run(plan), /provider account could not be identified/);
  assert.equal(f.mock.requests.length, start);
});

test('run refuses missing confirmation, wrong count, missing matching test, expired plan and superseded plan', async (t) => {
  const f = fixture(t);
  f.contact('one');
  f.contact('two');
  const original = await f.plan();
  refused(await f.cli('run', campaign, '--plan', original.plan_id), /requires --plan.*--confirm/);
  refused(await f.run(original), /No submitted test/);
  await f.seedTest();
  refused(await f.run(original, 1), /Confirmation count.*2/);
  f.state.now = new Date(f.state.now.getTime() + 24 * HOUR);
  refused(await f.run(original), /24 hours old/);
  f.writeCampaign({ subject: 'Changed' });
  const replacement = await f.plan();
  assert.notEqual(replacement.plan_id, original.plan_id);
  refused(await f.run(original), /not the latest/);
  refused(await f.run(replacement), /No submitted test/);
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 1, 'only the test was sent');
});

test('run enforces both batch spacing intervals and a successful pull after the previous request', async (t) => {
  const f = fixture(t);
  f.contact('one');
  f.contact('two');
  f.contact('three');
  f.writeCampaign({ batches: [1, 1, 1] });
  const plan = await f.plan();
  await f.seedTest();
  f.priorBatch(plan, 1, 47);
  refused(await f.run(plan), /48 hours/);
  f.useDb((db) => db.prepare('UPDATE campaign_batches SET requested_at = ? WHERE batch_no = 1')
    .run(new Date(f.state.now.getTime() - 48 * HOUR).toISOString()));
  refused(await f.run(plan), /No suppression pull/);
  f.priorBatch(plan, 2, 23);
  refused(await f.run(plan), /24 hours/);
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 1);
});

test('run enforces the daily cap, halted campaign and prior completed strict campaign gates', async (t) => {
  const f = fixture(t);
  f.config({ cap: 1 });
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  refused(await f.run(plan), /daily cap/);
  f.useDb((db) => db.prepare("UPDATE campaigns SET status = 'halted' WHERE id = ?").run(campaign));
  refused(await f.run(plan), /halted/);
  f.useDb((db) => db.prepare("UPDATE campaigns SET status = 'planned', list = 'not_blocked' WHERE id = ?").run(campaign));
  f.writeCampaign({ list: 'not_blocked', reason: 'You applied for an event.' }, '<p>{{reason}}</p>');
  const loose = await f.plan();
  refused(await f.run(loose), /Complete a strict campaign/);
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 1);
});

test('run pulls first and refuses when the newly suppressed recipient changes the batch', async (t) => {
  const f = fixture(t);
  const email = f.contact('one');
  f.contact('two');
  const plan = await f.plan();
  await f.seedTest();
  f.mock.state.blocklist = [{ email, emailBlacklisted: true }];
  const result = await f.run(plan);
  refused(result, /Batch audience changed.*Planned 2.*batch 1/);
  assert.doesNotMatch(result.stderr, /@/);
  assert.equal(f.useDb((db) => db.prepare('SELECT COUNT(*) AS n FROM sync_log').get()?.n), 1);
  assert.equal(f.useDb((db) => db.prepare('SELECT COUNT(*) AS n FROM campaign_recipients').get()?.n), 0);
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 1);
});

test('run resumes a persisted import and status recovers a lost send answer without writing to the provider', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  const observed: { import?: unknown[]; send?: unknown[] } = {};
  f.mock.state.afterRequest = ({ method, path }) => {
    if (method === 'POST' && path === '/contacts/import') {
      f.mock.state.afterRequest = () => {};
      const journal = f.useDb((db) => db.prepare('SELECT state, provider_state FROM campaign_batches').get());
      const provider = JSON.parse(String(journal?.provider_state));
      observed.import = [journal?.state, provider.import_started_at, provider.account_ref];
      throw new Error('connection lost');
    }
  };
  assert.equal((await f.run(plan)).code, 1);
  assert.deepEqual(observed.import, ['list_created', fixed, accountRef()]);
  f.mock.state.afterRequest = ({ method, path }) => {
    if (method === 'POST' && path.endsWith('/sendNow')) {
      f.mock.state.afterRequest = () => {};
      const journal = f.useDb((db) => db.prepare('SELECT state, requested_at FROM campaign_batches').get());
      observed.send = [journal?.state, journal?.requested_at];
      throw new Error('connection lost');
    }
  };
  assert.equal((await f.run(plan)).code, 1);
  assert.deepEqual(observed.send, ['send_requested', fixed]);
  const start = f.mock.requests.length;
  // Recovery only uses the journal, so an expired plan or absent content file still works.
  f.state.now = new Date(f.state.now.getTime() + 24 * HOUR);
  fs.unlinkSync(path.join(f.workspace, 'campaigns', campaign, 'content.html'));
  f.mock.state.accountEmail = OTHER_ACCOUNT;
  refused(await f.cli('status', campaign), /provider account does not match the recorded delivery/);
  assert.deepEqual(f.mock.requests.slice(start).map(({ method, path }) => [method, path]), [['GET', '/account']]);
  f.mock.state.accountEmail = ACCOUNT_EMAIL;
  const status = await f.cli('status', campaign);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).batches[0].state, 'submitted');
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 2, 'one test and one batch');
  assert.equal(f.mock.calls('POST', '/contacts/lists').length, 2, 'one list per delivery');
  assert.equal(f.mock.calls('POST', '/contacts/import').length, 3, 'only the import with a lost answer was repeated');
  assert.ok(f.mock.requests.slice(start).every(({ method }) => method === 'GET'));
});

test('batch resume refuses a different account before writes and quarantines a legacy journal', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  f.mock.state.afterRequest = ({ method, path }) => {
    if (method === 'POST' && path === '/contacts/import') {
      f.mock.state.afterRequest = () => {};
      throw new Error('connection lost');
    }
  };
  assert.equal((await f.run(plan)).code, 1);

  const readState = () => f.useDb((db) => db.prepare('SELECT state, note FROM campaign_batches').get());
  const start = f.mock.requests.length;
  f.mock.state.accountEmail = OTHER_ACCOUNT;
  refused(await f.run(plan), /provider account does not match the recorded delivery/);
  assert.ok(f.mock.requests.slice(start).every(({ method, path }) => method === 'GET' && !path.startsWith('/contacts')));
  assert.equal(readState()?.state, 'list_created');

  f.mock.state.accountEmail = ACCOUNT_EMAIL;
  f.useDb((db) => db.exec("UPDATE campaign_batches SET provider_state = json_remove(provider_state, '$.account_ref')"));
  refused(await f.run(plan), /no provider account reference and needs human review/);
  assert.equal(readState()?.state, 'needs_human');
  assert.equal(readState()?.note, 'missing-provider-account-ref');
  const next = f.mock.requests.length;
  refused(await f.cli('resolve', campaign, '--batch', '1', '--as', 'not-sent', '--confirm'), /needs human review/);
  assert.deepEqual(f.mock.requests.slice(next).map(({ method, path }) => [method, path]), [['GET', '/account']]);
  assert.equal(f.useDb((db) => db.prepare('SELECT COUNT(*) AS n FROM campaign_recipients').get()?.n), 1);
});

test('cleanup checks every eligible delivery account before deleting any provider list', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  assert.equal((await f.run(plan)).code, 0);
  assert.equal((await f.cli('status', campaign)).code, 0);
  f.useDb((db) => db.prepare("UPDATE campaign_tests SET provider_state = json_set(provider_state, '$.account_ref', ?)")
    .run(accountRef(OTHER_ACCOUNT)));
  const start = f.mock.requests.length;
  refused(await f.cli('cleanup', campaign, '--confirm'), /provider account does not match the recorded delivery/);
  assert.deepEqual(f.mock.requests.slice(start).map(({ method, path }) => [method, path]), [['GET', '/account']]);
  assert.equal(f.mock.lists.size, 2);
});

test('status marks missing accepted recipients as skipped and cleanup deletes only reconciled delivery lists', async (t) => {
  const f = fixture(t);
  const accepted = f.contact('one');
  const skipped = f.contact('two');
  const plan = await f.plan();
  await f.seedTest();
  f.mock.state.importEmails = (emails) => emails.slice(0, 1);
  const run = await f.run(plan);
  assert.equal(run.code, 0, run.stderr);
  f.mock.state.stats.hardBounces = 1;
  f.mock.exports.set('hardBounces', `Email\r\n${accepted}\r\n`);
  let status = await f.cli('status', campaign);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).status, 'sending');
  const rows = f.useDb((db) => db.prepare('SELECT email, status FROM campaign_recipients ORDER BY email').all());
  assert.deepEqual(rows.map(({ email, status }) => [email, status]), [[accepted, 'hard_bounced'], [skipped, 'skipped']]);
  assert.ok(f.useDb((db) => db.prepare('SELECT reconciled_at FROM campaign_tests').get()?.reconciled_at));

  f.mock.state.sendStatus = 'draft';
  await f.seedTest();
  status = await f.cli('status', campaign);
  assert.equal(status.code, 0, status.stderr);
  const allLists = [...f.mock.lists.keys()];
  assert.equal(allLists.length, 3);
  refused(await f.cli('cleanup', campaign), /requires --confirm/);
  const cleanup = await f.cli('cleanup', campaign, '--confirm');
  assert.equal(cleanup.code, 0, cleanup.stderr);
  assert.deepEqual([...f.mock.lists.keys()], [allLists[2]]);
  assert.equal(f.mock.calls('DELETE', /\/contacts\/lists\//).length, 2);
  assert.equal((await f.cli('cleanup', campaign, '--confirm')).code, 0);
  assert.equal(f.mock.calls('DELETE', /\/contacts\/lists\//).length, 2);
  assert.equal((await f.cli('status', campaign)).code, 0, 'status survives deleted lists');
});

test('status halts at two threshold events or one complaint while fewer than 1,000 have been sent', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  const run = await f.run(plan);
  assert.equal(run.code, 0, run.stderr);
  async function status() {
    const result = await f.cli('status', campaign);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  f.mock.state.stats = { sent: 100, delivered: 99, hardBounces: 1, softBounces: 0, unsubscriptions: 1, complaints: 0 };
  assert.equal((await status()).status, 'sending');
  f.mock.state.stats.hardBounces = 2;
  assert.equal((await status()).status, 'halted');
  assert.equal(f.useDb((db) => db.prepare('SELECT halt_reason FROM campaigns').get()?.halt_reason), 'hard_bounces-threshold');
  f.useDb((db) => db.exec("UPDATE campaigns SET status = 'sending', halt_reason = NULL"));
  f.mock.state.stats = { sent: 1000, delivered: 999, hardBounces: 0, softBounces: 0, unsubscriptions: 0, complaints: 1 };
  assert.equal((await status()).status, 'sending');
  f.mock.state.stats.sent = 999;
  assert.equal((await status()).status, 'halted');
  assert.equal(f.useDb((db) => db.prepare('SELECT halt_reason FROM campaigns').get()?.halt_reason), 'complaints-threshold');
});

test('pull uses known block reason codes, records unknowns as manual, and keeps an idempotent provider audit', async (t) => {
  const f = fixture(t);
  f.mock.state.blocks = [
    { email: 'bounce@example.org', reason: { code: 'HardBounce', message: 'private message' } },
    { email: 'leave@example.org', reason: 'Unsubscribed.Via-Anything' },
    { email: 'report@example.org', reason: { code: 'contactFlaggedAsSpam' } },
    { email: 'unknown@example.org', reason: { code: 'adminBlocked' } },
  ];
  f.mock.state.blocklist = [
    { email: 'BLACKLIST@example.org', emailBlacklisted: true },
    { email: 'leave@example.org', emailBlacklisted: true },
    { email: 'healthy@example.org', emailBlacklisted: false },
  ];
  const first = await f.cli('pull');
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout), [{ provider: 'brevo', received: 5, added: 5, invalid: 0 }]);
  assert.doesNotMatch(first.stdout, /@/);
  f.state.now = new Date(f.state.now.getTime() + HOUR);
  const second = await f.cli('pull');
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout)[0].added, 0);
  assert.equal(f.mock.calls('GET', '/contacts')[1]?.query.get('modifiedSince'), fixed);
  assert.deepEqual(f.mock.calls('GET', '/smtp/blockedContacts').map(({ query }) => query.get('endDate')),
    ['2026-11-29', '2026-11-29']);
  const rows = f.useDb((db) => db.prepare('SELECT email, reason, source, note FROM suppressions ORDER BY email').all());
  assert.deepEqual(rows.map((row) => [row.email, row.reason, row.source, row.note]), [
    ['blacklist@example.org', 'manual', 'brevo', 'provider-blocklist'],
    ['bounce@example.org', 'bounced', 'brevo', 'hard-bounce'],
    ['leave@example.org', 'unsubscribed', 'brevo', 'unsubscribed'],
    ['report@example.org', 'complained', 'brevo', 'contact-flagged-as-spam'],
    ['unknown@example.org', 'manual', 'brevo', 'provider-blocklist'],
  ]);
  assert.equal(f.useDb((db) => db.prepare("SELECT COUNT(*) AS n FROM sync_log WHERE direction = 'pull' AND provider = 'brevo' AND status = 'ok'").get()?.n), 2);
  assert.deepEqual(f.useDb((db) => db.prepare("SELECT json_extract(counts, '$.account_ref') AS ref FROM sync_log ORDER BY id")
    .all().map(({ ref }) => ref)), [accountRef(), accountRef()]);
  assert.ok(f.mock.requests.every(({ method }) => method === 'GET'));
});

test('pull refuses a mismatched or legacy suppression cursor before reading suppressions', async (t) => {
  const f = fixture(t);
  assert.equal((await f.cli('pull')).code, 0);
  const start = f.mock.requests.length;
  f.mock.state.accountEmail = OTHER_ACCOUNT;
  refused(await f.cli('pull'), /provider account does not match the recorded suppression cursor/);
  assert.deepEqual(f.mock.requests.slice(start).map(({ method, path }) => [method, path]), [['GET', '/account']]);

  f.mock.state.accountEmail = ACCOUNT_EMAIL;
  f.useDb((db) => db.exec("UPDATE sync_log SET counts = json_remove(counts, '$.account_ref')"));
  refused(await f.cli('pull'), /suppression cursor has no provider account reference and needs human review/);
  assert.equal(f.mock.calls('GET', '/contacts').length, 1);
  assert.equal(f.useDb((db) => db.prepare('SELECT COUNT(*) AS n FROM sync_log').get()?.n), 1);
});

test('a new plan advances to the second batch and an expired second-batch import resumes under the same plan id', async (t) => {
  const f = fixture(t);
  f.contact('one');
  f.contact('two');
  f.contact('three');
  f.writeCampaign({ batches: [1, 1, 1] });
  const first = await f.plan();
  await f.seedTest();
  assert.equal((await f.run(first)).code, 0);
  f.state.now = new Date(f.state.now.getTime() + 48 * HOUR);
  assert.equal((await f.cli('pull')).code, 0);
  const second = await f.plan();
  assert.equal(second.first_batch, 2);
  assert.deepEqual(second.batches, [1, 1]);
  assert.notEqual(first.plan_id, second.plan_id);

  f.mock.state.afterRequest = ({ method, path }) => {
    if (method === 'POST' && path === '/contacts/import') {
      f.mock.state.afterRequest = () => {};
      throw new Error('connection lost');
    }
  };
  assert.equal((await f.run(second)).code, 1);
  f.state.now = new Date(f.state.now.getTime() + 24 * HOUR);
  refused(await f.run(second), /24 hours old/);
  const renewed = await f.plan();
  assert.equal(renewed.plan_id, second.plan_id);
  assert.equal((await f.run(renewed)).code, 0);
  const queued = f.useDb((db) => db.prepare('SELECT batch_no, status FROM campaign_recipients ORDER BY batch_no').all());
  assert.deepEqual(queued.map(({ batch_no, status }) => [batch_no, status]), [[1, 'submitted'], [2, 'submitted']]);
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 3);
});

test('plan counts missing and invalid activity as unverified and uses the masking key for audience and batch hashes', async (t) => {
  const f = fixture(t);
  const recent = f.contact('recent');
  f.contact('missing', { date: null });
  f.contact('invalid', { date: 'not-a-date' });
  const plan = await f.plan();
  assert.equal(plan.counts.never_mailed_unknown_activity, 2);
  assert.equal(plan.counts.excluded.unverified, 2);
  assert.equal(plan.counts.audience, 1);
  const expected = createHmac('sha256', MASK_KEY).update(JSON.stringify([recent])).digest('hex');
  assert.equal(plan.audience_hash, expected);
  const details = JSON.parse(fs.readFileSync(path.join(f.workspace, plan.plan_file), 'utf8'));
  assert.deepEqual(details.batch_hashes, [expected]);
  f.state.env.MASK_HMAC_KEY = 'second-fixture-key';
  assert.notEqual((await f.plan()).plan_id, plan.plan_id);
  f.writeCampaign({ accept_unverified: true });
  const accepted = await f.plan();
  assert.equal(accepted.counts.audience, 3);
  assert.equal(accepted.counts.never_mailed_unknown_activity, 2);
  delete f.state.env.MASK_HMAC_KEY;
  refused(await f.cli('plan', campaign), /MASK_HMAC_KEY is missing/);
});

test('plan uses warm-up before provider completion and whenever a majority of recipients are new', async (t) => {
  const f = fixture(t);
  f.useDb((db) => db.exec(`
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
    INSERT INTO contacts (email, email_domain, email_status, first_seen_at, created_at, updated_at)
      SELECT printf('contact%03d', i) || '@' || 'example.org', 'example.org', 'valid', '${recentDate}', '${recentDate}', '${recentDate}' FROM n;
    INSERT INTO consents (contact_id, source, status) SELECT id, 'source', 'granted' FROM contacts;
    INSERT INTO campaigns VALUES ('older', 'brevo', 'strict', 'sending', NULL, '${fixed}', '${fixed}');
    INSERT INTO campaign_recipients (campaign_id, email, batch_no, status, updated_at)
      SELECT 'older', email, 1, 'submitted', '${fixed}' FROM contacts WHERE id <= 125;
  `));
  assert.deepEqual((await f.plan()).batches, [200, 50]);
  f.useDb((db) => db.exec("UPDATE campaigns SET status = 'completed' WHERE id = 'older'"));
  assert.deepEqual((await f.plan()).batches, [250]);
  f.useDb((db) => db.exec("DELETE FROM campaign_recipients WHERE email = 'contact125' || '@' || 'example.org'"));
  assert.deepEqual((await f.plan()).batches, [200, 50]);
  f.writeCampaign({ batches: [301] });
  refused(await f.cli('plan', campaign), /exceeds the daily cap/);
});

test('run reconciles before spacing, halts on prior stats and gates on positive provider sent counts', async (t) => {
  const f = fixture(t);
  f.contact('new');
  f.contact('next');
  f.writeCampaign({ batches: [1, 1] });
  const plan = await f.plan();
  await f.seedTest();
  const prior = f.priorBatch(plan, 1, 1);
  prior.status = 'queued';
  refused(await f.run(plan), /previous batch must be reconciled/);
  prior.status = 'sent';
  for (const sent of [null, 0]) {
    f.mock.state.stats.sent = sent;
    refused(await f.run(plan), /positive provider sent count/);
  }
  f.mock.state.stats.sent = 100;
  f.mock.state.stats.complaints = 1;
  refused(await f.run(plan), /campaign is halted/);
  assert.equal(f.useDb((db) => db.prepare('SELECT status FROM campaigns WHERE id = ?').get(campaign)?.status), 'halted');
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 1);
});

test('status completes only after the final batch has been reconciled and observed at 48 hours', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  assert.equal((await f.run(plan)).code, 0);
  f.state.now = new Date(Date.parse(fixed) + 48 * HOUR - 1);
  const early = await f.cli('status', campaign);
  assert.equal(early.code, 0, early.stderr);
  assert.equal(JSON.parse(early.stdout).status, 'sending');
  f.state.now = new Date(Date.parse(fixed) + 48 * HOUR);
  const observed = await f.cli('status', campaign);
  assert.equal(observed.code, 0, observed.stderr);
  assert.equal(JSON.parse(observed.stdout).status, 'completed');
});

test('status uses accepted counts and local outcomes for rates and records outcome suppressions only once', async (t) => {
  const f = fixture(t);
  const one = f.contact('one');
  const two = f.contact('two');
  const three = f.contact('three');
  const plan = await f.plan();
  await f.seedTest();
  assert.equal((await f.run(plan)).code, 0);
  f.mock.state.stats = { sent: 0, hardBounces: 1, unsubscriptions: null, complaints: null };
  f.state.sender = { ...brevo, async results() {
    return [
      { email: one, outcome: 'hard_bounced' },
      { email: two, outcome: 'hard_bounced' },
      { email: three, outcome: 'unsubscribed' },
      { email: three, outcome: 'complained' },
      { email: 'unplanned@example.org', outcome: 'complained' },
    ];
  } };
  const status = await f.cli('status', campaign);
  assert.equal(status.code, 0, status.stderr);
  const result = JSON.parse(status.stdout);
  assert.equal(result.status, 'halted');
  assert.equal(result.sent, 3);
  assert.equal(result.rates.hard_bounces, 2 / 3);
  assert.equal(result.rates.complaints, 1 / 3);
  f.mock.state.stats.delivered = 2;
  assert.equal((await f.cli('status', campaign)).code, 0);
  const suppressions = f.useDb((db) => db.prepare('SELECT email, reason, source FROM suppressions ORDER BY email, reason').all());
  assert.deepEqual(suppressions.map(({ email, reason, source }) => [email, reason, source]), [
    [one, 'bounced', 'brevo'], [three, 'complained', 'brevo'], [three, 'unsubscribed', 'brevo'], [two, 'bounced', 'brevo'],
  ]);
});

test('status records a membership mismatch and only exports again when campaign statistics change', async (t) => {
  const f = fixture(t);
  const one = f.contact('one');
  f.contact('two');
  const plan = await f.plan();
  await f.seedTest();
  f.mock.state.importEmails = (emails) => emails.slice(0, 1);
  assert.equal((await f.run(plan)).code, 0);
  f.mock.lists.delete([...f.mock.lists.keys()].at(-1)!);
  f.mock.state.stats.hardBounces = 1;
  f.mock.exports.set('hardBounces', `Email\r\n${one}\r\n`);
  for (const expectedExports of [1, 1, 2]) {
    if (expectedExports === 2) f.mock.state.stats.delivered = 99;
    const status = await f.cli('status', campaign);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).batches[0].note, 'list-membership-count-mismatch');
    assert.equal(f.mock.calls('POST', /\/exportRecipients$/).length, expectedExports);
  }
  assert.equal(f.useDb((db) => db.prepare("SELECT COUNT(*) AS n FROM campaign_recipients WHERE status = 'skipped'").get()?.n), 0);
});

test('resolve requires confirmation, verifies a draft for not-sent and permits a fresh attempt', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  f.mock.state.sendStatus = 'draft';
  f.mock.state.sendError = 400;
  refused(await f.run(plan), /failed before sending/);
  refused(await f.cli('resolve', campaign, '--batch', '1', '--as', 'not-sent'), /requires --confirm/);
  refused(await f.cli('resolve', campaign, '--batch', '1', '--test', '1', '--as', 'not-sent', '--confirm'), /Choose --batch/);
  const original = [...f.mock.campaigns.values()].at(-1)!;
  original.status = 'sent';
  refused(await f.cli('resolve', campaign, '--batch', '1', '--as', 'not-sent', '--confirm'), /draft or absent/);
  original.status = 'draft';
  f.mock.state.accountEmail = OTHER_ACCOUNT;
  const mismatched = f.mock.requests.length;
  refused(await f.cli('resolve', campaign, '--batch', '1', '--as', 'not-sent', '--confirm'),
    /provider account does not match the recorded delivery/);
  assert.deepEqual(f.mock.requests.slice(mismatched).map(({ method, path }) => [method, path]), [['GET', '/account']]);
  assert.equal(f.useDb((db) => db.prepare('SELECT COUNT(*) AS n FROM campaign_recipients').get()?.n), 1);
  f.mock.state.accountEmail = ACCOUNT_EMAIL;
  const start = f.mock.requests.length;
  const resolved = await f.cli('resolve', campaign, '--batch', '1', '--as', 'not-sent', '--confirm');
  assert.equal(resolved.code, 0, resolved.stderr);
  assert.ok(f.mock.requests.slice(start).every(({ method }) => method === 'GET'));
  assert.equal(f.useDb((db) => db.prepare('SELECT COUNT(*) AS n FROM campaign_recipients').get()?.n), 0);
  refused(await f.run(plan), /new plan/);
  const replacement = await f.plan();
  assert.equal(replacement.first_batch, 1);
  f.mock.state.sendStatus = 'sent';
  f.mock.state.sendError = null;
  assert.equal((await f.run(replacement)).code, 0);
  const names = f.mock.calls('POST', '/emailCampaigns').map(({ body }) => body?.name);
  assert.equal(new Set(names).size, 3);
  assert.equal(f.useDb((db) => db.prepare('SELECT state FROM campaign_batches').get()?.state), 'submitted');
});

test('resolve records verified sent deliveries and accepts campaign resume or cancel with the original halt reason', async (t) => {
  const f = fixture(t);
  f.contact('one');
  const plan = await f.plan();
  await f.seedTest();
  f.mock.state.sendStatus = 'draft';
  f.mock.state.sendError = 400;
  refused(await f.run(plan), /failed before sending/);
  const writes = f.mock.calls('POST', /\/sendNow$/).length;
  const sent = await f.cli('resolve', campaign, '--batch', '1', '--as', 'sent', '--confirm');
  assert.equal(sent.code, 0, sent.stderr);
  assert.equal(f.useDb((db) => db.prepare('SELECT status FROM campaign_recipients').get()?.status), 'submitted');
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, writes);
  const halt = () => f.useDb((db) => db.exec("UPDATE campaigns SET status = 'halted', halt_reason = 'hard_bounces-threshold'"));
  halt();
  const resumed = await f.cli('resolve', campaign, '--campaign', 'resume', '--confirm');
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(JSON.parse(resumed.stdout).status, 'sending');
  assert.equal(f.useDb((db) => db.prepare('SELECT halt_reason FROM campaigns').get()?.halt_reason), 'hard_bounces-threshold');
  halt();
  const cancelled = await f.cli('resolve', campaign, '--campaign', 'cancel', '--confirm');
  assert.equal(cancelled.code, 0, cancelled.stderr);
  assert.equal(JSON.parse(cancelled.stdout).status, 'cancelled');
  refused(await f.run(plan), /cancelled/);
});

test('a needs-human test allows a new test and can be resolved as not sent when its draft is absent', async (t) => {
  const f = fixture(t);
  f.mock.state.sendStatus = 'draft';
  f.mock.state.afterRequest = ({ path }) => {
    if (!path.endsWith('/sendNow')) return;
    f.mock.state.afterRequest = () => {};
    throw new Error('lost send response');
  };
  assert.equal((await f.cli('test', campaign, '--to', 'me', '--confirm')).code, 1);
  assert.equal((await f.cli('status', campaign)).code, 0);
  f.mock.state.sendStatus = 'sent';
  await f.seedTest();
  f.mock.campaigns.delete([...f.mock.campaigns.keys()][0]!);
  const result = await f.cli('resolve', campaign, '--test', '1', '--as', 'not-sent', '--confirm');
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.useDb((db) => db.prepare('SELECT state FROM campaign_tests ORDER BY id').all()).map(({ state }) => state),
    ['failed', 'submitted']);
  assert.equal(f.mock.calls('POST', /\/sendNow$/).length, 2);
});

test('replan pins the unfinished batch while allowing other recipients to change', async (t) => {
  const f = fixture(t);
  const current = f.contact('first');
  f.contact('later');
  f.writeCampaign({ batches: [1, 1] });
  const initial = await f.plan();
  await f.seedTest();
  f.mock.state.afterRequest = ({ path }) => {
    if (path !== '/contacts/import') return;
    f.mock.state.afterRequest = () => {};
    throw new Error('lost import response');
  };
  assert.equal((await f.run(initial)).code, 1);
  f.contact('earlier');
  const replacement = await f.plan();
  assert.notEqual(replacement.plan_id, initial.plan_id);
  assert.deepEqual(replacement.batches, [1, 1, 1]);
  f.useDb((db) => db.prepare("INSERT INTO suppressions (email, reason, source, created_at) VALUES (?, 'manual', 'override', ?)")
    .run(current, fixed));
  refused(await f.cli('plan', campaign), /Batch audience changed/);
  refused(await f.run(replacement), /Batch audience changed/);
  f.useDb((db) => db.prepare('DELETE FROM suppressions WHERE email = ?').run(current));
  assert.equal((await f.run(replacement)).code, 0);
  const imported = f.mock.calls('POST', '/contacts/import').at(-1)?.body?.jsonBody;
  assert.deepEqual(imported, [{ email: current }]);
});
