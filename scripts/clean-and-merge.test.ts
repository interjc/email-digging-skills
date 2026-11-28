import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanAndMerge, renderSummary, RERUN_ADVICE, SOURCE_NEEDS_DRY_RUN } from './clean-and-merge.ts';
import { writeXlsx } from './lib/read/testutil.ts';
import { openDb, migrate } from './lib/db.ts';
import { layoutDirs, workspaceLayout } from './lib/paths.ts';
import type { WorkspaceLayout } from './lib/paths.ts';

const repo = path.resolve(import.meta.dirname, '..');
const fixtures = path.join(repo, 'fixtures');
const expected = JSON.parse(fs.readFileSync(path.join(fixtures, 'expected.json'), 'utf8')) as { contacts_total: number; cross_source_dups: number };

/** Initialized workspace outside the repository with the fixtures copied in, plus an empty repo root (no config.yaml). */
function setup(): { ws: string; layout: WorkspaceLayout; root: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 't7-cm-'));
  const ws = path.join(base, 'ws');
  const root = path.join(base, 'repo');
  fs.mkdirSync(root);
  const layout = workspaceLayout(ws);
  for (const d of layoutDirs(layout)) fs.mkdirSync(d, { recursive: true });
  fs.cpSync(path.join(fixtures, 'sources'), layout.resources, { recursive: true });
  fs.cpSync(path.join(fixtures, 'overrides'), layout.overrides, { recursive: true });
  const db = openDb(layout.dbPath);
  migrate(db, path.join(repo, 'schema', 'migrations'));
  db.close();
  return { ws, layout, root };
}

function unmaskedAddresses(text: string): string[] {
  const re = /[^\s@＠﹫<>"'`()[\]{}:,;|]+[@＠﹫][^\s@＠﹫<>"'`()[\]{}:,;|]+/gu;
  return (text.match(re) ?? []).filter((m) => !m.includes('*'));
}

function query(layout: WorkspaceLayout, sql: string): Array<Record<string, unknown>> {
  const db = openDb(layout.dbPath, { readonly: true });
  try {
    return (db.prepare(sql).all() as Array<Record<string, unknown>>).map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

test('clean-and-merge: full run twice → backups, runs rows, reports, identical contacts', async () => {
  const { ws, layout, root } = setup();
  fs.mkdirSync(path.join(layout.resources, 'new-source'));
  const r1 = await cleanAndMerge({ workspace: ws, repoRoot: root, now: new Date('2026-11-26T10:00:00Z') });
  assert.equal(r1.status, 'ok');
  assert.equal(r1.run_id, '20261126T100000Z');
  assert.equal(r1.report.merge?.contacts_total, expected.contacts_total);
  assert.equal(r1.report.merge?.cross_source_dups, expected.cross_source_dups);
  assert.deepEqual(r1.report.sources_without_meta, ['new-source']);
  assert.ok(r1.backup_path && fs.existsSync(r1.backup_path));
  assert.ok(fs.existsSync(path.join(layout.reports, 'latest.md')));
  const contacts1 = query(layout, 'SELECT * FROM contacts ORDER BY id');

  // same second: run ids and report names do not collide
  const r2 = await cleanAndMerge({ workspace: ws, repoRoot: root, now: new Date('2026-11-26T10:00:00Z') });
  assert.equal(r2.status, 'ok');
  assert.equal(r2.run_id, '20261126T100000Z-1');
  assert.equal(r2.report.merge?.contacts_new, 0);
  assert.deepEqual(query(layout, 'SELECT * FROM contacts ORDER BY id'), contacts1);
  const runs = query(layout, 'SELECT id, status, report_path FROM runs ORDER BY id');
  assert.deepEqual(runs.map((r) => [r.id, r.status]), [['20261126T100000Z', 'ok'], ['20261126T100000Z-1', 'ok']]);
  assert.equal(runs[1]?.report_path, r2.paths.md);
  assert.equal(fs.readdirSync(layout.backups).length, 2);
  assert.ok(!fs.existsSync(path.join(ws, '.lock')), 'lock released');

  const summary = renderSummary(r2);
  assert.match(summary, /clean-and-merge 20261126T100000Z-1: ok/);
  assert.match(summary, new RegExp(`Contacts: ${expected.contacts_total} \\(new 0`));
  assert.deepEqual(unmaskedAddresses(summary), []);
});

test('clean-and-merge --dry-run: report only, no backup, database untouched', async () => {
  const { ws, layout, root } = setup();
  const r = await cleanAndMerge({ workspace: ws, repoRoot: root, dryRun: true, now: new Date('2026-11-26T11:00:00Z') });
  assert.equal(r.status, 'dry-run');
  assert.equal(r.report.merge, null);
  assert.equal(r.backup_path, null);
  assert.equal(r.run_id, '20261126T110000Z-dry-run');
  assert.ok(fs.existsSync(r.paths.md));
  assert.equal(r.report.priority_order[0], 'shop-alpha');
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM contacts')[0]?.n, 0);
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM runs')[0]?.n, 0);
  assert.deepEqual(fs.readdirSync(layout.backups), []);
});

test('clean-and-merge --source: only with --dry-run (D30); unknown or meta-less sources are errors', async () => {
  const { ws, layout, root } = setup();
  fs.mkdirSync(path.join(layout.resources, 'new-source'));
  await assert.rejects(cleanAndMerge({ workspace: ws, repoRoot: root, sources: ['cn-delta'] }), new RegExp(SOURCE_NEEDS_DRY_RUN.slice(0, 40).replace(/[-]/g, '\\-')));
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM runs')[0]?.n, 0);
  assert.deepEqual(fs.readdirSync(layout.staging), [], 'nothing staged');

  const r = await cleanAndMerge({ workspace: ws, repoRoot: root, sources: ['cn-delta'], dryRun: true });
  assert.equal(r.status, 'dry-run');
  assert.deepEqual(r.report.stage.map((s) => s.source), ['cn-delta']);
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM contacts')[0]?.n, 0);
  await assert.rejects(cleanAndMerge({ workspace: ws, repoRoot: root, sources: ['nope'], dryRun: true }), /unknown source "nope"/);
  await assert.rejects(cleanAndMerge({ workspace: ws, repoRoot: root, sources: ['new-source'], dryRun: true }), /no meta\.md \(run add-source new-source\)/);
});

/** Make output/reports a symlink to a directory outside the workspace, so writing reports fails. */
function breakReports(layout: WorkspaceLayout): string {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 't7-cm-out-'));
  fs.rmSync(layout.reports, { recursive: true, force: true });
  fs.symlinkSync(outside, layout.reports);
  return outside;
}

/** A trigger that makes the merge fail inside its transaction, after earlier writes. */
function breakMerge(layout: WorkspaceLayout): void {
  const db = openDb(layout.dbPath);
  db.exec("CREATE TRIGGER t7_fail BEFORE INSERT ON contact_sources BEGIN SELECT RAISE(ABORT, 'forced failure'); END");
  db.close();
}

test('clean-and-merge: a report failure after commit → run ok, report_path null, clear exit-1 message', async () => {
  const { ws, layout, root } = setup();
  const outside = breakReports(layout);
  await assert.rejects(
    cleanAndMerge({ workspace: ws, repoRoot: root, now: new Date('2026-11-26T12:00:00Z') }),
    (err: Error) => err.message.startsWith('merge committed (run 20261126T120000Z); the report could not be written: ') &&
      err.message.includes('outside the workspace') && err.message.endsWith(`. ${RERUN_ADVICE}`),
  );
  assert.deepEqual(query(layout, 'SELECT id, status, report_path FROM runs'), [{ id: '20261126T120000Z', status: 'ok', report_path: null }]);
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM contacts')[0]?.n, expected.contacts_total);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.ok(!fs.existsSync(path.join(ws, '.lock')));
});

test('clean-and-merge: a merge failure rolls back, marks the run failed and writes the failure report', async () => {
  const { ws, layout, root } = setup();
  breakMerge(layout);
  const r = await cleanAndMerge({ workspace: ws, repoRoot: root, now: new Date('2026-11-26T12:00:00Z') });
  assert.equal(r.status, 'failed');
  assert.ok(r.report.errors.some((e) => e.includes('merge failed and was rolled back') && e.includes('forced failure')));
  assert.deepEqual(query(layout, 'SELECT status, report_path FROM runs'), [{ status: 'failed', report_path: r.paths.md }]);
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM contacts')[0]?.n, 0);
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM sources')[0]?.n, 0);
});

test('clean-and-merge: when the failure report cannot be written either, the run is still marked failed', async () => {
  const { ws, layout, root } = setup();
  breakMerge(layout);
  breakReports(layout);
  await assert.rejects(cleanAndMerge({ workspace: ws, repoRoot: root }), /merge failed and was rolled back \(run .*\): forced failure; the failure report could not be written either/);
  assert.deepEqual(query(layout, 'SELECT status, report_path FROM runs'), [{ status: 'failed', report_path: null }]);
});

test('clean-and-merge: runs in the same second get distinct millisecond timestamps', async () => {
  const { ws, layout, root } = setup();
  const now = new Date('2026-11-26T10:00:00Z');
  await cleanAndMerge({ workspace: ws, repoRoot: root, now });
  const r2 = await cleanAndMerge({ workspace: ws, repoRoot: root, now });
  assert.equal(r2.report.merged_at, '2026-11-26T10:00:00.001Z');
  assert.deepEqual(query(layout, 'SELECT started_at FROM runs ORDER BY id').map((x) => x.started_at), ['2026-11-26T10:00:00.000Z', '2026-11-26T10:00:00.001Z']);
});

test('clean-and-merge: an invalid meta.md stops the run before staging; the database is untouched', async () => {
  const { ws, layout, root } = setup();
  const metaPath = path.join(layout.resources, 'cn-delta', 'meta.md');
  fs.writeFileSync(metaPath, fs.readFileSync(metaPath, 'utf8').replace('kind: other', 'kind: weird'));
  await assert.rejects(cleanAndMerge({ workspace: ws, repoRoot: root }), /meta\.md is invalid[\s\S]*kind/);
  assert.deepEqual(fs.readdirSync(layout.staging), []);
  assert.deepEqual(fs.readdirSync(layout.backups), []);
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM runs')[0]?.n, 0);
  assert.ok(!fs.existsSync(path.join(ws, '.lock')), 'lock released after an error');
});

test('clean-and-merge: a source without an email column fails the run, report lists the error, no db write', async () => {
  const { ws, layout, root } = setup();
  const dir = path.join(layout.resources, 'bad-src');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'x_2025-01-01.csv'), 'foo,bar\nnothing here,1\n');
  fs.writeFileSync(path.join(dir, 'meta.md'), '---\nsource: bad-src\nkind: other\nfiles:\n  - name: x_2025-01-01.csv\n    encoding: utf-8\n---\n');
  const r = await cleanAndMerge({ workspace: ws, repoRoot: root });
  assert.equal(r.status, 'failed');
  assert.ok(r.report.errors.some((e) => e.startsWith('bad-src:') && e.includes('no email column')));
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM contacts')[0]?.n, 0);
  assert.equal(query(layout, 'SELECT COUNT(*) AS n FROM runs')[0]?.n, 0);
  assert.ok(fs.readFileSync(r.paths.md, 'utf8').includes('## Errors'));
});

test('clean-and-merge: a held workspace lock is a precondition error', async () => {
  const { ws, root } = setup();
  fs.writeFileSync(path.join(ws, '.lock'), JSON.stringify({ pid: process.pid, command: 'other', started_at: '2026-11-26T00:00:00Z' }));
  await assert.rejects(cleanAndMerge({ workspace: ws, repoRoot: root }), (err: Error) => err.name === 'PreconditionError' && /in use/.test(err.message));
});

test('clean-and-merge CLI: masked stdout, exit 0; --json; exit 2 for an uninitialized workspace', () => {
  const { ws } = setup();
  const r = spawnSync('node', ['scripts/clean-and-merge.ts', '--workspace', ws], { cwd: repo, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /: ok/);
  assert.match(r.stdout, /Report: .*\.md/);
  assert.deepEqual(unmaskedAddresses(r.stdout), []);
  assert.deepEqual(unmaskedAddresses(r.stderr), []);

  const j = spawnSync('node', ['scripts/clean-and-merge.ts', '--workspace', ws, '--json', '--dry-run'], { cwd: repo, encoding: 'utf8' });
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout) as { status: string; merge: unknown };
  assert.equal(out.status, 'dry-run');
  assert.equal(out.merge, null);
  assert.deepEqual(unmaskedAddresses(j.stdout), []);

  const src = spawnSync('node', ['scripts/clean-and-merge.ts', '--workspace', ws, '--source', 'cn-delta'], { cwd: repo, encoding: 'utf8' });
  assert.equal(src.status, 1);
  assert.ok(src.stderr.includes(SOURCE_NEEDS_DRY_RUN), src.stderr);

  const empty = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 't7-cm-empty-')), 'ws');
  const e = spawnSync('node', ['scripts/clean-and-merge.ts', '--workspace', empty], { cwd: repo, encoding: 'utf8' });
  assert.equal(e.status, 2);
});

test('clean-and-merge: reader warnings (xlsx with data in column AAA) reach the run warnings, the report and --json', async () => {
  const { ws, layout } = setup();
  const dir = path.join(layout.resources, 'wide-src');
  fs.mkdirSync(dir);
  // 703 columns: the last one is AAA, beyond the ZZ width scan (D29)
  const header = Array.from({ length: 703 }, (_, i): string | null => (i === 0 ? 'email' : `c${i}`));
  const data = Array.from({ length: 703 }, (_, i): string | null => (i === 0 ? 'wide@example.org' : i === 702 ? 'at-aaa' : null));
  await writeXlsx(path.join(dir, 'wide.xlsx'), [header, data]);
  fs.writeFileSync(path.join(dir, 'meta.md'), '---\nsource: wide-src\nkind: other\nfiles:\n  - name: wide.xlsx\n    encoding: auto\ncolumns:\n  email: email\n---\n');
  const expectedWarning = 'wide-src/wide.xlsx: columns beyond ZZ are not read';

  const j = spawnSync('node', ['scripts/clean-and-merge.ts', '--workspace', ws, '--json'], { cwd: repo, encoding: 'utf8' });
  assert.equal(j.status, 0, j.stderr);
  const out = JSON.parse(j.stdout) as { warnings: string[]; status: string };
  assert.equal(out.status, 'ok');
  assert.ok(out.warnings.includes(expectedWarning), out.warnings.join('\n'));
  const latest = JSON.parse(fs.readFileSync(path.join(layout.reports, 'latest.json'), 'utf8')) as { warnings: string[] };
  assert.ok(latest.warnings.includes(expectedWarning));
  assert.ok(fs.readFileSync(path.join(layout.reports, 'latest.md'), 'utf8').includes(`- ${expectedWarning}`));
});

test('clean-and-merge --json: values are sanitized before serializing, so a source dir named "@pending" still gives valid JSON', () => {
  const { ws, layout } = setup();
  fs.mkdirSync(path.join(layout.resources, '@pending'));
  for (const extra of [[], ['--dry-run']]) {
    const r = spawnSync('node', ['scripts/clean-and-merge.ts', '--workspace', ws, '--json', ...extra], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { sources_without_meta: string[] };
    assert.deepEqual(out.sources_without_meta, ['***']);
    assert.ok(!r.stdout.includes('@pending'));
    assert.deepEqual(unmaskedAddresses(r.stdout), []);
  }
});

test('D38 clean-and-merge: coverage summary line, warning on missing subdirectory address, silenced by coverage_ack, no leaks', async () => {
  const { ws, layout, root } = setup();
  const pages = path.join(layout.resources, 'form-eta', 'pages');
  const scaleAsset = `${'icon'}@${'2x'}.png`;
  fs.writeFileSync(path.join(pages, 'Private Person Name.md'), `Extra: only-in-page@example.org\nImage: ${scaleAsset}\n`);
  fs.writeFileSync(path.join(pages, 'attachment.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const r1 = await cleanAndMerge({ workspace: ws, repoRoot: root, sources: ['form-eta'], dryRun: true });
  const cov = r1.report.stage[0]?.coverage;
  assert.deepEqual(cov, {
    files_scanned: 4,
    files_unscanned: [{ ext: '.png', count: 1 }],
    addresses_found: 6,
    addresses_missing: 1,
    acknowledged: false,
  });
  assert.ok(r1.report.warnings.some((w) => /form-eta: coverage: 1 address appears only in files that are not read/.test(w)));
  const summary = renderSummary(r1);
  assert.match(summary, /Coverage \(unread files\): 4 scanned, 1 unscanned, 6 addresses found, 1 missing/);
  assert.doesNotMatch(summary, /Private Person Name|attachment\.png|only-in-page@example\.org/);
  assert.deepEqual(unmaskedAddresses(summary), []);
  const md = fs.readFileSync(r1.paths.md, 'utf8');
  assert.ok(md.includes('## Coverage (unlisted files and subdirectories)'));
  assert.doesNotMatch(md, /Private Person Name|attachment\.png|only-in-page@example\.org/);

  // Adding coverage_ack silences the warning.
  const metaPath = path.join(layout.resources, 'form-eta', 'meta.md');
  fs.writeFileSync(metaPath, fs.readFileSync(metaPath, 'utf8').replace('\n---\n', '\ncoverage_ack:\n  missing: 1\n  note: "speaker address in note"\n---\n'));
  const r2 = await cleanAndMerge({ workspace: ws, repoRoot: root, sources: ['form-eta'], dryRun: true });
  assert.equal(r2.report.stage[0]?.coverage?.acknowledged, true);
  assert.ok(!r2.report.warnings.some((w) => /only in files that are not read/.test(w)));
  assert.match(renderSummary(r2), /Coverage \(unread files\): 4 scanned, 1 unscanned, 6 addresses found, 1 missing \(1 acknowledged\)/);
});

test('R10 #12: a symlinked output/staging is refused before anything is written; the source directory survives', async () => {
  const { ws, layout, root } = setup();
  const before = fs.readdirSync(layout.resources).sort();
  const target = path.join(layout.resources, before[0] as string);
  const files = fs.readdirSync(target).sort();
  fs.rmSync(layout.staging, { recursive: true, force: true });
  fs.symlinkSync(layout.resources, layout.staging);
  await assert.rejects(cleanAndMerge({ workspace: ws, repoRoot: root, dryRun: true }), /staging directory .* symlink/);
  assert.deepEqual(fs.readdirSync(layout.resources).sort(), before);
  assert.deepEqual(fs.readdirSync(target).sort(), files);
});
