import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { migrate, openDb } from './lib/db.ts';
import { selectRows } from './lib/export-list/selection.ts';
import { parseExportListArgs } from './lib/export-list/spec.ts';
import { layoutDirs, workspaceLayout } from './lib/paths.ts';
import { containsAddress } from './lib/sanitize.ts';

const cli = path.join(import.meta.dirname, 'export-list.ts');
const migrations = path.resolve(import.meta.dirname, '../schema/migrations');
const unmaskedAddress = /[@＠][a-z0-9-]+\./i;

function setup(t: TestContext, directory = 'ws') {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'export-list-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const layout = workspaceLayout(path.join(temp, directory));
  for (const dir of layoutDirs(layout)) fs.mkdirSync(dir, { recursive: true });
  const db = openDb(layout.dbPath);
  try {
    migrate(db, migrations);
    db.exec(`
      INSERT INTO sources (name, kind, priority, updated_at, counts_as_opt_in) VALUES
        ('shop', 'product', 1, '2026', 1), ('event', 'event', 2, '2026', 0), ('other', 'other', 3, '2026', 0);
      INSERT INTO contacts (id,email,email_domain,name,locale,email_status,first_seen_at,orphaned_at,created_at,updated_at) VALUES
        (1,'alpha@example.com','example.com','Fictional "quoted", 名','ja','valid','2025-03-01',NULL,'2026','2026'),
        (2,'beta@example.org','example.org','Role Contact','en','role','2024-01-01',NULL,'2026','2026'),
        (3,'gamma@example.com','example.com',NULL,'EN','valid','2026-01-01',NULL,'2026','2026'),
        (4,'delta@example.jp','example.jp','  ',NULL,'valid','2025-12-01',NULL,'2026','2026'),
        (5,'typo@example.con','example.con',NULL,NULL,'typo_suspect',NULL,NULL,'2026','2026'),
        (6,'denied@example.com','example.com',NULL,NULL,'valid',NULL,NULL,'2026','2026'),
        (7,'suppressed@example.com','example.com',NULL,NULL,'valid',NULL,NULL,'2026','2026'),
        (8,'orphaned@example.com','example.com',NULL,NULL,'valid',NULL,'2026','2026','2026'),
        (9,'no-membership@example.com','example.com',NULL,NULL,'valid',NULL,NULL,'2026','2026');
      INSERT INTO contact_sources (contact_id, source, raw_email, first_seen_at, last_seen_at)
        SELECT id, 'shop', email, '2025-03-01', '2026-02-01' FROM contacts WHERE id IN (1,5,6,7,8)
        UNION ALL SELECT id, 'event', email, '2026-05-01', NULL FROM contacts WHERE id = 1
        UNION ALL SELECT id, 'other', email, '2024-01-01', '2026-01-01' FROM contacts WHERE id = 2
        UNION ALL SELECT id, 'shop', email, '2026-01-01', NULL FROM contacts WHERE id = 3
        UNION ALL SELECT id, 'event', email, NULL, NULL FROM contacts WHERE id IN (4,6);
      INSERT INTO consents (contact_id, source, status) VALUES
        (1,'shop','granted'), (2,'other','granted'), (3,'shop','unknown'), (4,'event','unknown'), (5,'shop','granted'),
        (6,'shop','granted'), (6,'event','denied'), (7,'shop','granted'), (9,'shop','granted');
      INSERT INTO suppressions (email, reason, source, created_at) VALUES ('suppressed@example.com','manual','override','2026');
      INSERT INTO contact_tags (contact_id,tag,origin,rule) VALUES
        (1,'paid','shop','fixture'), (1,'paid','event','fixture'), (1,'member','shop','fixture'),
        (2,'paid','other','fixture'), (2,'test','other','fixture'), (3,'member','shop','fixture');
      INSERT INTO runs (id, command, started_at, status) VALUES
        ('old-merge','clean-and-merge','2026-01-01T00:00:00.000Z','ok'),
        ('fixture-merge','clean-and-merge','2026-02-01T00:00:00.000Z','ok'),
        ('failed-merge','clean-and-merge','2026-03-01T00:00:00.000Z','failed');
    `);
  } finally {
    db.close();
  }
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, '--workspace', layout.workspace, ...args], {
    encoding: 'utf8',
  });
  return { temp, layout, run };
}

test('list eligibility and each filter select the expected synthetic contacts', async (t) => {
  const { layout } = setup(t);
  const db = openDb(layout.dbPath, { readonly: true });
  t.after(() => db.close());
  const selected = (...args: string[]) => [...selectRows(db, parseExportListArgs(args).spec)]
    .map((row) => row.email.split('@')[0]);
  const loose = ['--list', 'not_blocked'];
  for (const [name, args, expected] of [
    ['strict by default', [], ['alpha', 'beta', 'gamma']],
    ['not_blocked excludes typo suspects by default', loose, ['alpha', 'beta', 'delta', 'gamma']],
    ['explicit typo opt-in still excludes blocked and orphaned contacts', [...loose, '--include-typo-suspects'],
      ['alpha', 'beta', 'delta', 'gamma', 'typo']],
    ['tag matches any supplied tag', ['--tag', 'member', '--tag', 'test'], ['alpha', 'beta', 'gamma']],
    ['all-tags requires every tag', ['--all-tags', 'paid', '--all-tags', 'member'], ['alpha']],
    ['exclude-tag rejects any excluded tag', ['--exclude-tag', 'test', '--exclude-tag', 'missing'], ['alpha', 'gamma']],
    ['source matches any membership', ['--source', 'event', '--source', 'other'], ['alpha', 'beta']],
    ['exclude-source rejects any excluded membership', ['--exclude-source', 'event', '--exclude-source', 'missing'], ['beta', 'gamma']],
    ['kind matches any selected source kind', [...loose, '--kind', 'event', '--kind', 'other'], ['alpha', 'beta', 'delta']],
    ['domain compares exact values without case', ['--domain', 'EXAMPLE.ORG', '--domain', 'example.jp'], ['beta']],
    ['exclude-domain rejects matching domains', ['--exclude-domain', 'example.com'], ['beta']],
    ['no-role excludes role addresses', ['--no-role'], ['alpha', 'gamma']],
    ['consent granted requires a resolved grant', [...loose, '--consent', 'granted'], ['alpha', 'beta']],
    ['consent unknown includes opt-in basis alone', [...loose, '--consent', 'unknown'], ['delta', 'gamma']],
    ['active-since includes the latest source first-seen fallback on the boundary', ['--active-since', '2026-05-01'], ['alpha']],
    ['active-before excludes the boundary and uses the contact-level fallback', [...loose, '--active-before', '2026-01-01'], ['delta']],
    ['first-seen-since includes the boundary', ['--first-seen-since', '2026-01-01'], ['gamma']],
    ['first-seen-before excludes the boundary', [...loose, '--first-seen-before', '2026-01-01'], ['alpha', 'beta', 'delta']],
    ['locale compares without case and supports multiple values', ['--locale', 'EN', '--locale', 'fr'], ['beta', 'gamma']],
    ['has-name requires a non-blank name', [...loose, '--has-name'], ['alpha', 'beta']],
    ['limit caps the sorted selection', ['--limit', '1'], ['alpha']],
    ['different filter kinds combine with AND', ['--tag', 'paid', '--exclude-tag', 'test', '--kind', 'event', '--no-role'], ['alpha']],
  ] as const) {
    await t.test(name, () => assert.deepEqual(selected(...args), expected));
  }

  await t.test('sample is deterministic, seed-dependent, and respects the limit', () => {
    const sample = ['--sample', '3', '--seed', 'same'];
    const first = selected(...loose, ...sample);
    assert.equal(first.length, 3);
    assert.equal(new Set(first).size, 3);
    assert.deepEqual(selected(...loose, ...sample), first);
    const orders = new Set(['a', 'b', 'c', 'd', 'e'].map((seed) => selected(...loose, '--sample', '3', '--seed', seed).join()));
    assert.ok(orders.size > 1);
    assert.deepEqual(selected(...loose, ...sample, '--limit', '1'), first.slice(0, 1));
  });
});

test('YAML spec and CLI overrides drive counts-only dry runs', (t) => {
  const { temp, layout, run } = setup(t);
  const spec = path.join(temp, 'filter.yaml');
  fs.writeFileSync(spec, `all-tags: [paid]
tag: [test]
source: [shop, other]
active_since: 2026-01-01
sample: 10
seed: 42
format: jsonl
fields: [email, tags]
name: fixture
`);
  const before = fs.readFileSync(layout.dbPath);
  const dryRun = run('--spec', spec, '--tag', 'member', '--dry-run', '--json');
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.deepEqual(JSON.parse(dryRun.stdout), {
    total: 1, by_source: { event: 1, shop: 1 }, by_tag: { member: 1, paid: 1 }, by_status: { valid: 1 },
  });
  assert.deepEqual(fs.readdirSync(layout.exports), []);
  assert.ok(!fs.existsSync(path.join(layout.workspace, '.lock')));
  assert.deepEqual(fs.readFileSync(layout.dbPath), before);
  const override = run('--spec', spec, '--format', 'json', '--name', 'reviewed', '--fields', 'name', '--json');
  assert.equal(override.status, 0, override.stderr);
  const { export_file, meta_file } = JSON.parse(override.stdout);
  const meta = JSON.parse(fs.readFileSync(meta_file, 'utf8'));
  assert.equal(meta.spec.seed, '42');
  assert.equal(meta.spec.name, 'reviewed');
  assert.deepEqual(meta.spec.fields, ['name']);
  assert.deepEqual(JSON.parse(fs.readFileSync(export_file, 'utf8')), [{ name: 'Role Contact' }]);

  for (const [yaml, error] of [
    ['misspelled-filter: true', /Unknown filter spec key/],
    ['active-since: 2026-01-01\nactive_since: 2026-01-02', /Duplicate filter spec key/],
    ['-- nope', /must be a YAML mapping/],
  ] as const) {
    fs.writeFileSync(spec, yaml);
    const failure = run('--spec', spec, '--dry-run');
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, error);
  }
});

test('CSV, JSON and JSONL preserve selected fields and write private files with matching metadata', (t) => {
  const { layout, run } = setup(t);
  const dbBefore = fs.readFileSync(layout.dbPath);
  for (const format of ['csv', 'json', 'jsonl']) {
    const result = run('--format', format, '--name', 'private-demo', '--json', '--tag', 'member');
    assert.equal(result.status, 0, result.stderr);
    const { export_file, meta_file, ...counts } = JSON.parse(result.stdout);
    const bytes = fs.readFileSync(export_file);
    const metaText = fs.readFileSync(meta_file, 'utf8');
    const meta = JSON.parse(metaText);
    assert.equal(counts.total, 2);
    assert.deepEqual(counts.by_source, { event: 1, shop: 2 });
    assert.deepEqual(counts.by_tag, { member: 2, paid: 1 });
    assert.deepEqual(counts.by_status, { valid: 2 });
    assert.deepEqual(meta.counts, counts);
    assert.equal(meta.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(meta.merge_run_id, 'fixture-merge');
    assert.equal(meta.stale, false);
    assert.ok(Number.isFinite(Date.parse(meta.exported_at)));
    assert.equal(meta.spec.format, format);
    assert.deepEqual(meta.spec.fields, ['email', 'name']);
    assert.equal(meta_file, `${export_file}.meta.json`);
    assert.equal(path.dirname(export_file), layout.exports);
    assert.match(path.basename(export_file), /^list-private-demo-\d{8}T\d{6}Z(-\d+)?\.(csv|json|jsonl)$/);
    assert.equal(fs.statSync(export_file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(meta_file).mode & 0o777, 0o600);
    assert.doesNotMatch(result.stdout + result.stderr + metaText, /Fictional|Role Contact/);
    assert.ok(!containsAddress(result.stdout + result.stderr + metaText));
    const content = bytes.toString();
    if (format === 'csv') {
      assert.equal(content, 'email,name\r\nalpha@example.com,"Fictional ""quoted"", 名"\r\ngamma@example.com,\r\n');
    } else {
      const records = format === 'json' ? JSON.parse(content) : content.trimEnd().split('\n').map((line) => JSON.parse(line));
      assert.deepEqual(records, [
        { email: 'alpha@example.com', name: 'Fictional "quoted", 名' }, { email: 'gamma@example.com', name: null },
      ]);
    }
  }
  const fields = run('--json', '--format', 'json', '--limit', '1', '--fields',
    'locale,email_status,sources,tags,first_seen_at,last_seen_at,consent');
  assert.equal(fields.status, 0, fields.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(JSON.parse(fields.stdout).export_file, 'utf8')), [{
    locale: 'ja', email_status: 'valid', sources: ['event', 'shop'], tags: ['member', 'paid'],
    first_seen_at: '2025-03-01', last_seen_at: '2026-05-01', consent: 'granted',
  }]);
  assert.deepEqual(fs.readFileSync(layout.dbPath), dbBefore);
});

test('CSV emits optional UTF-8 BOM and escapes every formula-leading character', (t) => {
  const { layout, run } = setup(t);
  const db = openDb(layout.dbPath);
  try {
    const update = db.prepare('UPDATE contacts SET name = ? WHERE id = 1');
    for (const formula of ['=1+2', '+12', '-12', '@SUM(1)', '\t=2', '\r=3']) {
      update.run(formula);
      const result = run('--format', 'csv', '--fields', 'name', '--limit', '1', '--bom', '--json');
      assert.equal(result.status, 0, result.stderr);
      const bytes = fs.readFileSync(JSON.parse(result.stdout).export_file);
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      const cell = formula.startsWith('\r') ? `"'${formula}"` : `'${formula}`;
      assert.equal(bytes.toString(), `\ufeffname\r\n${cell}\r\n`);
    }
    assert.equal(fs.readdirSync(layout.exports).length, 12, 'rapid exports do not overwrite prior files or sidecars');
  } finally {
    db.close();
  }
});

test('text, JSON, sidecars and errors mask address-shaped input and omit contact names', (t) => {
  const { temp, layout, run } = setup(t, 'path@example.com');
  const db = openDb(layout.dbPath);
  db.prepare('INSERT INTO contact_tags (contact_id, tag, origin, rule) VALUES (1, ?, ?, ?)')
    .run('tag＠example.org', 'shop', 'fixture');
  db.close();
  const spec = path.join(temp, 'address-input.yaml');
  fs.writeFileSync(spec, 'tag: [private@example.com\n');
  for (const [args, status] of [
    [['--dry-run'], 0],
    [['--json'], 0],
    [['--spec', spec], 1],
    [['--tag', 'private@example.net'], 1],
    [['--unknown@example.jp'], 1],
    [['--include-typo-suspects'], 1],
    [['--sample', '2'], 1],
    [['--active-before', '2026-02-30'], 1],
    [['--workspace', path.join(temp, 'missing@example.net')], 2],
  ] as const) {
    const result = run(...args);
    assert.equal(result.status, status, result.stderr);
    const diagnostics = result.stdout + result.stderr;
    assert.doesNotMatch(diagnostics, unmaskedAddress);
    assert.ok(!containsAddress(diagnostics));
    assert.doesNotMatch(diagnostics, /Fictional|Role Contact/);
  }
  const files = fs.readdirSync(layout.exports).filter((file) => file.endsWith('.meta.json'));
  assert.equal(files.length, 1);
  const sidecar = fs.readFileSync(path.join(layout.exports, files[0]!), 'utf8');
  assert.doesNotMatch(sidecar, unmaskedAddress);
  assert.ok(!containsAddress(sidecar));
});

test('stale overrides warn, block pending exclusions and denials, and mark metadata', (t) => {
  const { layout, run } = setup(t);
  fs.writeFileSync(path.join(layout.overrides, 'exclude.yaml'), '- pattern: "beta@*"\n');
  fs.writeFileSync(path.join(layout.overrides, 'consents.yaml'), '- { email: gamma@example.com, source: shop, status: denied }\n');
  fs.writeFileSync(path.join(layout.overrides, 'suppressions.yaml'), '- { email: corrected@example.con, reason: manual }\n');
  fs.writeFileSync(path.join(layout.overrides, 'typo-decisions.yaml'),
    '- { email: corrected@example.con, action: accept, suggested: alpha@example.com }\n');
  for (const args of [['--dry-run'], ['--format', 'json']]) {
    const result = run('--json', ...args);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /Overrides changed after the last successful merge/);
    assert.ok(!containsAddress(result.stderr));
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.total, 0);
    if (summary.meta_file) {
      const meta = JSON.parse(fs.readFileSync(summary.meta_file, 'utf8'));
      assert.equal(meta.stale, true);
      assert.equal(meta.merge_run_id, 'fixture-merge');
      assert.deepEqual(JSON.parse(fs.readFileSync(summary.export_file, 'utf8')), []);
    } else {
      assert.deepEqual(fs.readdirSync(layout.exports), []);
    }
  }
});

test('workspace lock and redirected export directory prevent publication', (t) => {
  const { layout, run } = setup(t);
  const lock = path.join(layout.workspace, '.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, command: 'clean-and-merge', started_at: '2026' }));
  assert.equal(run('--dry-run').status, 0);
  const busy = run();
  assert.equal(busy.status, 2);
  assert.match(busy.stderr, /workspace is in use/);
  assert.deepEqual(fs.readdirSync(layout.exports), []);
  fs.unlinkSync(lock);

  fs.rmdirSync(layout.exports);
  fs.symlinkSync(layout.masked, layout.exports, 'dir');
  const redirected = run();
  assert.equal(redirected.status, 1);
  assert.match(redirected.stderr, /redirected output directory/);
  assert.deepEqual(fs.readdirSync(layout.masked), []);
  assert.equal(fs.existsSync(lock), false);
});
