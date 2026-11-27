import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadProvider } from '../index.ts';
import { migrate, openDb } from '../../scripts/lib/db.ts';
import { PreconditionError } from '../../scripts/lib/errors.ts';
import { layoutDirs, workspaceLayout } from '../../scripts/lib/paths.ts';
import type { ProviderContext } from '../../scripts/lib/types.ts';

const migrations = path.resolve(import.meta.dirname, '../../schema/migrations');

test('Listmonk adapter discovery and phase 1 operation boundaries', async () => {
  const provider = await loadProvider('listmonk');
  const ctx: ProviderContext = { workspace: '', dbPath: '', env: {}, dryRun: false, log: () => {} };
  assert.deepEqual(provider.envKeys, ['LISTMONK_URL', 'LISTMONK_USERNAME', 'LISTMONK_API_TOKEN', 'LISTMONK_LIST_ID']);
  await assert.rejects(provider.pushContacts(ctx, { list: 'strict' }), PreconditionError);
  await assert.rejects(provider.pullSuppressions(ctx), /not implemented in phase 1/);
  await assert.rejects(loadProvider('../listmonk'), /Available providers: listmonk/);
});

test('D37: Listmonk dry run includes attributes.tags and applies tag filter and safe filename', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'listmonk-tags-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const layout = workspaceLayout(ws);
  for (const dir of layoutDirs(layout)) fs.mkdirSync(dir, { recursive: true });
  const db = openDb(layout.dbPath);
  migrate(db, migrations);
  db.exec(`
    INSERT INTO sources (name, kind, priority, updated_at) VALUES ('shop', 'product', 1, '2026');
    INSERT INTO contacts (id, email, email_domain, name, locale, email_status, flags, created_at, updated_at) VALUES
      (1, 'pro@example.com', 'example.com', 'Pro User', 'en', 'valid', '[]', '2026', '2026'),
      (2, 'free@example.com', 'example.com', 'Free User', 'ja', 'valid', '[]', '2026', '2026'),
      (3, 'plain@example.com', 'example.com', 'Plain User', NULL, 'valid', '[]', '2026', '2026');
    INSERT INTO contact_sources (contact_id, source, raw_email) VALUES
      (1, 'shop', 'pro@example.com'), (2, 'shop', 'free@example.com'), (3, 'shop', 'plain@example.com');
    INSERT INTO consents (contact_id, source, status) VALUES
      (1, 'shop', 'granted'), (2, 'shop', 'granted'), (3, 'shop', 'granted');
    INSERT INTO contact_tags (contact_id, tag, origin, rule) VALUES
      (1, 'plan:pro', 'shop', 'meta.md tags[0]'),
      (1, 'paid', 'shop', 'meta.md tags[1]'),
      (2, 'plan:free', 'shop', 'meta.md tags[0]');
  `);
  db.close();

  const provider = await loadProvider('listmonk');
  const ctx: ProviderContext = { workspace: ws, dbPath: layout.dbPath, env: {}, dryRun: true, log: () => {} };

  const single = await provider.pushContacts(ctx, { list: 'strict', tags: ['plan:pro'] });
  assert.equal(single.to_add, 1);
  assert.ok(single.export_file);
  assert.match(path.basename(single.export_file), /^listmonk-strict-tag-plan_pro-\d{8}T\d{6}Z\.csv$/);
  const singleCsv = fs.readFileSync(single.export_file, 'utf8');
  const proAttrs = JSON.stringify({ sources: ['shop'], flags: [], locale: 'en', email_status: 'valid', tags: ['paid', 'plan:pro'] });
  assert.equal(singleCsv, `email,name,attributes\r\npro@example.com,Pro User,"${proAttrs.replaceAll('"', '""')}"\r\n`);

  const multi = await provider.pushContacts(ctx, { list: 'strict', tags: ['plan:pro', 'paid', 'plan:free'] });
  assert.equal(multi.to_add, 2);
  assert.ok(multi.export_file);
  assert.match(path.basename(multi.export_file), /^listmonk-strict-tag-plan_pro-and-2-more-\d{8}T\d{6}Z\.csv$/);
  const multiCsv = fs.readFileSync(multi.export_file, 'utf8');
  assert.equal(multiCsv.includes('pro@example.com'), true);
  assert.equal(multiCsv.includes('free@example.com'), true);
  assert.equal(multiCsv.includes('plain@example.com'), false);
});
