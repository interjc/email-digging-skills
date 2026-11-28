import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { loadProvider, loadSender } from '../index.ts';
import type { Delivery, DeliveryJournal, SenderContext } from '../../scripts/lib/types.ts';
import { csvEmails } from './api.ts';
import { sender } from './index.ts';
import { ACCOUNT_EMAIL, API_KEY, MASK_KEY, mockBrevo, SENDER_EMAIL } from './test-fixture.ts';

const initial: DeliveryJournal = { state: 'pending', accepted_count: null, provider_ref: null, provider_state: {}, note: null };
const recipients = [{ email: 'one@example.org', name: 'Example Name' }, { email: 'two@example.org', name: null }];
const delivery: Delivery = {
  campaign_id: 'launch', kind: 'batch', batch_no: 1, name: 'edp-launch-b1-12345678', recipients,
  content: {
    subject: 'Hi {{name}}', preheader: 'News', html: '<p>Hi {{name|friend}}</p>', text: 'Hi {{name|friend}}',
    from: { email: SENDER_EMAIL, name: 'Example Sender' }, reply_to: null, uses_name: true, scheduled_at: null,
  },
};
const time = '2026-11-28T10:00:00.000Z';

function context(mock: ReturnType<typeof mockBrevo>): SenderContext {
  return { workspace: '/synthetic', env: { BREVO_API_KEY: API_KEY, MASK_HMAC_KEY: MASK_KEY },
    config: { folder_id: 39 }, fetch: mock.fetch, now: () => new Date(time), log: () => {} };
}

test('Brevo loads as a Sender and Listmonk keeps its export capability', async () => {
  assert.equal(await loadSender('brevo'), sender);
  assert.equal((await loadProvider('listmonk')).name, 'listmonk');
  await assert.rejects(loadSender('listmonk'), /does not have a valid Sender/);
  await assert.rejects(loadSender('../brevo'), /Unknown sending provider/);
});

test('Brevo preflight checks account, active sender, authenticated domain and configured name attribute', async () => {
  const mock = mockBrevo();
  const ctx = context(mock);
  const checks = await sender.preflight(ctx, delivery.content);
  assert.deepEqual(checks.problems, []);
  assert.equal(checks.credits_left, 300);
  assert.equal(checks.daily_cap, 300);
  assert.equal(checks.sender_verified, true);
  assert.equal(checks.domain_authenticated, true);
  assert.equal(checks.account_ref, createHmac('sha256', MASK_KEY).update(JSON.stringify(['brevo-account', ACCOUNT_EMAIL])).digest('hex'));
  assert.doesNotMatch(JSON.stringify(checks), /owner@example\.org/);
  assert.deepEqual(mock.requests.map(({ path }) => path), ['/account', '/senders', '/senders/domains/example.org', '/contacts/attributes']);
  ctx.config.name_attribute = 'MISSING';
  assert.match((await sender.preflight(ctx, delivery.content)).problems.join(' '), /name attribute/);
  assert.ok((await sender.preflight(ctx, { ...delivery.content, scheduled_at: time })).problems.some((problem) => problem.includes('quiet-hours')));
});

test('Brevo preflight returns no account reference without the account email or masking key', async () => {
  const mock = mockBrevo();
  const ctx = context(mock);
  mock.state.accountEmail = null;
  assert.equal((await sender.preflight(ctx, delivery.content)).account_ref, null);
  mock.state.accountEmail = ACCOUNT_EMAIL;
  delete ctx.env.MASK_HMAC_KEY;
  assert.equal((await sender.preflight(ctx, delivery.content)).account_ref, null);
});

test('Brevo retries a rate-limited read at most once and never retries sendNow', async () => {
  const response = () => new Response(null, { status: 429, headers: { 'x-sib-ratelimit-reset': '0' } });
  const mock = mockBrevo(({ path }) => path === '/account' || path.endsWith('/sendNow') ? response() : undefined);
  const ctx = context(mock);
  assert.match((await sender.preflight(ctx, delivery.content)).problems.join(' '), /HTTP 429/);
  assert.equal(mock.calls('GET', '/account').length, 2);
  let saved = initial;
  await assert.rejects(sender.submit(ctx, delivery, saved, (row) => { saved = row; }), /HTTP 429/);
  assert.equal(saved.state, 'send_requested');
  const next = await sender.submit(ctx, delivery, saved, () => {});
  assert.equal(next.state, 'needs_human');
  assert.equal(mock.calls('POST', /\/sendNow$/).length, 1);
});

test('Brevo sends minimum contact data and maps personalization in the HTML and subject', async () => {
  const mock = mockBrevo();
  mock.state.afterRequest = ({ method, path }) => {
    if (method === 'POST' && path === '/emailCampaigns') mock.lists.get(1)!.emails.reverse();
  };
  assert.equal((await sender.submit(context(mock), delivery, initial, () => {})).state, 'submitted');
  assert.deepEqual(mock.requests.slice(-3).map(({ method, path }) => [method, path]), [
    ['GET', '/emailCampaigns/3'], ['GET', '/contacts/lists/1/contacts'], ['POST', '/emailCampaigns/3/sendNow'],
  ]);
  assert.deepEqual(mock.calls('POST', '/contacts/import')[0]?.body, {
    listIds: [1], updateExistingContacts: true, emptyContactsAttributes: false,
    jsonBody: [{ email: 'one@example.org', attributes: { FIRSTNAME: 'Example Name' } }, { email: 'two@example.org' }],
  });
  const payload = mock.calls('POST', '/emailCampaigns')[0]?.body;
  assert.equal(payload?.subject, 'Hi {{ contact.FIRSTNAME }}');
  assert.equal(payload?.htmlContent, '<p>Hi {{ contact.FIRSTNAME | default: "friend" }}</p>');
  assert.deepEqual(payload?.recipients, { listIds: [1] });
  assert.equal(payload?.type, undefined);
  assert.equal(payload?.scheduledAt, undefined);
});

test('Brevo refuses an oversized list and rejects an unexpected list member even at the planned count', async () => {
  for (const oversized of [true, false]) {
    const mock = mockBrevo();
    mock.state.importEmails = (emails) => [...(oversized ? emails : emails.slice(1)), 'other@example.org'];
    const result = await sender.submit(context(mock), delivery, initial, () => {});
    assert.equal(result.state, 'failed');
    assert.equal(result.note, 'unplanned-list-members');
    assert.equal(mock.calls('POST', '/emailCampaigns').length, 0);
    assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
  }
});

test('Brevo stops when a contact joins the delivery list after campaign creation', async () => {
  const mock = mockBrevo();
  mock.state.afterRequest = ({ method, path }) => {
    if (method === 'POST' && path === '/emailCampaigns') {
      mock.lists.get(1)!.emails.push('other@example.org');
    }
  };
  let saved = initial;
  const result = await sender.submit(context(mock), delivery, initial, (row) => { saved = row; });
  assert.equal(result.state, 'needs_human');
  assert.equal(result.note, 'pre-send-list-membership-changed');
  assert.deepEqual(saved, result);
  assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
});

test('Brevo stops when a partial list swaps one planned contact for another', async () => {
  const mock = mockBrevo();
  mock.state.importEmails = (emails) => emails.slice(0, 1);
  mock.state.afterRequest = ({ method, path }) => {
    if (method === 'POST' && path === '/emailCampaigns') {
      mock.lists.get(1)!.emails = [recipients[1]!.email];
    }
  };
  const result = await sender.submit(context(mock), delivery, initial, () => {});
  assert.equal(result.state, 'needs_human');
  assert.equal(result.note, 'pre-send-list-membership-changed');
  assert.equal(result.accepted_count, 1);
  assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
});

test('Brevo refuses a saved campaign with changed targets or sender', async () => {
  for (const change of [
    { recipients: { lists: [1, 2] } },
    { recipients: { lists: [1], segments: [2] } },
    { recipients: { lists: [1], exclusionLists: [2] } },
    { recipients: { lists: [1], exclusionLists: 2 } },
    { sender: { ...delivery.content.from, email: 'other@example.org' } },
    { sender: { ...delivery.content.from, name: 'Other Sender' } },
  ]) {
    const mock = mockBrevo(({ path }) => /^\/emailCampaigns\/\d+$/.test(path) ? Response.json({
      status: 'draft', sender: delivery.content.from, recipients: { lists: [1] }, ...change,
    }) : undefined);
    const result = await sender.submit(context(mock), delivery, initial, () => {});
    assert.equal(result.state, 'needs_human');
    assert.equal(result.note, 'recorded-campaign-does-not-match-delivery');
    assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
  }
});

test('Brevo stops when a saved draft has no verified membership fingerprint', async () => {
  const mock = mockBrevo();
  const ctx = context(mock);
  let saved = initial;
  await assert.rejects(sender.submit(ctx, delivery, initial, (row) => {
    saved = row;
    if (row.state === 'campaign_created') throw new Error('interrupted after saving');
  }), /interrupted/);
  delete saved.provider_state.list_membership_hash;
  const result = await sender.submit(ctx, delivery, saved, () => {});
  assert.equal(result.state, 'needs_human');
  assert.equal(result.note, 'missing-verified-list-membership');
  assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
});

test('Brevo refuses an empty batch or a partial test before creating a campaign', async () => {
  for (const kind of ['batch', 'test'] as const) {
    const mock = mockBrevo();
    mock.state.importEmails = (emails) => emails.slice(0, kind === 'batch' ? 0 : 1);
    const result = await sender.submit(context(mock), { ...delivery, kind }, initial, () => {});
    assert.equal(result.state, 'failed');
    assert.equal(result.note, 'insufficient-list-members');
    assert.equal(mock.calls('POST', '/emailCampaigns').length, 0);
    assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
  }
});

test('Brevo falls back to campaign statistics for empty and all-zero global totals', async () => {
  const mock = mockBrevo();
  const ctx = context(mock);
  const journal = await sender.submit(ctx, delivery, initial, () => {});
  mock.state.campaignStats = [{ sent: 12, hardBounces: 1 }, { sent: 3, hardBounces: 2 }];
  const emptyGlobals: Array<Record<string, number>> = [{}, { sent: 0, delivered: 0, hardBounces: 0 }];
  for (const global of emptyGlobals) {
    mock.state.stats = global;
    const status = await sender.status(ctx, journal);
    assert.equal(status.sent, 15);
    assert.equal(status.hard_bounces, 3);
  }
  mock.state.stats = { sent: 31, hardBounces: 0 };
  assert.equal((await sender.status(ctx, journal)).sent, 31);
});

test('Brevo treats a collection with neither its key nor count as empty', async () => {
  const mock = mockBrevo(({ method, path }) => method === 'GET' &&
    ['/contacts/lists', '/emailCampaigns', '/smtp/blockedContacts', '/contacts'].includes(path) ? Response.json({}) : undefined);
  const ctx = context(mock);
  assert.deepEqual(await sender.pullSuppressions(ctx, null), []);
  assert.equal((await sender.submit(ctx, delivery, initial, () => {})).state, 'submitted');
});

test('Brevo checks a definite send rejection once and records draft as failed or already sent as submitted', async () => {
  for (const status of ['draft', 'sent']) {
    const mock = mockBrevo();
    mock.state.sendStatus = status;
    mock.state.sendError = 400;
    const result = await sender.submit(context(mock), delivery, initial, () => {});
    assert.equal(result.state, status === 'draft' ? 'failed' : 'submitted');
    assert.equal(result.note, status === 'draft' ? 'send-request-http-400' : null);
    assert.equal(mock.calls('POST', /\/sendNow$/).length, 1);
    assert.equal(mock.calls('GET', /\/emailCampaigns\/\d+$/).length, 2);
  }
});

test('Brevo result reports use process exports, read only email cells and omit the API key on downloads', async () => {
  const mock = mockBrevo();
  mock.state.stats.hardBounces = 1;
  mock.state.stats.unsubscriptions = 1;
  mock.exports.set('hardBounces', '\uFEFF"EMAIL","NOTES"\r\n"one@example.org","first line\r\nwith ""quotes"""\r\n');
  mock.exports.set('unsubscribed', 'Email;Note\r\ntwo@example.org;ignored\r\n');
  const ctx = context(mock);
  const journal = await sender.submit(ctx, delivery, initial, () => {});
  assert.deepEqual(await sender.results(ctx, journal), [
    { email: 'one@example.org', outcome: 'hard_bounced' },
    { email: 'two@example.org', outcome: 'unsubscribed' },
  ]);
  assert.equal(mock.calls('POST', /\/exportRecipients$/).length, 2);
  assert.throws(() => csvEmails('Name\nOnly a name\n'), /missing its email/);
  assert.throws(() => csvEmails('Email,Note\na@example.org,"unfinished'), /incomplete/);
});

test('Brevo resumes after every durable delivery step and after lost create, import and send responses', async () => {
  const states = ['list_created', 'import_submitted', 'import_verified', 'campaign_created', 'submitted'] as const;
  for (const state of states) {
    const mock = mockBrevo();
    const ctx = context(mock);
    let saved = initial;
    await assert.rejects(sender.submit(ctx, delivery, saved, (row) => {
      saved = row;
      if (row.state === state) throw new Error('interrupted after saving');
    }), /interrupted/);
    const final = await sender.submit(ctx, delivery, saved, (row) => { saved = row; });
    assert.equal(final.state, 'submitted', state);
    assert.equal(mock.calls('POST', '/contacts/lists').length, 1, state);
    assert.equal(mock.calls('POST', '/contacts/import').length, 1, state);
    assert.equal(mock.calls('POST', '/emailCampaigns').length, 1, state);
    assert.equal(mock.calls('POST', /\/sendNow$/).length, 1, state);
  }

  for (const route of ['/contacts/lists', '/contacts/import', '/emailCampaigns', /\/sendNow$/]) {
    const mock = mockBrevo();
    const ctx = context(mock);
    let saved = initial;
    mock.state.afterRequest = ({ method, path }) => {
      if (method === 'POST' && (typeof route === 'string' ? route === path : route.test(path))) {
        mock.state.afterRequest = () => {};
        throw new Error('lost response containing private provider content');
      }
    };
    await assert.rejects(sender.submit(ctx, delivery, saved, (row) => { saved = row; }), /did not return a usable response/);
    if (route === '/contacts/import') assert.equal(saved.provider_state.import_started_at, time);
    assert.equal((await sender.submit(ctx, delivery, saved, (row) => { saved = row; })).state, 'submitted');
    assert.equal(mock.calls('POST', '/contacts/lists').length, 1);
    const imports = mock.calls('POST', '/contacts/import');
    assert.equal(imports.length, route === '/contacts/import' ? 2 : 1);
    if (imports.length === 2) assert.deepEqual(imports[0]?.body, imports[1]?.body);
    assert.equal(mock.calls('POST', '/emailCampaigns').length, 1);
    assert.equal(mock.calls('POST', /\/sendNow$/).length, 1);
  }
});

test('Brevo resumes a journaled send request as needs_human when the campaign is still draft', async () => {
  const mock = mockBrevo();
  const ctx = context(mock);
  let saved = initial;
  // Simulate interruption before the HTTP request, after the send intent has been committed.
  await assert.rejects(sender.submit(ctx, delivery, saved, (row) => {
    saved = row;
    if (row.state === 'send_requested') throw new Error('interrupted at send intent');
  }), /interrupted at send intent/);
  assert.equal((await sender.submit(ctx, delivery, saved, () => {})).state, 'needs_human');
  assert.equal(mock.calls('POST', /\/sendNow$/).length, 0);
});
