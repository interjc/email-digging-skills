import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { sender } from '../../../providers/brevo/index.ts';
import { ACCOUNT_EMAIL, API_KEY, MASK_KEY, mockBrevo, SENDER_EMAIL } from '../../../providers/brevo/test-fixture.ts';
import { migrate, openDb } from '../db.ts';
import { reconcile } from './reconcile.ts';
import { keyedHash } from './campaign.ts';
import { initialState, savedCampaign } from './records.ts';
import { runCampaign } from './workflow.ts';
import type { Sending } from './workflow.ts';

test('zero provider sends block strict completion and leave the loose campaign gated', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'send-workflow-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspace, 'overrides'));
  const db = openDb(':memory:');
  t.after(() => db.close());
  migrate(db, path.resolve(import.meta.dirname, '../../../schema/migrations'));
  const now = '2026-11-28T10:00:00.000Z';
  const requested = '2026-11-26T10:00:00.000Z';
  db.prepare(`INSERT INTO campaigns (id, provider, list, status, created_at, updated_at)
    VALUES ('strict', 'brevo', 'strict', 'sending', ?, ?), ('loose', 'brevo', 'not_blocked', 'planned', ?, ?)`)
    .run(requested, requested, now, now);
  db.prepare(`INSERT INTO campaign_plans (id, campaign_id, content_hash, audience_hash, audience_count, batches, plan_file, created_at)
    VALUES ('strict-plan', 'strict', 'content', 'audience', 1, '[1]', 'strict.json', ?),
           ('loose-plan', 'loose', 'content', 'audience', 1, '[1]', 'loose.json', ?)`).run(requested, now);
  db.prepare(`INSERT INTO campaign_batches (campaign_id, batch_no, plan_id, content_hash, planned_count, accepted_count,
                  state, provider_ref, provider_state, requested_at, created_at, updated_at)
    VALUES ('strict', 1, 'strict-plan', 'content', 1, 1, 'submitted', '1', ?, ?, ?, ?)`)
    .run(initialState({ name: 'strict-b1', input_hash: 'fixture' }, keyedHash(['brevo-account', ACCOUNT_EMAIL], MASK_KEY)),
      requested, requested, requested);

  const mock = mockBrevo();
  mock.campaigns.set(1, { name: 'strict-b1', list: 1, status: 'sent' });
  mock.state.stats.sent = 0;
  mock.state.stats.delivered = 0;
  const run: Sending = {
    db, sender, maskKey: MASK_KEY,
    ctx: { workspace, env: { BREVO_API_KEY: API_KEY, MASK_HMAC_KEY: MASK_KEY },
      config: {}, fetch: mock.fetch, now: () => new Date(now), log() {} },
    config: {
      workspace, sources: { priority: [] }, consent: { opt_in_bases: ['opt_in'], opt_in_sources: [] },
      masking: { keep_domain: true }, backups: { keep: 20 }, sending: { senders: {}, test_recipients: {}, quiet_hours: null },
      providers: {},
    },
    campaign: {
      id: 'loose', provider: 'brevo', list: 'not_blocked', senderAlias: 'default', tags: [], excludeTags: [],
      batches: [1], acceptUnverified: false, contentHash: 'content', warnings: [],
      content: { subject: 'Example launch', preheader: null, html: '<p>Newsletter</p>', text: null,
        from: { email: SENDER_EMAIL, name: 'Example Sender' }, reply_to: null, uses_name: false, scheduled_at: null },
    },
    resolver: { async resolveTxt() { return []; } },
  };
  const status = () => reconcile(db, sender, run.ctx, savedCampaign(db, 'strict'));
  const runLoose = () => runCampaign(run, 'loose-plan', 1);
  const zero = await status();
  assert.equal(zero.batches[0]?.statistics?.sent, 0);
  assert.equal(zero.batches[0]?.reconciled_at, now);
  assert.equal(zero.status, 'sending');
  await assert.rejects(runLoose(), /Complete a strict campaign/);

  // Simulate a campaign completed by the old rule using the same persisted zero-send evidence.
  db.exec("UPDATE campaigns SET status = 'completed' WHERE id = 'strict'");
  await assert.rejects(runLoose(), /Complete a strict campaign/);

  db.exec("UPDATE campaigns SET status = 'sending' WHERE id = 'strict'");
  mock.state.stats.sent = 1;
  assert.equal((await status()).status, 'completed');
  await assert.rejects(runLoose(), /No submitted test/);
  assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
});
