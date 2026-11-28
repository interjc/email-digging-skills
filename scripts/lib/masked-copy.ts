import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { migrate, openDb } from './db.ts';
import { normalizeEmailCell } from './email/normalize.ts';
import { hmacLocalPart } from './mask.ts';
import type { WorkspaceLayout } from './paths.ts';
import { fileRanks } from './priority.ts';
import { requireOutputDir } from './query.ts';
import { makeConsentMatcher } from './read/consent.ts';
import { sanitizeText } from './sanitize.ts';
import { MERGED_ROWS_KEY, MERGED_ROWS_OMITTED_KEY } from './types.ts';

// Foreign-key order. A migration adding a table or field must classify it before we can share it.
const COLUMNS = {
  schema_migrations: 'version applied_at',
  sources: 'name kind label consent_basis counts_as_opt_in priority exported_at updated_at',
  contacts: 'id email email_domain name locale email_status suggested_email flags first_seen_at orphaned_at created_at updated_at',
  contact_sources: 'contact_id source raw_email first_seen_at last_seen_at occurrences files raw_fields',
  consents: 'contact_id source status evidence recorded_at',
  contact_tags: 'contact_id tag origin rule',
  suppressions: 'id email reason source note created_at',
  runs: 'id command started_at finished_at status report_path',
  rejected_rows: 'id run_id source file row_number raw_value reason',
  imports: 'id run_id source file sha256 encoding rows_read imported_at',
  sync_log: 'id provider direction dry_run started_at finished_at counts status',
  campaigns: 'id provider list status halt_reason created_at updated_at',
  campaign_plans: 'id campaign_id content_hash audience_hash audience_count batches plan_file created_at',
  campaign_tests: 'id campaign_id content_hash state provider_state provider_ref recipients note reconciled_at created_at updated_at',
  campaign_batches: 'campaign_id batch_no plan_id content_hash planned_count accepted_count state provider_state provider_ref note requested_at reconciled_at created_at updated_at',
  campaign_recipients: 'campaign_id email contact_id batch_no status note updated_at',
};
type Table = keyof typeof COLUMNS;
type Row = Record<string, SQLOutputValue>;
type FileAlias = (source: string, file: string) => string;
const R3_CONSENT = makeConsentMatcher();

function parseJson(value: SQLOutputValue | undefined): unknown {
  try {
    return JSON.parse(String(value)) as unknown;
  } catch {
    throw new Error('Cannot mask the database: a stored JSON field is invalid.');
  }
}

function jsonObject(value: SQLOutputValue | undefined): Record<string, unknown> {
  const parsed = parseJson(value);
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function jsonStrings(value: SQLOutputValue | undefined): string[] {
  const parsed = parseJson(value);
  return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
}

/** Include historical files and files known only from contact, consent or rejection records. */
function sourceFileAliases(db: DatabaseSync): FileAlias {
  const sources = new Map<string, Map<string, string>>();
  for (const row of db.prepare(`
    SELECT source, file FROM imports
    UNION
    SELECT source, file FROM rejected_rows
    UNION
    SELECT cs.source, f.value FROM contact_sources cs, json_each(cs.files) f WHERE f.type = 'text'
    UNION
    SELECT source, json_extract(evidence, '$.file') FROM consents WHERE json_type(evidence, '$.file') = 'text'
    ORDER BY source, file`).iterate()) {
    const source = String(row.source);
    const file = String(row.file);
    const aliases = group(sources, source, () => new Map<string, string>());
    aliases.set(file, `${sanitizeText(source)}/file-${aliases.size + 1}${sanitizeText(path.extname(file))}`);
  }
  return (source, file) => {
    const alias = sources.get(source)?.get(file);
    if (alias === undefined) throw new Error('Cannot mask the database: a source file has no alias.');
    return alias;
  };
}

function maskedCopyRow(
  table: Table, row: Row, pseudonym: (email: string) => string, keepDomain: boolean, fileAlias: FileAlias,
): Row {
  function rawEmails(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const tokens = normalizeEmailCell(raw).flatMap((candidate) => candidate.email === null ? [] : [pseudonym(candidate.email)]);
    return [...new Set(tokens)].join(', ');
  }
  const result: Row = {};
  function fields(...names: string[]): void {
    for (const name of names) {
      const value = row[name] ?? null;
      result[name] = typeof value === 'string' ? sanitizeText(value) : value;
    }
  }
  switch (table) {
    case 'sources':
      fields('name', 'kind', 'consent_basis', 'counts_as_opt_in', 'priority', 'exported_at', 'updated_at');
      break;
    case 'contacts':
      fields('id', 'email_status', 'first_seen_at', 'orphaned_at', 'created_at', 'updated_at');
      result.flags = JSON.stringify(jsonStrings(row.flags).map(sanitizeText));
      result.email = pseudonym(String(row.email));
      result.email_domain = keepDomain ? String(row.email_domain) : pseudonym(`x@${String(row.email_domain)}`).split('@')[1]!;
      result.suggested_email = row.suggested_email === null ? null : pseudonym(String(row.suggested_email));
      break;
    case 'contact_sources': {
      fields('contact_id', 'source', 'first_seen_at', 'last_seen_at', 'occurrences');
      result.raw_email = rawEmails(row.raw_email);
      const rawFields = new Map<string, string | null>();
      for (const [key, value] of Object.entries(jsonObject(row.raw_fields))) {
        if (key === MERGED_ROWS_KEY || key === MERGED_ROWS_OMITTED_KEY) continue; // D36 stacking is not a source column
        const safe = sanitizeText(key);
        let label = safe;
        for (let n = 2; rawFields.has(label); n++) label = `${safe}:${n}`;
        rawFields.set(label, value === null ? null : rawEmails(value));
      }
      result.raw_fields = JSON.stringify(Object.fromEntries(rawFields));
      result.files = JSON.stringify(jsonStrings(row.files).map((file) => fileAlias(String(row.source), file)));
      break;
    }
    case 'consents':
      fields('contact_id', 'source', 'status', 'recorded_at');
      if (row.evidence !== null) {
        result.evidence = JSON.stringify(Object.fromEntries(Object.entries(jsonObject(row.evidence)).map(([key, value]) => {
          let safe: unknown = '';
          if (key === 'column' && typeof value === 'string') safe = sanitizeText(value);
          if (key === 'file' && typeof value === 'string') safe = fileAlias(String(row.source), value);
          if (key === 'row_number' && typeof value === 'number') safe = value;
          if (key === 'override' && (value === 'granted' || value === 'denied' || value === 'unknown')) safe = value;
          if (key === 'value' && typeof value === 'string' && R3_CONSENT(value) !== 'unknown') safe = value;
          return [sanitizeText(key), safe];
        })));
      }
      break;
    case 'contact_tags':
      // D37: tag names come from human-written rules, never from cell values.
      fields('contact_id', 'tag', 'origin', 'rule');
      break;
    case 'suppressions':
      fields('id', 'reason', 'source', 'created_at');
      result.email = pseudonym(String(row.email));
      result.note = row.note === null ? null : '';
      break;
    case 'runs':
      fields('id', 'command', 'started_at', 'finished_at', 'status');
      break;
    case 'rejected_rows':
      fields('id', 'run_id', 'source', 'row_number', 'reason');
      result.file = fileAlias(String(row.source), String(row.file));
      result.raw_value = row.raw_value === null ? null : `<redacted len=${Array.from(String(row.raw_value)).length}>`;
      break;
    case 'imports':
      fields('id', 'run_id', 'source', 'sha256', 'encoding', 'rows_read', 'imported_at');
      result.file = fileAlias(String(row.source), String(row.file));
      break;
    case 'sync_log':
      fields('id', 'provider', 'direction', 'dry_run', 'started_at', 'finished_at', 'status');
      result.counts = JSON.stringify(Object.fromEntries(Object.entries(jsonObject(row.counts))
        .map(([key, value]) => [sanitizeText(key), typeof value === 'number' ? value : ''])));
      break;
    // D39: ids, states, counts, hashes and times are safe; notes and provider state are redacted.
    case 'campaigns':
      fields('id', 'provider', 'list', 'status', 'created_at', 'updated_at');
      result.halt_reason = row.halt_reason === null ? null : '';
      break;
    case 'campaign_plans':
      fields('id', 'campaign_id', 'content_hash', 'audience_hash', 'audience_count', 'batches', 'created_at');
      result.plan_file = sanitizeText(String(row.plan_file));
      break;
    case 'campaign_tests':
      fields('id', 'campaign_id', 'content_hash', 'state', 'provider_ref', 'recipients', 'reconciled_at', 'created_at', 'updated_at');
      result.provider_state = '{}';
      result.note = row.note === null ? null : '';
      break;
    case 'campaign_batches':
      fields('campaign_id', 'batch_no', 'plan_id', 'content_hash', 'planned_count', 'accepted_count', 'state', 'provider_ref',
        'requested_at', 'reconciled_at', 'created_at', 'updated_at');
      result.provider_state = '{}';
      result.note = row.note === null ? null : '';
      break;
    case 'campaign_recipients':
      fields('campaign_id', 'contact_id', 'batch_no', 'status', 'updated_at');
      result.email = pseudonym(String(row.email));
      result.note = row.note === null ? null : '';
      break;
  }
  return result;
}

interface Bucket {
  represented_contacts: number;
  field_contacts: number;
  non_null: Map<string, number>;
  statuses: Map<string, number>;
  flags: Map<string, number>;
  reject_reasons: Map<string, number>;
}

function bucket(): Bucket {
  return { represented_contacts: 0, field_contacts: 0, non_null: new Map(), statuses: new Map(), flags: new Map(), reject_reasons: new Map() };
}

function group<T>(map: Map<string, T>, key: string, create: () => T): T {
  const existing = map.get(key);
  if (existing !== undefined) return existing;
  const added = create();
  map.set(key, added);
  return added;
}

function increment(map: Map<string, number>, key: string, count = 1): void {
  map.set(key, (map.get(key) ?? 0) + count);
}

function addClassification(bin: Bucket, status: string, flags: Set<string>): void {
  increment(bin.statuses, status);
  for (const flag of flags) increment(bin.flags, flag);
}

function addFields(bin: Bucket, fields: Record<string, unknown>): void {
  bin.field_contacts++;
  for (const [field, value] of Object.entries(fields)) increment(bin.non_null, field, value === null ? 0 : 1);
}

function namedCounts(map: Map<string, number>, convert = (count: number) => count): Record<string, number> {
  const result = new Map<string, number>();
  for (const [key, count] of [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const safe = sanitizeText(key);
    let label = safe;
    for (let n = 2; result.has(label); n++) label = `${safe}:${n}`;
    result.set(label, convert(count));
  }
  return Object.fromEntries(result);
}

function describe(bin: Bucket) {
  const null_rates = namedCounts(bin.non_null, (n) => (bin.field_contacts - n) / bin.field_contacts);
  return {
    represented_contacts: bin.represented_contacts, field_contacts: bin.field_contacts,
    columns: Object.keys(null_rates), null_rates,
    statuses: namedCounts(bin.statuses), flags: namedCounts(bin.flags), reject_reasons: namedCounts(bin.reject_reasons),
  };
}

/** Each source's latest batch is its current file list, including empty files and D23 retained sources. */
export function buildShape(db: DatabaseSync, fileAlias = sourceFileAliases(db)) {
  type FileBucket = Bucket & { runId: string | null; rows_read: number | null; encoding: string | null };
  const sources = new Map<string, Bucket & { files: Map<string, FileBucket> }>();
  const source = (key: SQLOutputValue | undefined) => group(sources, String(key), () => ({ ...bucket(), files: new Map() }));
  const file = (sourceKey: SQLOutputValue | undefined, name: string) =>
    group(source(sourceKey).files, name, () => ({ ...bucket(), runId: null, rows_read: null, encoding: null }));
  for (const row of db.prepare('SELECT name FROM sources ORDER BY name').iterate()) source(row.name);
  for (const row of db.prepare(`
    WITH latest_batches AS (
      SELECT source, max(id) AS id FROM imports GROUP BY source
    ), current_files AS (
      SELECT max(i.id) AS id
      FROM latest_batches b JOIN imports latest ON latest.id = b.id
      JOIN imports i ON i.source = latest.source AND i.run_id = latest.run_id
      GROUP BY i.source, i.file
    )
    SELECT i.source, i.file, i.run_id, i.rows_read, i.encoding
    FROM current_files f JOIN imports i USING (id) ORDER BY i.id`).iterate()) {
    const bin = file(row.source, String(row.file));
    bin.runId = String(row.run_id);
    bin.rows_read = Number(row.rows_read);
    bin.encoding = sanitizeText(String(row.encoding));
  }
  // The merge records imports in meta.files order, the tie-breaker for fileRanks.
  const ranks = new Map([...sources].map(([name, bin]) => [name, fileRanks([...bin.files.keys()])]));
  for (const row of db.prepare(`
    SELECT cs.source, cs.files, cs.raw_fields, c.email_status, c.flags,
      NOT EXISTS (SELECT 1 FROM contact_sources other WHERE other.contact_id = cs.contact_id AND other.source <> cs.source) AS only_source
    FROM contact_sources cs JOIN contacts c ON c.id = cs.contact_id ORDER BY cs.source, cs.contact_id`).iterate()) {
    const fields = jsonObject(row.raw_fields);
    delete fields[MERGED_ROWS_KEY];
    delete fields[MERGED_ROWS_OMITTED_KEY];
    const flags = new Set(jsonStrings(row.flags));
    const status = String(row.email_status);
    const bin = source(row.source);
    bin.represented_contacts++;
    addFields(bin, fields);
    addClassification(bin, status, flags);

    const names = [...new Set(jsonStrings(row.files))];
    const fileRank = ranks.get(String(row.source));
    let representative: FileBucket | undefined;
    let newest = -1;
    for (const name of names) {
      const entry = fileRank?.size ? bin.files.get(name) : file(row.source, name);
      if (!entry) continue;
      entry.represented_contacts++;
      const rank = fileRank?.get(name) ?? -1;
      if (names.length === 1 || rank > newest) {
        representative = entry;
        newest = rank;
      }
    }
    // Assign fields when the contact has one file or the full file order is available.
    if (representative && (names.length === 1 || names.every((name) => fileRank?.has(name)))) {
      addFields(representative, fields);
      // The merged contact status/flags can combine values from several sources or files.
      if (names.length === 1 && row.only_source === 1) addClassification(representative, status, flags);
    }
  }
  for (const row of db.prepare(`
    SELECT source, file, run_id, reason, count(*) AS count FROM rejected_rows
    GROUP BY source, file, run_id, reason`).iterate()) {
    const bin = sources.get(String(row.source));
    const entry = bin?.files.get(String(row.file));
    if (bin && entry && entry.runId === row.run_id) {
      increment(bin.reject_reasons, String(row.reason), Number(row.count));
      increment(entry.reject_reasons, String(row.reason), Number(row.count));
    }
  }
  return {
    note: 'Each source uses its latest imported file batch. File null rates use only representatives from that file (field_contacts). File statuses and flags count contacts whose recorded membership is limited to that source and file.',
    sources: Array.from(sources, ([name, bin]) => {
      const files = Array.from(bin.files, ([file, entry]) => ({
        file: fileAlias(name, file), encoding: entry.encoding, rows_read: entry.rows_read, ...describe(entry),
      }));
      return {
        source: sanitizeText(name),
        encodings: [...new Set(files.flatMap((entry) => entry.encoding === null ? [] : [entry.encoding]))].sort(),
        rows_read: files.length > 0 && files.every((entry) => entry.rows_read !== null)
          ? files.reduce((sum, entry) => sum + (entry.rows_read ?? 0), 0) : null,
        ...describe(bin), files,
      };
    }),
  };
}

const ident = (column: string) => `"${column.replaceAll('"', '""')}"`;

export function writeMaskedCopy(
  layout: WorkspaceLayout, migrationsDir: string, opts: { key: string; keepDomain: boolean; shape: boolean },
) {
  if (!opts.key) throw new Error('A non-empty MASK_HMAC_KEY is required');
  const pseudonym = (email: string) => hmacLocalPart(email, opts.key, { keepDomain: opts.keepDomain });
  const dir = requireOutputDir(layout.workspace, layout.masked);
  const temp = fs.mkdtempSync(path.join(dir, '.mask-'));
  const dbTemp = path.join(temp, 'copy.sqlite');
  let keepTemp = false;
  let shape: ReturnType<typeof buildShape> | undefined;
  const rows: Record<string, number> = {};
  try {
    fs.writeFileSync(dbTemp, '', { flag: 'wx', mode: 0o600 });
    const source = openDb(layout.dbPath, { readonly: true });
    try {
      const target = openDb(dbTemp);
      try {
        source.exec('BEGIN');
        const versions = migrate(target, migrationsDir);
        const applied = source.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version);
        if (JSON.stringify(versions) !== JSON.stringify(applied)) {
          throw new Error('The source schema does not match the current migrations; migrate the main database first.');
        }
        const tables = Object.keys(COLUMNS) as Table[];
        const tableNames = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name")
          .all().map((r) => r.name);
        if ([source, target].some((db) => JSON.stringify(tableNames(db)) !== JSON.stringify([...tables].sort()))) {
          throw new Error('The masked copy does not support all tables in this schema.');
        }
        const fileAlias = sourceFileAliases(source);
        const updateVersion = target.prepare('UPDATE schema_migrations SET applied_at = ? WHERE version = ?');
        target.exec('BEGIN');
        for (const table of tables) {
          const read = source.prepare(`SELECT * FROM ${table} ORDER BY rowid`);
          read.setReadBigInts(true);
          const fields = read.columns().map((c) => c.name);
          if (fields.join(' ') !== COLUMNS[table] ||
              target.prepare(`SELECT * FROM ${table}`).columns().map((c) => c.name).join(' ') !== COLUMNS[table]) {
            throw new Error(`Unclassified fields in the masked copy schema for ${table}.`);
          }
          const insert = target.prepare(`INSERT INTO ${table} (${fields.map(ident).join(',')}) VALUES (${fields.map(() => '?').join(',')})`);
          let count = 0;
          for (const row of read.iterate()) {
            if (table === 'schema_migrations') {
              updateVersion.run(sanitizeText(String(row.applied_at)), row.version ?? null);
            } else {
              const masked = maskedCopyRow(table, row, pseudonym, opts.keepDomain, fileAlias);
              insert.run(...fields.map((key) => masked[key] ?? null));
            }
            count++;
          }
          rows[table] = count;
        }
        if (opts.shape) shape = buildShape(source, fileAlias);
        target.exec('COMMIT');
        source.exec('COMMIT');
      } finally {
        target.close();
      }
    } finally {
      source.close();
    }
    const masked_db = path.join(dir, 'mail-list-masked.sqlite');
    const shapePath = path.join(dir, 'shape.json');
    const shapeTemp = path.join(temp, 'shape.json');
    if (shape) fs.writeFileSync(shapeTemp, `${JSON.stringify(shape, null, 2)}\n`, { flag: 'wx', mode: 0o600 });

    // Keep the old inode until the second publication succeeds. Preserve an existing symlink
    // itself so rollback can restore it without touching its target.
    const previous = path.join(temp, 'previous.sqlite');
    const oldDb = fs.lstatSync(masked_db, { throwIfNoEntry: false });
    if (oldDb?.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(masked_db), previous);
    else if (oldDb) fs.linkSync(masked_db, previous);
    fs.renameSync(dbTemp, masked_db);
    try {
      if (shape) fs.renameSync(shapeTemp, shapePath);
      else fs.rmSync(shapePath, { force: true });
    } catch (err) {
      try {
        if (oldDb) fs.renameSync(previous, masked_db);
        else fs.unlinkSync(masked_db);
      } catch (restoreError) {
        keepTemp = oldDb !== undefined;
        const recovery = keepTemp ? ` The previous database is saved at ${previous}.` : '';
        throw new Error(`Could not restore the masked output after publication failed.${recovery}`,
          { cause: new AggregateError([err, restoreError]) });
      }
      throw err;
    }
    return { masked_db, shape_file: shape ? shapePath : null, keep_domain: opts.keepDomain, rows };
  } finally {
    if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true });
  }
}
