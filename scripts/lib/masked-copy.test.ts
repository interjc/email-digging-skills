import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { migrate, openDb } from './db.ts';
import { hmacLocalPart } from './mask.ts';
import { buildShape, writeMaskedCopy } from './masked-copy.ts';
import { layoutDirs, workspaceLayout } from './paths.ts';

const migrations = path.resolve(import.meta.dirname, '../../schema/migrations');

test('R5-5: a failed second rename preserves the previous pair or leaves no artifacts', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'mask-copy-publication-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const layout = workspaceLayout(ws);
  for (const dir of layoutDirs(layout)) fs.mkdirSync(dir, { recursive: true });
  const source = openDb(layout.dbPath);
  migrate(source, migrations);
  source.close();
  const opts = { key: 'fixture-mask-key', keepDomain: true, shape: true };
  const dbPath = path.join(layout.masked, 'mail-list-masked.sqlite');
  const shapePath = path.join(layout.masked, 'shape.json');
  const shapeTarget = path.join(fs.realpathSync(layout.masked), 'shape.json');
  const rename = fs.renameSync;
  let injected = 0;
  const failPublication = () => {
    const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (to === shapeTarget) {
        injected++;
        throw new Error('injected shape rename failure');
      }
      rename(from, to);
    });
    try {
      assert.throws(() => writeMaskedCopy(layout, migrations, opts), /injected shape rename failure/);
    } finally {
      mock.mock.restore();
    }
  };

  failPublication();
  assert.deepEqual(fs.readdirSync(layout.masked), []);
  fs.writeFileSync(dbPath, 'previous database');
  fs.writeFileSync(shapePath, 'previous shape');
  failPublication();
  assert.equal(injected, 2);
  assert.equal(fs.readFileSync(dbPath, 'utf8'), 'previous database');
  assert.equal(fs.readFileSync(shapePath, 'utf8'), 'previous shape');
  assert.deepEqual(fs.readdirSync(layout.masked).sort(), ['mail-list-masked.sqlite', 'shape.json']);

  writeMaskedCopy(layout, migrations, { ...opts, shape: false });
  assert.deepEqual(fs.readdirSync(layout.masked), ['mail-list-masked.sqlite']);
});

test('R5-6: shape uses current imports and attributes fields only to the representative row’s file', () => {
  const db = openDb(':memory:');
  try {
    migrate(db, migrations);
    db.exec(`
      INSERT INTO sources (name, kind, priority, updated_at)
        VALUES ('active', 'other', 1, '2026'), ('retained', 'other', 2, '2025');
      INSERT INTO runs (id, command, started_at, status) VALUES
        ('old', 'clean-and-merge', '2025', 'ok'), ('current', 'clean-and-merge', '2026', 'ok');
      INSERT INTO imports (run_id, source, file, sha256, encoding, rows_read, imported_at) VALUES
        ('old', 'active', 'removed.csv', 'hash', 'cp932', 51, '2025'),
        ('old', 'active', 'a.csv', 'hash', 'cp932', 99, '2025'),
        ('old', 'retained', 'retained.csv', 'hash', 'utf-8', 1, '2025'),
        ('current', 'active', 'a.csv', 'hash', 'utf-8', 3, '2026'),
        ('current', 'active', 'b.csv', 'hash', 'utf-8', 2, '2026'),
        ('current', 'active', 'empty.csv', 'hash', 'utf-8', 0, '2026');
      INSERT INTO contacts (id, email, email_domain, email_status, flags, created_at, updated_at) VALUES
        (1, 'shared@example.com', 'example.com', 'typo_suspect', '["typo_suspect"]', '2026', '2026'),
        (2, 'one@example.com', 'example.com', 'valid', '[]', '2026', '2026'),
        (3, 'two@example.com', 'example.com', 'valid', '[]', '2026', '2026');
      INSERT INTO contact_sources (contact_id, source, raw_email, raw_fields, files) VALUES
        (1, 'active', 'shared@example.com', '{"Shared":null,"_merged_rows":[{"file":"a.csv","row_number":2,"fields":{"Ignored":"x"}}]}', '["a.csv","b.csv"]'),
        (2, 'active', 'one@example.com', '{"A":null,"_merged_rows_omitted":5}', '["a.csv"]'),
        (3, 'active', 'two@example.com', '{"B":"x"}', '["b.csv"]');
      INSERT INTO rejected_rows (run_id, source, file, row_number, raw_value, reason) VALUES
        ('old', 'active', 'a.csv', 1, NULL, 'empty'), ('old', 'active', 'removed.csv', 1, NULL, 'empty'),
        ('current', 'active', 'a.csv', 3, NULL, 'invalid_syntax');
    `);
    const [active, retained] = buildShape(db).sources;
    assert.equal(active?.rows_read, 5);
    assert.deepEqual(active?.encodings, ['utf-8']);
    assert.deepEqual(active?.files.map((file) => [file.file, file.rows_read, file.represented_contacts, file.null_rates, file.reject_reasons]), [
      ['active/file-1.csv', 3, 2, { A: 1 }, { invalid_syntax: 1 }],
      ['active/file-2.csv', 2, 2, { B: 0.5, Shared: 1 }, {}],
      ['active/file-3.csv', 0, 0, {}, {}],
    ]);
    assert.deepEqual(active?.files.map((file) => [file.field_contacts, file.statuses, file.flags]), [
      [1, { valid: 1 }, {}], [2, { valid: 1 }, {}], [0, {}, {}],
    ]);
    assert.deepEqual(active?.columns, ['A', 'B', 'Shared']);
    assert.equal(retained?.rows_read, 1);
  } finally {
    db.close();
  }
});

test('masked copy is deterministic, preserves constraints, and never copies raw addresses or names', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'mask-copy-test-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const layout = workspaceLayout(ws);
  for (const dir of layoutDirs(layout)) fs.mkdirSync(dir, { recursive: true });
  const source = openDb(layout.dbPath);
  migrate(source, migrations);
  source.exec(`
    INSERT INTO sources (name, label, kind, priority, updated_at) VALUES ('one', 'Alice Example', 'other', 1, '2026');
    INSERT INTO contacts (id, email, email_domain, name, locale, email_status, flags, suggested_email, created_at, updated_at)
      VALUES (1, 'alice@example.con', 'example.con', 'Alice Example', 'ja', 'typo_suspect', '["typo_suspect"]', 'alice@example.com', '2026', '2026'),
        (2, 'bob@example.org', 'example.org', 'Bob Example', NULL, 'valid', '[]', NULL, '2026', '2026');
    INSERT INTO contact_sources (contact_id, source, raw_email, raw_fields, files) VALUES
      (1, 'one', 'Alice Example <ALICE＠example.con>', '{"label":"Alice Example","primary":"mail to alice@example.con","nullable":null}', '["source.csv"]'),
      (2, 'one', 'Bob <bob@example.org>', '{"label":"Bob Example","nullable":"010-0000-1212"}', '["source.csv"]');
    INSERT INTO consents (contact_id, source, status, evidence) VALUES
      (1, 'one', 'granted', '{"value":"Ｙｅｓ","file":"source.csv","row_number":1}'),
      (2, 'one', 'unknown', '{"value":"Bob Example bob@example.org","column":"consent"}');
    INSERT INTO suppressions (id, email, reason, source, note, created_at)
      VALUES (1, 'alice@example.con', 'manual', 'override', 'Alice Example alice@example.com', '2026');
    INSERT INTO runs (id, command, started_at, status, report_path)
      VALUES ('demo', 'clean-and-merge', '2026', 'ok', 'Alice Example.md');
    INSERT INTO rejected_rows (run_id, source, file, row_number, raw_value, reason)
      VALUES ('demo', 'one', 'source.csv', 3, 'Bob Example', 'invalid_syntax');
    INSERT INTO imports (run_id, source, file, sha256, encoding, rows_read, imported_at)
      VALUES ('demo', 'one', 'source.csv', 'hash', 'cp932', 2, '2025'), ('demo', 'one', 'source.csv', 'hash', 'utf-8', 3, '2026');
    INSERT INTO sync_log (provider, direction, dry_run, started_at, counts, status)
      VALUES ('listmonk', 'push', 1, '2026', '{"to_add":2}', 'ok');
  `);
  source.close();
  const originals = fs.readFileSync(layout.dbPath);
  const key = 'fixture-mask-key';
  const kept = writeMaskedCopy(layout, migrations, { key, keepDomain: true, shape: true });
  const first = fs.readFileSync(kept.masked_db);
  const firstShape = fs.readFileSync(kept.shape_file!);
  const repeated = writeMaskedCopy(layout, migrations, { key, keepDomain: true, shape: true });
  assert.deepEqual(fs.readFileSync(repeated.masked_db), first);
  assert.deepEqual(fs.readFileSync(repeated.shape_file!), firstShape);
  const verify = (dbPath: string) => {
    const db = openDb(dbPath, { readonly: true });
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    for (const table of Object.keys(kept.rows)) {
      const rows = db.prepare(`SELECT * FROM ${table}`).all();
      assert.equal(rows.length, kept.rows[table]);
      for (const row of rows) for (const cell of Object.values(row)) {
        if (typeof cell === 'string') assert.doesNotMatch(cell, /(?:alice|bob)[＠@]|(?:Alice|Bob) Example/i);
      }
    }
    return db;
  };
  const copy = verify(kept.masked_db);
  const maskedAlice = hmacLocalPart('alice@example.con', key);
  assert.equal(copy.prepare('SELECT email FROM contacts WHERE id = 1').get()?.email, maskedAlice);
  assert.equal(copy.prepare('SELECT email FROM suppressions').get()?.email, maskedAlice);
  assert.equal(copy.prepare('SELECT raw_email FROM contact_sources WHERE contact_id = 1').get()?.raw_email, maskedAlice);
  assert.deepEqual(JSON.parse(String(copy.prepare('SELECT raw_fields FROM contact_sources WHERE contact_id = 1').get()?.raw_fields)),
    { label: '', primary: maskedAlice, nullable: null });
  assert.equal(copy.prepare('SELECT suggested_email FROM contacts WHERE id = 1').get()?.suggested_email, hmacLocalPart('alice@example.com', key));
  assert.equal(copy.prepare('SELECT name FROM contacts WHERE id = 1').get()?.name, null);
  assert.equal(copy.prepare('SELECT raw_value FROM rejected_rows').get()?.raw_value, '<redacted len=11>');
  assert.deepEqual(copy.prepare("SELECT json_extract(evidence, '$.value') AS value FROM consents ORDER BY contact_id").all().map((r) => r.value),
    ['Ｙｅｓ', '']);
  copy.close();

  const shape = JSON.parse(firstShape.toString('utf8'));
  const [one] = shape.sources;
  assert.equal(one.rows_read, 3);
  assert.deepEqual(one.encodings, ['utf-8']);
  assert.deepEqual(one.columns, ['label', 'nullable', 'primary']);
  assert.deepEqual(one.null_rates, { label: 0, nullable: 0.5, primary: 0.5 });
  assert.equal(one.files[0].encoding, 'utf-8');
  assert.equal(one.files[0].rows_read, 3);
  assert.deepEqual(one.files[0].null_rates, one.null_rates);
  assert.deepEqual(one.files[0].reject_reasons, { invalid_syntax: 1 });
  assert.deepEqual(one.files[0].statuses, { typo_suspect: 1, valid: 1 });
  assert.deepEqual(one.files[0].flags, { typo_suspect: 1 });
  assert.doesNotMatch(firstShape.toString('utf8'), /example\.(com|con|org)|Alice|Bob|010-0000-1212/);

  const hashed = writeMaskedCopy(layout, migrations, { key, keepDomain: false, shape: false });
  const copyHashed = verify(hashed.masked_db);
  const hashedAlice = hmacLocalPart('alice@example.con', key, { keepDomain: false });
  assert.equal(copyHashed.prepare('SELECT email FROM contacts WHERE id = 1').get()?.email, hashedAlice);
  assert.equal(copyHashed.prepare('SELECT email_domain FROM contacts WHERE id = 1').get()?.email_domain, hashedAlice.split('@')[1]);
  assert.doesNotMatch(fs.readFileSync(hashed.masked_db).toString('utf8'), /example\.(com|con|org)/);
  copyHashed.close();
  assert.deepEqual(fs.readFileSync(layout.dbPath), originals, 'main database is untouched');
});

test('R10-10: masked artifacts consistently alias distinct source file paths', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'mask-file-aliases-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const layout = workspaceLayout(ws);
  for (const dir of layoutDirs(layout)) fs.mkdirSync(dir, { recursive: true });
  const source = openDb(layout.dbPath);
  try {
    migrate(source, migrations);
    source.exec(`
      INSERT INTO sources (name, kind, priority, updated_at) VALUES
        ('first', 'other', 1, '2026'), ('second', 'other', 2, '2026');
      INSERT INTO runs (id, command, started_at, status) VALUES
        ('old', 'clean-and-merge', '2025', 'ok'), ('new', 'clean-and-merge', '2026', 'ok');
      INSERT INTO imports (run_id, source, file, sha256, encoding, rows_read, imported_at) VALUES
        ('old', 'first', 'history/archive.XLSX', 'hash', 'n/a', 0, '2025'),
        ('new', 'first', 'z-private.csv', 'hash', 'utf-8', 1, '2026'),
        ('new', 'second', 'z-private.csv', 'hash', 'utf-8', 1, '2026');
      INSERT INTO contacts (id, email, email_domain, email_status, created_at, updated_at) VALUES
        (1, 'one@example.com', 'example.com', 'valid', '2026', '2026');
      INSERT INTO contact_sources (contact_id, source, raw_email, files) VALUES
        (1, 'first', 'one@example.com', '["z-private.csv","m-(owner@example.org).json"]');
      INSERT INTO consents (contact_id, source, status, evidence) VALUES
        (1, 'first', 'granted', '{"file":"o-evidence.sqlite","value":"yes"}'),
        (1, 'second', 'denied', '{"file":"z-private.csv","value":"no"}');
      INSERT INTO rejected_rows (run_id, source, file, row_number, reason) VALUES
        ('new', 'first', 'r-rejected.tsv', 1, 'empty'),
        ('new', 'first', 'z-private.csv', 2, 'empty');
    `);
  } finally {
    source.close();
  }
  const result = writeMaskedCopy(layout, migrations, { key: 'fixture-mask-key', keepDomain: false, shape: true });
  const copy = openDb(result.masked_db, { readonly: true });
  try {
    const files = (sql: string) => copy.prepare(sql).all().map((row) => row.file);
    assert.deepEqual(files('SELECT file FROM imports ORDER BY id'),
      ['first/file-1.XLSX', 'first/file-5.csv', 'second/file-1.csv']);
    assert.deepEqual(files('SELECT file FROM rejected_rows ORDER BY id'), ['first/file-4.tsv', 'first/file-5.csv']);
    assert.deepEqual(files("SELECT json_extract(evidence, '$.file') AS file FROM consents ORDER BY source"),
      ['first/file-3.sqlite', 'second/file-1.csv']);
    assert.deepEqual(JSON.parse(String(copy.prepare('SELECT files FROM contact_sources').get()?.files)),
      ['first/file-5.csv', 'first/file-2.json']);
  } finally {
    copy.close();
  }
  const shape = JSON.parse(fs.readFileSync(result.shape_file!, 'utf8'));
  assert.deepEqual(shape.sources.map((source: { source: string; files: [{ file: string }] }) => [source.source, source.files[0].file]),
    [['first', 'first/file-5.csv'], ['second', 'second/file-1.csv']]);
});

test('campaign copy pseudonymizes recipients and strips notes and journals while keeping reconciliation dates', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'mask-campaign-test-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  const layout = workspaceLayout(ws);
  for (const dir of layoutDirs(layout)) fs.mkdirSync(dir, { recursive: true });
  const source = openDb(layout.dbPath);
  migrate(source, migrations);
  source.exec(`
    INSERT INTO campaigns VALUES ('launch', 'brevo', 'strict', 'halted', 'private reason', '2026', '2026');
    INSERT INTO campaign_plans VALUES ('planid', 'launch', 'contenthash', 'audiencehash', 1, '[1]', 'plan.json', '2026');
    INSERT INTO campaign_tests (campaign_id, content_hash, state, provider_state, recipients, note, reconciled_at, created_at, updated_at)
      VALUES ('launch', 'contenthash', 'submitted', '{"secret":"test journal"}', 1, 'private test', '2026-12-01', '2026', '2026');
    INSERT INTO campaign_batches (campaign_id, batch_no, plan_id, content_hash, planned_count, state, provider_state, note, reconciled_at, created_at, updated_at)
      VALUES ('launch', 1, 'planid', 'contenthash', 1, 'submitted', '{"secret":"batch journal"}', 'private batch', '2026-12-02', '2026', '2026');
    INSERT INTO campaign_recipients VALUES ('launch', 'alice@example.org', NULL, 1, 'submitted', 'private outcome', '2026');
  `);
  source.close();
  const key = 'fixture-mask-key';
  const { masked_db } = writeMaskedCopy(layout, migrations, { key, keepDomain: true, shape: false });
  const copy = openDb(masked_db, { readonly: true });
  try {
    assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(copy.prepare('SELECT halt_reason FROM campaigns').get()?.halt_reason, '');
    assert.equal(copy.prepare('SELECT content_hash FROM campaign_plans').get()?.content_hash, 'contenthash');
    for (const [table, date] of [['campaign_tests', '2026-12-01'], ['campaign_batches', '2026-12-02']]) {
      const row = copy.prepare(`SELECT provider_state, note, reconciled_at FROM ${table}`).get();
      assert.equal(row?.provider_state, '{}');
      assert.equal(row?.note, '');
      assert.equal(row?.reconciled_at, date);
    }
    const recipient = copy.prepare('SELECT email, note FROM campaign_recipients').get();
    assert.equal(recipient?.email, hmacLocalPart('alice@example.org', key));
    assert.equal(recipient?.note, '');
  } finally {
    copy.close();
  }
});
