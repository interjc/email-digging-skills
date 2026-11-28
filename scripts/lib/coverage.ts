// D38: coverage check of files a source's staging does not read (unlisted files and subdirectories).
// Scans text (UTF-8, UTF-16 BOM/BOM-less, CP932, GB18030), XLSX (ZIP XML) and SQLite files, counts
// unreadable binaries/images by extension, and compares distinct normalized addresses against the
// source's staged addresses, rejected values and exclude overrides.
// Privacy: counts and extensions only — never returns or logs a subdirectory file name or address.

import fs from 'node:fs';
import path from 'node:path';
import type { CoverageResult, Overrides, SourceMeta } from './types.ts';
import { normalizeEmailCell } from './email/normalize.ts';
import { isZipBuffer, readZipEntries } from './scan/zip.ts';

export const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB
export const DEFAULT_MAX_FILES = 20_000;

const ROOT_IGNORED = new Set(['meta.md', 'meta.draft.md', 'notes.txt']);
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

/**
 * Known unreadable binary extensions: counted in files_unscanned by extension without reading bytes.
 * Kept separate from scannable containers (.xlsx) and SQLite (.db/.sqlite/.sqlite3).
 */
const UNSCANNABLE_EXTS = new Set([
  // Images
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tif', '.tiff',
  '.heic', '.heif', '.avif', '.psd', '.ai', '.eps', '.raw', '.cr2', '.nef', '.apng', '.jfif',
  // Audio / video
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac', '.ogg', '.m4a', '.m4v', '.webm', '.aac',
  // Documents / archives / executables / fonts we cannot read as text
  '.pdf', '.doc', '.ppt', '.xls', '.zip', '.gz', '.tar', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.dmg', '.iso', '.exe', '.dll', '.so', '.dylib', '.bin',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.class', '.pyc', '.wasm',
]);

/**
 * File extensions that look like a TLD in asset/scale-suffix names (e.g. `logo` + `@2x` + `.png`).
 * Excludes real country-code TLDs (.ai, .io, .co, .me, .md, .sh, .py, .rs, .go, .rb, .ts, .pl, etc.).
 */
const FILE_EXTENSION_TLDS = new Set([
  // Images
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'tif', 'tiff',
  'heic', 'heif', 'avif', 'psd', 'eps', 'raw', 'apng', 'jfif',
  // Audio / video
  'mp3', 'mp4', 'mov', 'avi', 'mkv', 'wav', 'flac', 'ogg', 'm4a', 'm4v', 'webm', 'aac',
  // Documents / web / code / archives / fonts
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'tsv', 'txt', 'rtf', 'odt', 'ods',
  'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'tsx', 'jsx',
  'json', 'jsonl', 'yaml', 'yml', 'xml', 'toml', 'ini', 'cfg', 'conf', 'log',
  'sql', 'sqlite', 'bak', 'tmp', 'map', 'lock',
  'zip', 'gz', 'tar', 'tgz', 'bz2', 'xz', 'rar', 'dmg', 'iso',
  'exe', 'dll', 'dylib', 'wasm', 'woff', 'woff2', 'ttf', 'otf', 'eot',
  'java', 'php', 'swift',
]);

const EMAIL_PATTERN =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9.][A-Za-z0-9._%+-]{0,63})@([A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.[A-Za-z]{2,})(?![A-Za-z0-9-]|\.[A-Za-z0-9])/g;

export interface CoverageOptions {
  /** Absolute path of the source directory (resources/<source>/). */
  dir: string;
  /** File names directly in `dir` that the pipeline reads. */
  listedFiles: readonly string[];
  /** Normalized addresses accounted for by staged rows and rejected values of this source. */
  knownEmails: ReadonlySet<string>;
  /** Workspace exclude.yaml entries so excluded accounts are never reported as missing. */
  excludeOverrides?: Overrides['exclude'];
  /** Optional meta.md coverage_ack. */
  coverageAck?: SourceMeta['coverage_ack'];
  /** Per-file size cap in bytes (default 20 MB). */
  maxFileBytes?: number;
  /** Total unread file cap (default 20 000). */
  maxFiles?: number;
  /** Non-fatal warnings (cap skips only; counts only, never file names or addresses). */
  onWarning?: (message: string) => void;
}

/** Warning text when unread files hold addresses missing from staged/rejected/excluded sets (D38). */
export function coverageMissingWarning(missing: number): string {
  const lead = missing === 1 ? '1 address appears' : `${missing} addresses appear`;
  return `${lead} only in files that are not read (unlisted files or subdirectories); move or re-export that data as a listed file, or acknowledge with coverage_ack in meta.md`;
}

/** Format a counts-only coverage summary line (never prints file names or addresses). */
export function formatCoverageSummary(c: CoverageResult): string {
  const unscannedTotal = c.files_unscanned.reduce((n, u) => n + u.count, 0);
  const extDetail = unscannedTotal > 0
    ? ` (${c.files_unscanned.map((u) => `${u.ext}: ${u.count}`).join(', ')})`
    : '';
  const ackNote = c.addresses_missing > 0 && c.acknowledged ? ' (acknowledged)' : '';
  return `${c.files_scanned} scanned, ${unscannedTotal} unscanned${extDetail}, ${c.addresses_found} addresses found, ${c.addresses_missing} missing${ackNote}`;
}

function globToRegExp(glob: string): RegExp {
  const esc = glob.toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${esc}$`);
}

function decodeXmlEntities(xml: string): string {
  return xml.replace(
    /&(#x[0-9a-fA-F]+|#\d+|lt|gt|amp|quot|apos);/g,
    (full, entity: string) => {
      switch (entity) {
        case 'lt': return '<';
        case 'gt': return '>';
        case 'amp': return '&';
        case 'quot': return '"';
        case 'apos': return "'";
        default: {
          if (entity.startsWith('#x') || entity.startsWith('#X')) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          if (entity.startsWith('#')) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : full;
          }
          return full;
        }
      }
    },
  );
}

function tryDecode(buf: Buffer, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(buf);
  } catch {
    return null;
  }
}

function isAsciiTextByte(b: number): boolean {
  return (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d;
}

function detectBomlessUtf16(buf: Buffer): 'utf-16le' | 'utf-16be' | null {
  if (buf.length < 4 || buf.length % 2 !== 0) return null;
  const samplePairs = Math.min(buf.length / 2, 512);
  let leAscii = 0;
  let beAscii = 0;
  let evenZero = 0;
  let oddZero = 0;
  for (let i = 0; i < samplePairs; i += 1) {
    const lo = buf[i * 2] ?? 0;
    const hi = buf[i * 2 + 1] ?? 0;
    if (lo === 0) {
      evenZero += 1;
      if (isAsciiTextByte(hi)) beAscii += 1;
    }
    if (hi === 0) {
      oddZero += 1;
      if (isAsciiTextByte(lo)) leAscii += 1;
    }
  }
  if (leAscii / samplePairs > 0.3 && evenZero / samplePairs < 0.05) return 'utf-16le';
  if (beAscii / samplePairs > 0.3 && oddZero / samplePairs < 0.05) return 'utf-16be';
  return null;
}

/** Reject binary blobs that happen to contain no NUL byte (high share of non-whitespace control bytes). */
function looksLikeBinaryControlSoup(buf: Buffer): boolean {
  const sample = Math.min(buf.length, 4096);
  if (sample === 0) return false;
  let ctrl = 0;
  for (let i = 0; i < sample; i += 1) {
    const b = buf[i] ?? 0;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c && b !== 0x0b && b !== 0x1b) {
      ctrl += 1;
    }
  }
  return ctrl / sample > 0.05;
}

/** Extract distinct normalized addresses from text, dropping matches whose TLD is a file extension. */
export function extractEmailsFromText(text: string, out: Set<string>): void {
  const normalized = text.normalize('NFKC');
  if (!normalized.includes('@')) return;
  for (const match of normalized.matchAll(EMAIL_PATTERN)) {
    const candidate = match[0];
    const dot = candidate.lastIndexOf('.');
    if (dot > 0) {
      const tld = candidate.slice(dot + 1).toLowerCase();
      if (FILE_EXTENSION_TLDS.has(tld)) continue;
    }
    for (const c of normalizeEmailCell(candidate)) {
      if (c.email !== null) out.add(c.email);
    }
  }
}

interface SqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean },
  ) => {
    prepare(sql: string): { all(): Array<Record<string, unknown>> };
    close(): void;
  };
}

function scanSqliteFile(filePath: string, out: Set<string>): boolean {
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const sqliteMod = getBuiltin?.('node:sqlite') as SqliteModule | undefined;
  if (!sqliteMod?.DatabaseSync) return false;
  let db: InstanceType<SqliteModule['DatabaseSync']> | null = null;
  try {
    db = new sqliteMod.DatabaseSync(filePath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all();
    for (const tableRow of tables) {
      const tableName = tableRow['name'];
      if (typeof tableName !== 'string') continue;
      const quoted = `"${tableName.replaceAll('"', '""')}"`;
      const rows = db.prepare(`SELECT * FROM ${quoted}`).all();
      for (const row of rows) {
        if (!row) continue;
        for (const value of Object.values(row)) {
          if (typeof value === 'string' && value.length > 0) extractEmailsFromText(value, out);
        }
      }
    }
    return true;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * Scan one file buffer for email addresses. Returns true if the format could be scanned, false for
 * images, corrupt containers or unknown binaries (counted in files_unscanned).
 */
function scanFileBuffer(buf: Buffer, filePath: string, out: Set<string>): boolean {
  if (buf.length === 0) return true;
  const lower = filePath.toLowerCase();

  // 1. XLSX (ZIP container with XML sheets / sharedStrings)
  if ((lower.endsWith('.xlsx') || lower.endsWith('.docx')) && isZipBuffer(buf)) {
    try {
      const entries = readZipEntries(buf);
      for (const entry of entries) {
        const name = entry.name.toLowerCase();
        if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;
        const xmlText = decodeXmlEntities(new TextDecoder('utf-8', { fatal: false }).decode(entry.data));
        extractEmailsFromText(xmlText, out);
      }
      return true;
    } catch {
      return false;
    }
  }

  // 2. SQLite database
  if (buf.length >= SQLITE_MAGIC.length && buf.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC)) {
    return scanSqliteFile(filePath, out);
  }

  // 3. Explicit Unicode BOMs
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const decoded = tryDecode(buf.subarray(3), 'utf-8');
    if (decoded !== null) { extractEmailsFromText(decoded, out); return true; }
    return false;
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    const decoded = tryDecode(buf.subarray(2), 'utf-16le');
    if (decoded !== null) { extractEmailsFromText(decoded, out); return true; }
    return false;
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const decoded = tryDecode(buf.subarray(2), 'utf-16be');
    if (decoded !== null) { extractEmailsFromText(decoded, out); return true; }
    return false;
  }

  // 4. NUL bytes without a BOM: BOM-less UTF-16 or unknown binary
  if (buf.includes(0)) {
    const utf16 = detectBomlessUtf16(buf);
    if (utf16 !== null) {
      const decoded = tryDecode(buf, utf16);
      if (decoded !== null) { extractEmailsFromText(decoded, out); return true; }
    }
    return false;
  }

  if (looksLikeBinaryControlSoup(buf)) return false;

  // 5. Text without BOM or NUL: UTF-8, then CP932 (shift_jis) and GB18030
  const utf8 = tryDecode(buf, 'utf-8');
  if (utf8 !== null) {
    extractEmailsFromText(utf8, out);
    return true;
  }

  let decodedAny = false;
  const cp932 = tryDecode(buf, 'shift_jis');
  if (cp932 !== null) {
    decodedAny = true;
    extractEmailsFromText(cp932, out);
  }
  const gb18030 = tryDecode(buf, 'gb18030');
  if (gb18030 !== null) {
    decodedAny = true;
    extractEmailsFromText(gb18030, out);
  }
  return decodedAny;
}

/** List unread regular files under `dir` (unlisted root files and all subdirectory files), capped at `maxFiles`. */
export function listUnreadFiles(
  dir: string,
  listedFiles: readonly string[],
  maxFiles = DEFAULT_MAX_FILES,
): { files: string[]; skippedFileLimit: number } {
  const listed = new Set(listedFiles);
  const files: string[] = [];
  let skippedFileLimit = 0;

  const walk = (current: string, isRoot: boolean): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
      if (isRoot && (ROOT_IGNORED.has(entry.name.toLowerCase()) || listed.has(entry.name))) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, false);
      } else if (entry.isFile()) {
        if (files.length < maxFiles) files.push(full);
        else skippedFileLimit += 1;
      }
    }
  };

  walk(dir, true);
  return { files, skippedFileLimit };
}

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KB`;
  return `${bytes} bytes`;
}

/** Add a raw cell value (staged or rejected) to a source's known-address set for coverage comparison. */
export function addKnownRawValue(raw: string | null | undefined, known: Set<string>): void {
  if (raw === null || raw === undefined) return;
  const trimmed = raw.trim();
  if (trimmed === '') return;
  for (const c of normalizeEmailCell(trimmed)) {
    if (c.email !== null) known.add(c.email);
  }
  const folded = trimmed.normalize('NFKC').trim().toLowerCase();
  if (folded.includes('@')) known.add(folded);
}

/**
 * Check coverage of unread files (unlisted files and subdirectories) in a source directory.
 * Returns undefined when there are no unread files at all.
 */
export function checkSourceCoverage(opts: CoverageOptions): CoverageResult | undefined {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES;
  const { files, skippedFileLimit } = listUnreadFiles(opts.dir, opts.listedFiles, maxFiles);
  if (files.length === 0 && skippedFileLimit === 0) return undefined;

  let filesScanned = 0;
  let skippedTooLarge = 0;
  const unscannedByExt = new Map<string, number>();
  const bumpUnscanned = (ext: string) => unscannedByExt.set(ext, (unscannedByExt.get(ext) ?? 0) + 1);
  const found = new Set<string>();

  for (const filePath of files) {
    const rawExt = path.extname(filePath).toLowerCase();
    const ext = rawExt || '(no ext)';
    if (UNSCANNABLE_EXTS.has(rawExt)) {
      bumpUnscanned(ext);
      continue;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(filePath);
    } catch {
      bumpUnscanned(ext);
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > maxFileBytes) {
      skippedTooLarge += 1;
      continue;
    }
    let buf: Buffer;
    try {
      buf = fs.readFileSync(filePath);
    } catch {
      bumpUnscanned(ext);
      continue;
    }
    if (scanFileBuffer(buf, filePath, found)) filesScanned += 1;
    else bumpUnscanned(ext);
  }

  if (skippedTooLarge > 0) {
    opts.onWarning?.(`coverage: skipped ${skippedTooLarge} file(s) larger than ${formatByteLimit(maxFileBytes)}`);
  }
  if (skippedFileLimit > 0) {
    opts.onWarning?.(`coverage: skipped ${skippedFileLimit} file(s) past the ${maxFiles}-file limit`);
  }

  const excludeEmails = new Set<string>();
  const excludePatterns: RegExp[] = [];
  for (const e of opts.excludeOverrides ?? []) {
    if (e.email) {
      const normalized = normalizeEmailCell(e.email)[0]?.email ?? e.email.trim().toLowerCase();
      excludeEmails.add(normalized);
      excludeEmails.add(e.email.trim().toLowerCase());
    }
    if (e.pattern) excludePatterns.push(globToRegExp(e.pattern.trim()));
  }

  let addressesMissing = 0;
  for (const email of found) {
    if (opts.knownEmails.has(email)) continue;
    if (excludeEmails.has(email) || excludePatterns.some((re) => re.test(email))) continue;
    addressesMissing += 1;
  }

  const filesUnscanned = [...unscannedByExt.entries()]
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count || (a.ext < b.ext ? -1 : a.ext > b.ext ? 1 : 0));

  const acknowledged = opts.coverageAck !== undefined && addressesMissing <= opts.coverageAck.missing;

  return {
    files_scanned: filesScanned,
    files_unscanned: filesUnscanned,
    addresses_found: found.size,
    addresses_missing: addressesMissing,
    acknowledged,
  };
}
