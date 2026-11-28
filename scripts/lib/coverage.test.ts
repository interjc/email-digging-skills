import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  addKnownRawValue,
  checkSourceCoverage,
  coverageMissingWarning,
  extractEmailsFromText,
  formatCoverageSummary,
} from './coverage.ts';
import { SJIS, tmpDir, writeFile, writeSqlite, writeXlsx } from './read/testutil.ts';

test('coverage: returns undefined when there are no unlisted files or subdirectories', () => {
  const dir = tmpDir('t15-cov-none-');
  writeFile(dir, 'members.csv', 'email\na@example.org\n');
  writeFile(dir, 'meta.md', '---\nsource: s\n---\n');
  writeFile(dir, 'NOTES.txt', 'note with x@example.org\n');
  const res = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: new Set(['a@example.org']),
  });
  assert.equal(res, undefined);
});

test('coverage: subdirectory .md pages with one address in no listed file; ignores scale-suffix image names', () => {
  const dir = tmpDir('t15-cov-md-');
  writeFile(dir, 'members.csv', 'email\nalice@example.org\n');
  const pages = path.join(dir, 'pages');
  const scaleImage = `${'logo'}@${'2x'}.png`;
  const retinaWebp = `${'banner'}@${'3x'}.webp`;
  writeFile(pages, 'Alice Yamada.md', [
    '# Alice',
    'Email: alice@example.org',
    `![Logo](assets/${scaleImage})`,
    `![Banner](assets/${retinaWebp})`,
  ].join('\n'));
  writeFile(pages, 'Bob Suzuki.md', 'Contact: bob@example.org\n');

  const warnings: string[] = [];
  const res = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: new Set(['alice@example.org']),
    onWarning: (w) => warnings.push(w),
  });
  assert.deepEqual(res, {
    files_scanned: 2,
    files_unscanned: [],
    addresses_found: 2,
    addresses_missing: 1,
    acknowledged: false,
  });
  assert.deepEqual(warnings, []);

  // Neither file names nor addresses appear in the summary or warning text.
  const combined = `${formatCoverageSummary(res!)} ${coverageMissingWarning(res!.addresses_missing)} ${JSON.stringify(res)}`;
  assert.doesNotMatch(combined, /Alice Yamada|Bob Suzuki|alice@example\.org|bob@example\.org|logo|banner/);
  assert.match(coverageMissingWarning(res!.addresses_missing), /move or re-export that data as a listed file, or acknowledge with coverage_ack in meta\.md/);
});

test('coverage: excluded addresses and rejected raw values are not counted missing', () => {
  const dir = tmpDir('t15-cov-excl-');
  writeFile(dir, 'members.csv', 'email\nkeep@example.org\n');
  writeFile(path.join(dir, 'pages'), 'entries.md', [
    'keep@example.org',
    'qa-test@example.org',
    'bot-42@example.net',
    'rejected-only@example.jp',
  ].join('\n'));

  const known = new Set(['keep@example.org']);
  addKnownRawValue('rejected-only@example.jp', known);
  const res = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: known,
    excludeOverrides: [{ email: 'qa-test@example.org' }, { pattern: 'bot-*@example.net' }],
  });
  assert.deepEqual(res, {
    files_scanned: 1,
    files_unscanned: [],
    addresses_found: 4,
    addresses_missing: 0,
    acknowledged: false,
  });
});

test('coverage: images and unknown binaries are counted in files_unscanned by lowercase extension', () => {
  const dir = tmpDir('t15-cov-bin-');
  writeFile(dir, 'members.csv', 'email\na@example.org\n');
  const attachments = path.join(dir, 'attachments');
  writeFile(attachments, 'photo1.PNG', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFile(attachments, 'photo2.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFile(attachments, 'scan.pdf', '%PDF-1.4\n\0\0binary');
  writeFile(attachments, 'mystery.dat', [0x00, 0xff, 0xfe, 0x01, 0x00, 0x02, 0x00, 0x03]);
  writeFile(attachments, 'note.md', 'a@example.org\n');

  const res = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: new Set(['a@example.org']),
  });
  assert.deepEqual(res, {
    files_scanned: 1,
    files_unscanned: [
      { ext: '.png', count: 2 },
      { ext: '.dat', count: 1 },
      { ext: '.pdf', count: 1 },
    ],
    addresses_found: 1,
    addresses_missing: 0,
    acknowledged: false,
  });
});

test('coverage: scans XLSX, SQLite, and CP932 files inside subdirectories', async () => {
  const dir = tmpDir('t15-cov-formats-');
  writeFile(dir, 'members.csv', 'email\nknown@example.org\n');
  const sub = path.join(dir, 'exports');
  fs.mkdirSync(sub, { recursive: true });
  await writeXlsx(path.join(sub, 'extra.xlsx'), [['Email'], ['from-xlsx@example.org']]);
  await writeSqlite(path.join(sub, 'extra.db'), 'users', ['mail'], [['from-sqlite@example.org']]);
  writeFile(sub, 'jp.csv', SJIS.mailAddress, '\nfrom-cp932@example.jp\n');

  const res = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: new Set(['known@example.org']),
  });
  assert.deepEqual(res, {
    files_scanned: 3,
    files_unscanned: [],
    addresses_found: 3,
    addresses_missing: 3,
    acknowledged: false,
  });
});

test('coverage: coverage_ack silences when addresses_missing <= missing and does not when exceeded', () => {
  const dir = tmpDir('t15-cov-ack-');
  writeFile(dir, 'members.csv', 'email\na@example.org\n');
  writeFile(path.join(dir, 'pages'), 'extra.md', 'u1@example.org\nu2@example.org\n');

  const ok = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: new Set(['a@example.org']),
    coverageAck: { missing: 2, note: 'third-party contacts in page notes' },
  });
  assert.equal(ok?.addresses_missing, 2);
  assert.equal(ok?.acknowledged, true);

  const exceeded = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: new Set(['a@example.org']),
    coverageAck: { missing: 1, note: 'only expected one' },
  });
  assert.equal(exceeded?.addresses_missing, 2);
  assert.equal(exceeded?.acknowledged, false);
});

test('coverage: size cap and file cap skip files and report counts only', () => {
  const dir = tmpDir('t15-cov-caps-');
  writeFile(dir, 'members.csv', 'email\na@example.org\n');
  const sub = path.join(dir, 'sub');
  writeFile(sub, '1-small.md', 'small@example.org\n');
  writeFile(sub, '2-big.md', 'x'.repeat(200) + '\nbig@example.org\n');
  writeFile(sub, '3-over-limit.md', 'over@example.org\n');

  const warnings: string[] = [];
  const res = checkSourceCoverage({
    dir,
    listedFiles: ['members.csv'],
    knownEmails: new Set(['a@example.org']),
    maxFileBytes: 100,
    maxFiles: 2,
    onWarning: (w) => warnings.push(w),
  });
  assert.equal(res?.files_scanned, 1);
  assert.equal(res?.addresses_found, 1);
  assert.equal(res?.addresses_missing, 1);
  assert.deepEqual(warnings, [
    'coverage: skipped 1 file(s) larger than 100 bytes',
    'coverage: skipped 1 file(s) past the 2-file limit',
  ]);
  assert.doesNotMatch(warnings.join('\n'), /2-big|3-over-limit|big@|over@/);
});

test('extractEmailsFromText: drops file-extension TLDs and keeps real addresses (including NFKC)', () => {
  const out = new Set<string>();
  const scalePng = `${'avatar'}@${'2x'}.png`;
  const scaleJpg = `${'hero'}@${'3x'}.JPEG`;
  const assetSvg = `${'icon'}@${'1x'}.svg`;
  extractEmailsFromText(
    `See ${scalePng}, ${scaleJpg}, ${assetSvg}, Ｕｓｅｒ＠ｅｘａｍｐｌｅ．ｏｒｇ, and real@example.com.`,
    out,
  );
  assert.deepEqual([...out].sort(), ['real@example.com', 'user@example.org']);
});
