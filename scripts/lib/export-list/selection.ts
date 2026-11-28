import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { normalizeEmailCell } from '../email/normalize.ts';
import { PreconditionError } from '../errors.ts';
import { normalizeOverrideEmail } from '../merge.ts';
import { loadOverrides } from '../overrides.ts';
import { LIST_VIEWS } from '../query.ts';
import { checkOverrides } from '../send/campaign.ts';
import { makeExcludeMatcher } from '../stage.ts';
import type { EmailStatus } from '../types.ts';
import type { ExportConsent, ExportSpec } from './spec.ts';

export interface ExportRow {
  email: string;
  name: string | null;
  locale: string | null;
  email_status: EmailStatus;
  first_seen_at: string | null;
  last_seen_at: string | null;
  consent: ExportConsent;
  sources: string[];
  tags: string[];
}

type QueryRow = Omit<ExportRow, 'sources' | 'tags'> & { sources: string; tags: string };

const ACTIVITY = `COALESCE((SELECT MAX(COALESCE(last_seen_at, first_seen_at)) FROM contact_sources WHERE contact_id = c.id),
  c.first_seen_at)`;
const CONSENT = `CASE WHEN EXISTS (SELECT 1 FROM consents k WHERE k.contact_id = c.id AND k.status = 'granted')
  THEN 'granted' ELSE 'unknown' END`;

export function overrideFreshness(db: DatabaseSync, workspace: string): boolean {
  try {
    checkOverrides(db, workspace);
    return false;
  } catch (error) {
    if (error instanceof PreconditionError && error.message === 'Overrides changed after the last successful merge.') return true;
    throw error;
  }
}

/** Account for fresh blocks during a stale export. Only a merge can apply unblocks or add contacts. */
export function pendingBlocks(dir: string): (email: string) => boolean {
  for (const name of ['exclude.yaml', 'suppressions.yaml', 'consents.yaml', 'typo-decisions.yaml', 'tags.yaml']) {
    const file = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
    if (file && !file.isFile()) {
      throw new PreconditionError('Restore the override files as regular files before exporting a list.');
    }
  }
  const overrides = loadOverrides(dir);
  const excluded = makeExcludeMatcher(overrides);
  const denied = new Map(overrides.consents.map(({ email, source, status }) => [
    JSON.stringify([normalizeOverrideEmail(email), source]), { email: normalizeOverrideEmail(email), status },
  ]));
  const blocked = new Set(overrides.suppressions.map(({ email }) => normalizeOverrideEmail(email)));
  for (const { email, status } of denied.values()) if (status === 'denied') blocked.add(email);
  const isBlocked = (email: string) => blocked.has(email) || excluded(email);

  // Carry a new block across accepted typo corrections, as the merge does.
  const corrections = new Map(overrides.typo.map((entry) => [entry.email, entry]));
  for (const { email, action, suggested } of corrections.values()) {
    if (action !== 'accept' || !isBlocked(email)) continue;
    const original = normalizeEmailCell(email)[0];
    if (original?.status !== 'typo_suspect') continue;
    const corrected = normalizeEmailCell(suggested ?? original.suggestion)[0]?.email;
    if (corrected) blocked.add(corrected);
  }
  return isBlocked;
}

export function* selectRows(db: DatabaseSync, spec: ExportSpec, block?: (email: string) => boolean): Generator<ExportRow> {
  const terms = ['EXISTS (SELECT 1 FROM contact_sources cs WHERE cs.contact_id = c.id)'];
  const args: SQLInputValue[] = [];
  function add(sql: string, ...values: SQLInputValue[]): void {
    terms.push(sql);
    args.push(...values);
  }
  function any(values: string[] | undefined, column: string, match: (predicate: string) => string): void {
    if (!values?.length) return;
    add(match(`${column} IN (${values.map(() => '?').join(', ')})`), ...values);
  }
  const tagMatch = (predicate: string) => `EXISTS (SELECT 1 FROM contact_tags ct WHERE ct.contact_id = c.id AND ${predicate})`;
  const sourceMatch = (predicate: string) => `EXISTS (SELECT 1 FROM contact_sources cs WHERE cs.contact_id = c.id AND ${predicate})`;
  any(spec.tag, 'ct.tag', tagMatch);
  any(spec.exclude_tag, 'ct.tag', (predicate) => `NOT ${tagMatch(predicate)}`);
  for (const tag of spec.all_tags ?? []) any([tag], 'ct.tag', tagMatch);
  any(spec.source, 'cs.source', sourceMatch);
  any(spec.exclude_source, 'cs.source', (predicate) => `NOT ${sourceMatch(predicate)}`);
  any(spec.kind, 's.kind', (predicate) => `EXISTS (SELECT 1 FROM contact_sources cs JOIN sources s ON s.name = cs.source
    WHERE cs.contact_id = c.id AND ${predicate})`);
  any(spec.domain, 'c.email_domain', (predicate) => predicate);
  any(spec.exclude_domain, 'c.email_domain', (predicate) => `NOT (${predicate})`);
  any(spec.locale, 'lower(trim(c.locale))', (predicate) => predicate);
  if (!spec.include_typo_suspects) add("c.email_status <> 'typo_suspect'");
  if (spec.no_role) add(`c.email_status <> 'role' AND NOT EXISTS (SELECT 1 FROM json_each(c.flags) WHERE value = 'role_address')`);
  if (spec.has_name) add("trim(c.name, char(9, 10, 11, 12, 13, 32)) <> ''");
  if (spec.consent) add(`(${CONSENT}) = ?`, spec.consent);
  if (spec.active_since) add(`julianday(${ACTIVITY}) >= julianday(?)`, spec.active_since);
  if (spec.active_before) add(`julianday(${ACTIVITY}) < julianday(?)`, spec.active_before);
  if (spec.first_seen_since) add('julianday(c.first_seen_at) >= julianday(?)', spec.first_seen_since);
  if (spec.first_seen_before) add('julianday(c.first_seen_at) < julianday(?)', spec.first_seen_before);
  if (block) {
    db.function('export_list_blocked', { deterministic: true }, (email) => Number(block(String(email))));
    add('export_list_blocked(c.email) = 0');
  }

  let order = 'c.email COLLATE BINARY';
  const seed = spec.seed;
  if (seed !== undefined) {
    db.function('export_list_rank', { deterministic: true }, (email) =>
      createHash('sha256').update(JSON.stringify([seed, email])).digest());
    order = `export_list_rank(c.email), ${order}`;
  }
  const limit = Math.min(spec.limit ?? Infinity, spec.sample ?? Infinity);
  if (Number.isFinite(limit)) args.push(limit);

  const query = db.prepare(`
    SELECT c.email, c.name, c.locale, c.email_status, c.first_seen_at, ${ACTIVITY} AS last_seen_at, ${CONSENT} AS consent,
      (SELECT json_group_array(source) FROM (SELECT source FROM contact_sources WHERE contact_id = c.id ORDER BY source)) AS sources,
      COALESCE(t.tags, '[]') AS tags
    FROM ${LIST_VIEWS[spec.list]} c LEFT JOIN v_contact_tags t ON t.contact_id = c.id
    WHERE ${terms.join(' AND ')}
    ORDER BY ${order}${Number.isFinite(limit) ? ' LIMIT ?' : ''}`);
  for (const { sources, tags, ...row } of query.iterate(...args) as Iterable<QueryRow>) {
    yield { ...row, sources: JSON.parse(sources), tags: JSON.parse(tags) };
  }
}

export function mergeRunId(db: DatabaseSync): string | null {
  const row = db.prepare(`SELECT id FROM runs WHERE command = 'clean-and-merge' AND status = 'ok'
    ORDER BY started_at DESC, rowid DESC LIMIT 1`).get();
  return typeof row?.id === 'string' ? row.id : null;
}
