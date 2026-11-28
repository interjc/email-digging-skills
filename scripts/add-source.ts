// add-source <name> [--workspace <path>] [--json]
// Probe the files of a new source and draft its meta.md (or meta.draft.md when meta.md exists).
// stdout is masked: sample values go through maskValue, full addresses never appear.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ColumnMapping, CoverageResult, FileProbe, MetaFile, Overrides, SourceMeta, StandardField } from './lib/types.ts';
import { EXIT } from './lib/types.ts';
import { PreconditionError } from './lib/errors.ts';
import { parseCliArgs, printWarnings, runCli } from './lib/cli.ts';
import { assertPathSafe, requireWorkspace, workspaceLayout } from './lib/paths.ts';
import { loadMeta, listSourceDir, renderMetaDraft, SOURCE_NAME_RE } from './lib/meta.ts';
import { loadOverrides } from './lib/overrides.ts';
import { normalizeEmailCell } from './lib/email/normalize.ts';
import {
  addKnownRawValue, checkSourceCoverage, coverageMissingWarning, formatCoverageSummary, listUnreadFiles,
} from './lib/coverage.ts';
import { probeFile, readRows } from './lib/read/index.ts';
import { byNameStem } from './lib/read/order.ts';
import { REVIEW_THRESHOLD } from './lib/read/synonyms.ts';
import { maskValue } from './lib/mask.ts';
import { sanitizeError, sanitizeText } from './lib/sanitize.ts';
import { writeFileInWorkspace } from './lib/fsafe.ts';
import { headerHasAddress, printableHeaders } from './lib/read/headers.ts';
import { withWorkspaceLock } from './lib/lock.ts';
import { makeConsentMatcher } from './lib/read/consent.ts';
import type { ConsentMatcher } from './lib/read/consent.ts';
import { parseDate } from './lib/read/dates.ts';

export interface AddSourceFileReport {
  file: string;
  probe: FileProbe | null;
  error: string | null;
  duplicate_of: string | null;
  duplicate_kind: 'exact' | 'subset' | null;
  /** Up to 3 masked sample values per mapped standard field. */
  samples: Record<string, string[]>;
}

export interface AddSourceReport {
  source: string;
  dir: string;
  /** True when the directory was just created and holds no files yet. */
  created_dir: boolean;
  meta_file: string | null;
  meta_is_draft: boolean;
  files: AddSourceFileReport[];
  subdirs_ignored: string[];
  coverage: CoverageResult | null;
  confirm: string[];
  warnings: string[];
}

/** `YYYY-MM-DD` in a file name; null when there is none or it is not a real date (never throws). */
export function guessExportDate(fileName: string): string | null {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(fileName);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  return m[0];
}

const LOCALE_SHAPE = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/;

/**
 * One sample value as it may be printed (D28): masked by field, shape-limited for fields that should
 * hold dates, locales or consent words (an address in the wrong column never shows), then sanitized.
 */
function displaySample(field: StandardField, value: string, consent: ConsentMatcher): string {
  let shown: string;
  switch (field) {
    case 'email':
    case 'name':
      shown = maskValue(field, value);
      break;
    case 'created_at':
    case 'last_seen_at':
      shown = parseDate(value) !== null ? value : '(unparsed)';
      break;
    case 'locale':
      shown = LOCALE_SHAPE.test(value.trim()) ? value.trim() : '(other)';
      break;
    default:
      shown = consent(value) !== 'unknown' ? value.trim() : '(other)';
  }
  return sanitizeText(shown);
}

async function maskedSamples(file: string, meta: MetaFile, probe: FileProbe, consent: ConsentMatcher, decodedDir: string): Promise<Record<string, string[]>> {
  const mapped = probe.mappings.filter((m): m is ColumnMapping & { column: string } => m.column !== null);
  const out: Record<string, string[]> = Object.fromEntries(mapped.map((m) => [m.field, []]));
  if (mapped.length === 0) return out;
  for await (const { cells } of readRows(file, meta, probe, { decodedDir })) {
    for (const m of mapped) {
      const bucket = out[m.field] as string[];
      const v = cells[m.column];
      if (bucket.length < 3 && v !== null && v !== undefined && v.trim() !== '') bucket.push(displaySample(m.field, v, consent));
    }
    if (mapped.every((m) => (out[m.field] as string[]).length >= 3)) break;
  }
  return out;
}

/** Copy of a probe that is safe to print: headers and mapped column names sanitized (or `<col N>`, see printableHeaders). */
function printableProbe(p: FileProbe): FileProbe {
  const headers = printableHeaders(p.headers);
  return {
    ...p,
    file: sanitizeText(p.file), // R4-5: the file name can hold an address too
    headers,
    mappings: p.mappings.map((m) => ({ ...m, column: m.column === null ? null : (headers[p.headers.indexOf(m.column)] ?? '<col ?>') })),
  };
}

export async function addSource(name: string, opts: { workspace?: string | null } = {}): Promise<{ report: AddSourceReport; workspaceWarnings: string[] }> {
  if (!SOURCE_NAME_RE.test(name)) {
    throw new Error(`invalid source name "${sanitizeText(name)}": use lowercase letters, digits and single hyphens (e.g. product-a, event-2023-tokyo)`);
  }
  const info = requireWorkspace({ workspace: opts.workspace });
  const layout = workspaceLayout(info.workspace);
  // D26: one mutating command at a time per workspace.
  const report = await withWorkspaceLock(info.workspace, 'add-source', () => addSourceLocked(name, layout));
  return { report, workspaceWarnings: info.warnings };
}

interface ProbedFile {
  name: string;
  path: string;
  meta: MetaFile;
  probe: FileProbe;
}

interface DuplicateRelation {
  target: string;
  kind: 'exact' | 'subset';
}

/** Row-multiset fingerprint projected onto `columns` (sorted); independent of row and column order. */
function fingerprintRows(rows: ReadonlyArray<Record<string, string | null>>, columns: readonly string[]): string {
  const rowHashes: string[] = [];
  for (const cells of rows) {
    const h = crypto.createHash('sha256');
    for (const k of columns) h.update(JSON.stringify(cells[k] ?? null) + '\u0000');
    rowHashes.push(h.digest('hex'));
  }
  rowHashes.sort();
  const all = crypto.createHash('sha256');
  all.update(JSON.stringify(columns));
  for (const r of rowHashes) all.update(r);
  return all.digest('hex');
}

function isHeaderSubset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size === 0 || a.size > b.size) return false;
  for (const h of a) if (!b.has(h)) return false;
  return true;
}

/**
 * D38: detect both exact duplicates (same header set and row multiset) and column-subset twins
 * (fewer columns, same row multiset when projected onto the shared columns).
 */
async function findDuplicatesWithSubsets(
  probed: ProbedFile[],
  existingNames: readonly string[],
  decodedDir: string,
): Promise<{ duplicates: Map<string, DuplicateRelation>; rowCache: Map<string, Array<Record<string, string | null>>> }> {
  const existingSet = new Set(existingNames);
  const existingRank = new Map(existingNames.map((n, i) => [n, i]));
  const headersBy = new Map<string, string[]>();
  const headerSetBy = new Map<string, Set<string>>();
  for (const p of probed) {
    const uniq = [...new Set(p.probe.headers)].sort();
    headersBy.set(p.name, uniq);
    headerSetBy.set(p.name, new Set(uniq));
  }

  // Only read rows for files that have at least one potential exact or subset partner.
  const needRows = new Set<string>();
  for (let i = 0; i < probed.length; i++) {
    const a = probed[i] as ProbedFile;
    const setA = headerSetBy.get(a.name) as Set<string>;
    for (let j = i + 1; j < probed.length; j++) {
      const b = probed[j] as ProbedFile;
      if (a.probe.rowCount !== b.probe.rowCount) continue;
      const setB = headerSetBy.get(b.name) as Set<string>;
      if (isHeaderSubset(setA, setB) || isHeaderSubset(setB, setA)) {
        needRows.add(a.name);
        needRows.add(b.name);
      }
    }
  }

  const rowCache = new Map<string, Array<Record<string, string | null>>>();
  for (const p of probed) {
    if (!needRows.has(p.name)) continue;
    const rows: Array<Record<string, string | null>> = [];
    for await (const { cells } of readRows(p.path, p.meta, p.probe, { decodedDir })) rows.push(cells);
    rowCache.set(p.name, rows);
  }

  const duplicates = new Map<string, DuplicateRelation>();
  const exactCanonical = new Map<string, string>();
  const exactGroups = new Map<string, string[]>();
  for (const p of probed) {
    const rows = rowCache.get(p.name);
    if (!rows) continue;
    const headers = headersBy.get(p.name) as string[];
    const key = `${p.probe.rowCount}|${JSON.stringify(headers)}|${fingerprintRows(rows, headers)}`;
    exactGroups.set(key, [...(exactGroups.get(key) ?? []), p.name]);
  }
  const pickCanonical = (names: string[]): string => {
    const ex = names.filter((n) => existingSet.has(n)).sort((a, b) => (existingRank.get(a) ?? 0) - (existingRank.get(b) ?? 0));
    if (ex.length > 0) return ex[0] as string;
    return [...names].sort(byNameStem)[0] as string;
  };
  for (const members of exactGroups.values()) {
    if (members.length < 2) continue;
    const canon = pickCanonical(members);
    for (const n of members) {
      exactCanonical.set(n, canon);
      if (n !== canon && !existingSet.has(n)) duplicates.set(n, { target: canon, kind: 'exact' });
    }
  }

  // Column-subset twins: strict subset of headers, same row multiset on the shared columns.
  for (const a of probed) {
    const rowsA = rowCache.get(a.name);
    if (!rowsA) continue;
    const headersA = headersBy.get(a.name) as string[];
    const setA = headerSetBy.get(a.name) as Set<string>;
    if (setA.size === 0) continue;
    const fpA = fingerprintRows(rowsA, headersA);
    const supersets: ProbedFile[] = [];
    for (const b of probed) {
      if (b.name === a.name || b.probe.rowCount !== a.probe.rowCount) continue;
      if (existingSet.has(a.name) && existingSet.has(b.name)) continue;
      const setB = headerSetBy.get(b.name) as Set<string>;
      if (setA.size >= setB.size || !isHeaderSubset(setA, setB)) continue;
      const rowsB = rowCache.get(b.name);
      if (!rowsB) continue;
      if (fingerprintRows(rowsB, headersA) === fpA) supersets.push(b);
    }
    if (supersets.length === 0) continue;
    supersets.sort((x, y) => {
      const sizeDiff = (headerSetBy.get(y.name)?.size ?? 0) - (headerSetBy.get(x.name)?.size ?? 0);
      if (sizeDiff !== 0) return sizeDiff;
      const exDiff = (existingSet.has(x.name) ? 0 : 1) - (existingSet.has(y.name) ? 0 : 1);
      if (exDiff !== 0) return exDiff;
      return byNameStem(x.name, y.name);
    });
    const best = supersets[0] as ProbedFile;
    const target = exactCanonical.get(best.name) ?? best.name;
    if (target !== a.name && !(existingSet.has(a.name) && existingSet.has(target))) {
      duplicates.set(a.name, { target, kind: 'subset' });
    }
  }

  return { duplicates, rowCache };
}

/**
 * D38: order column-subset twins before their fuller superset file so the fuller file stays last
 * (later = newer in D36 recency tiebreak, keeping it as the representative).
 */
function orderCandidatesForSubsets(
  candidates: readonly string[],
  duplicates: ReadonlyMap<string, DuplicateRelation>,
  headerCountByName: ReadonlyMap<string, number>,
  existingSet: ReadonlySet<string>,
): string[] {
  const ordered = [...candidates];
  for (let pass = 0; pass < ordered.length; pass++) {
    let moved = false;
    const byTarget = new Map<string, string[]>();
    for (const [name, rel] of duplicates) {
      if (rel.kind !== 'subset') continue;
      if (existingSet.has(name) && existingSet.has(rel.target)) continue;
      const idxA = ordered.indexOf(name);
      const idxB = ordered.indexOf(rel.target);
      if (idxA > idxB && idxB >= 0) {
        byTarget.set(rel.target, [...(byTarget.get(rel.target) ?? []), name]);
      }
    }
    if (byTarget.size === 0) break;
    for (const [target, subsets] of byTarget) {
      subsets.sort((a, b) => ((headerCountByName.get(a) ?? 0) - (headerCountByName.get(b) ?? 0)) || byNameStem(a, b));
      const subsetSet = new Set(subsets);
      for (let i = ordered.length - 1; i >= 0; i--) {
        if (subsetSet.has(ordered[i] as string)) ordered.splice(i, 1);
      }
      const targetIdx = ordered.indexOf(target);
      if (targetIdx >= 0) {
        ordered.splice(targetIdx, 0, ...subsets);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return ordered;
}

async function addSourceLocked(name: string, layout: ReturnType<typeof workspaceLayout>): Promise<AddSourceReport> {
  const dir = path.join(layout.resources, name);
  const report: AddSourceReport = {
    source: name, dir, created_dir: false, meta_file: null, meta_is_draft: false,
    files: [], subdirs_ignored: [], coverage: null, confirm: [], warnings: [],
  };

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    report.created_dir = true;
    return report;
  }

  // R2-2: a source directory that is really a symlink into the checkout would get meta.md written
  // inside the repository. assertPathSafe resolves the real path and refuses anything git could commit.
  assertPathSafe(dir, { what: 'The source directory' });
  const listing = listSourceDir(dir);
  report.subdirs_ignored = listing.subdirs.map(sanitizeText);
  for (const d of listing.subdirs) report.warnings.push(sanitizeText(`subdirectory ignored: ${d}/`));

  // Existing meta.md (if valid) supplies per-file settings and column names for the probe and the draft.
  const metaPath = path.join(dir, 'meta.md');
  let existing: SourceMeta | null = null;
  if (fs.existsSync(metaPath)) {
    try {
      existing = loadMeta(dir);
    } catch (err) {
      report.warnings.push(`existing meta.md is not usable, probing with defaults: ${sanitizeText((err as Error).message.split('\n').slice(0, 3).join(' '))}`);
    }
  }

  // R2-5: files of an existing meta.md keep their order (and stay, even as accepted in-directory
  // symlinks); files that are new follow, in name order.
  const existingNames = existing ? existing.files.map((f) => f.name) : [];
  const existingSet = new Set(existingNames);
  const candidates = [...existingNames, ...listing.files.filter((n) => !existingSet.has(n))];

  // R1-7: decode into the workspace, never the OS temp dir; removed afterwards.
  const decodedDir = path.join(layout.staging, `_probe-${process.pid}`);
  fs.mkdirSync(decodedDir, { recursive: true });
  try {
    const consent = makeConsentMatcher(existing?.consent_values);
    const probed: ProbedFile[] = [];
    const entryByName = new Map<string, AddSourceFileReport>();
    for (const fileName of candidates) {
      const filePath = path.join(dir, fileName);
      const mf: MetaFile = existing?.files.find((f) => f.name === fileName) ?? { name: fileName, encoding: 'auto' };
      const entry: AddSourceFileReport = { file: sanitizeText(fileName), probe: null, error: null, duplicate_of: null, duplicate_kind: null, samples: {} };
      try {
        const probe = await probeFile(filePath, mf, { columns: existing?.columns, decodedDir, onWarning: (m) => report.warnings.push(m) });
        probed.push({ name: fileName, path: filePath, meta: mf, probe });
        entry.probe = printableProbe(probe);
        if (headerHasAddress(probe.headers)) {
          report.confirm.push(sanitizeText(`${fileName}: a header cell contains an address; the header row may be wrong (check header_row)`));
        }
      } catch (err) {
        entry.error = sanitizeText((err as Error).message);
      }
      entryByName.set(fileName, entry);
    }
    const rawByName = new Map(probed.map((p) => [p.name, p]));

    // D38: detect exact duplicates and column-subset twins; list them all, fuller file last.
    let duplicates = new Map<string, DuplicateRelation>();
    let rowCache = new Map<string, Array<Record<string, string | null>>>();
    try {
      const res = await findDuplicatesWithSubsets(probed, existingNames, decodedDir);
      duplicates = res.duplicates;
      rowCache = res.rowCache;
    } catch (err) {
      report.warnings.push(`duplicate check failed: ${sanitizeText((err as Error).message)}`);
    }

    const headerCountByName = new Map(probed.map((p) => [p.name, new Set(p.probe.headers).size]));
    const orderedCandidates = orderCandidatesForSubsets(candidates, duplicates, headerCountByName, existingSet);
    const entries = orderedCandidates.map((n) => {
      const e = entryByName.get(n) as AddSourceFileReport;
      const dup = duplicates.get(n);
      if (dup) {
        e.duplicate_of = sanitizeText(dup.target);
        e.duplicate_kind = dup.kind;
      }
      return e;
    });
    report.files = entries;

    // Masked samples for every probed file (all are listed by default under D38).
    for (const n of orderedCandidates) {
      const p = rawByName.get(n);
      const e = entryByName.get(n);
      if (p && e) {
        try {
          e.samples = await maskedSamples(p.path, p.meta, p.probe, consent, decodedDir);
        } catch (err) {
          report.warnings.push(sanitizeText(`${n}: could not read samples: ${(err as Error).message}`));
        }
      }
    }

    // Draft (raw column names: it is a file inside the workspace; only printed text is sanitized).
    // Pick the first canonical (non-duplicate) file for default column mappings so a narrower subset never hides columns.
    const primary = orderedCandidates.map((n) => rawByName.get(n)).find((x) => x !== undefined && !duplicates.has(x.name))
      ?? orderedCandidates.map((n) => rawByName.get(n)).find((x) => x !== undefined);
    const dates = orderedCandidates.map(guessExportDate).filter((d): d is string => d !== null).sort();
    const exportedAt = dates.length > 0 ? (dates[dates.length - 1] as string) : null;
    const renderDraft = (ex: SourceMeta | null): string => renderMetaDraft({
      source: name, kind: ex?.kind, existing: ex, exportedAt,
      mappings: primary?.probe.mappings ?? [],
      files: orderedCandidates.map((n) => {
        const dup = duplicates.get(n);
        return {
          name: n, probe: rawByName.get(n)?.probe ?? null, error: entryByName.get(n)?.error ?? undefined,
          duplicateOf: dup?.target, duplicateKind: dup?.kind, settings: ex?.files.find((f) => f.name === n),
        };
      }),
    });
    if (orderedCandidates.length > 0) {
      // R1-4: create meta.md exclusively; if it appeared meanwhile (or existed), the draft goes elsewhere.
      let wroteMeta = false;
      if (existing === null && !fs.existsSync(metaPath)) {
        try {
          fs.writeFileSync(metaPath, renderDraft(null), { flag: 'wx' });
          wroteMeta = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
      }
      if (wroteMeta) {
        report.meta_file = metaPath;
      } else {
        if (existing === null && fs.existsSync(metaPath)) {
          try { existing = loadMeta(dir); } catch { /* keep defaults */ }
        }
        const draftPath = path.join(dir, 'meta.draft.md');
        // R4-4: meta.draft.md may exist (even as a symlink): replace it through a temp file, never follow it.
        writeFileInWorkspace(dir, 'meta.draft.md', renderDraft(existing), { workspace: layout.workspace });
        report.meta_file = draftPath;
        report.meta_is_draft = true;
      }
    }

    // D38: coverage check over unread files (unlisted files and subdirectories). Counts only.
    const listedForCoverage = probed.map((p) => p.name);
    const unreadPreview = listUnreadFiles(dir, listedForCoverage, 1);
    if (unreadPreview.files.length > 0 || unreadPreview.skippedFileLimit > 0) {
      let overrides: Overrides = { typo: [], suppressions: [], consents: [], exclude: [] };
      try {
        overrides = loadOverrides(layout.overrides);
      } catch (err) {
        report.warnings.push(`could not load overrides for coverage check: ${sanitizeText((err as Error).message)}`);
      }
      const typoAccepted = new Map<string, string>();
      for (const t of overrides.typo) {
        if (t.action === 'accept' && t.suggested) {
          const from = normalizeEmailCell(t.email)[0]?.email ?? t.email.trim().toLowerCase();
          const to = normalizeEmailCell(t.suggested)[0]?.email;
          if (to) typoAccepted.set(from, to);
        }
      }
      const known = new Set<string>();
      for (const p of probed) {
        const emailCol = p.probe.mappings.find((m) => m.field === 'email')?.column ?? null;
        if (emailCol === null) continue;
        try {
          const cached = rowCache.get(p.name);
          const feed = (rawCell: string | null | undefined) => {
            addKnownRawValue(rawCell, known);
            if (rawCell) {
              for (const c of normalizeEmailCell(rawCell)) {
                if (c.email) {
                  const accepted = typoAccepted.get(c.email);
                  if (accepted) known.add(accepted);
                }
              }
            }
          };
          if (cached) {
            for (const cells of cached) feed(cells[emailCol]);
          } else {
            for await (const { cells } of readRows(p.path, p.meta, p.probe, { decodedDir })) feed(cells[emailCol]);
          }
        } catch (err) {
          report.warnings.push(sanitizeText(`${p.name}: could not collect addresses for coverage check: ${(err as Error).message}`));
        }
      }
      const coverage = checkSourceCoverage({
        dir,
        listedFiles: listedForCoverage,
        knownEmails: known,
        excludeOverrides: overrides.exclude,
        coverageAck: existing?.coverage_ack,
        onWarning: (m) => report.warnings.push(sanitizeText(m)),
      });
      if (coverage !== undefined) {
        report.coverage = coverage;
        if (coverage.addresses_missing > 0 && !coverage.acknowledged) {
          report.warnings.push(coverageMissingWarning(coverage.addresses_missing));
        }
      }
    }

    // What the human must confirm (D25).
    entries.forEach((e) => {
      const p = e.probe;
      if (e.error) report.confirm.push(`${e.file}: could not be read (${e.error.split('\n')[0]}); fix it or leave it out`);
      if (!p) return;
      if (p.encodingHow === 'detected' && (p.encoding !== 'utf-8' || p.encodingCandidates.length > 1)) {
        report.confirm.push(`${e.file}: encoding detected as ${p.encoding} (candidates: ${p.encodingCandidates.join(', ')}); confirm and set it in meta.md`);
      }
      for (const m of p.mappings) {
        if (m.column === null && m.field === 'email') report.confirm.push(`${e.file}: no email column found; set \`columns.email\` in meta.md`);
        else if (m.column !== null && m.confidence < REVIEW_THRESHOLD) {
          report.confirm.push(`${e.file}: ${m.field} → "${m.column}" is a guess (${m.how}, ${m.confidence}); confirm`);
        }
      }
    });
    if (orderedCandidates.length === 0) report.warnings.push('no data files found in the directory');
    else {
      if (!existing) report.confirm.push('consent_basis (opt_in / transactional / unknown): written as unknown; set it from how the data was collected');
      if (exportedAt && !existing?.exported_at) report.confirm.push(`exported_at: guessed ${exportedAt} from a file name; confirm`);
    }
    return report;
  } finally {
    fs.rmSync(decodedDir, { recursive: true, force: true });
  }
}

function render(r: AddSourceReport): string {
  const L: string[] = [];
  if (r.created_dir) {
    L.push(`Created ${r.dir}`, 'Put the export files here (originals, unmodified), then run add-source again.');
    return L.join('\n');
  }
  L.push(`Source: ${r.source}  (${r.dir})`);
  for (const f of r.files) {
    L.push('', `File: ${f.file}`);
    if (f.error) { L.push(`  error: ${f.error}`); continue; }
    const p = f.probe as FileProbe;
    const enc = p.encoding === null ? 'n/a' : `${p.encoding} (${p.encodingHow}${p.encodingCandidates.length > 1 ? `; candidates: ${p.encodingCandidates.join(', ')}` : ''})`;
    L.push(`  format: ${p.format}   encoding: ${enc}   rows: ${p.rowCount}`);
    if (f.duplicate_of) {
      L.push(f.duplicate_kind === 'subset'
        ? `  same rows as ${f.duplicate_of} with fewer columns (listed first so ${f.duplicate_of} stays the representative)`
        : `  same headers and rows as ${f.duplicate_of} (read anyway, merged by address)`);
    }
    L.push(`  headers: ${p.headers.join(' | ')}`);
    for (const m of p.mappings) {
      if (m.column === null) { L.push(`  ${m.field.padEnd(13)} (not found)`); continue; }
      const s = f.samples[m.field] ?? [];
      L.push(`  ${m.field.padEnd(13)} ← ${m.column}  [${m.how}, ${m.confidence}]${s.length > 0 ? `  e.g. ${s.join('  ')}` : ''}`);
    }
  }
  if (r.coverage) L.push('', `Coverage (unread files): ${formatCoverageSummary(r.coverage)}`);
  if (r.meta_file) L.push('', `${r.meta_is_draft ? 'Wrote draft (meta.md left untouched)' : 'Wrote'}: ${r.meta_file}`);
  if (r.warnings.length > 0) L.push('', 'Warnings:', ...r.warnings.map((w) => `  - ${w}`));
  if (r.confirm.length > 0) L.push('', 'Please confirm:', ...r.confirm.map((c) => `  - ${c}`));
  return L.join('\n');
}

async function main(): Promise<number> {
  const { values, positionals } = parseCliArgs(process.argv.slice(2));
  const name = positionals[0];
  if (!name || positionals.length > 1) {
    process.stderr.write('Usage: node scripts/add-source.ts <name> [--workspace <path>] [--json]\n');
    return EXIT.ERROR;
  }
  let result: Awaited<ReturnType<typeof addSource>>;
  try {
    result = await addSource(name, { workspace: values.workspace as string | undefined });
  } catch (err) {
    if (err instanceof PreconditionError) throw err;
    throw new Error(sanitizeError(err)); // D28: nothing thrown may carry an address
  }
  const { report, workspaceWarnings } = result;
  if (values.json === true) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    printWarnings(workspaceWarnings);
    process.stdout.write(`${render(report)}\n`);
  }
  return EXIT.OK;
}

/** True when this file is the entry point (argv[1] may be a test glob when tests import this module). */
function isEntryPoint(): boolean {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  await runCli(main);
}
