import fs from 'node:fs';
import { parseCliArgs } from '../cli.ts';
import { parseList } from '../query.ts';
import { parseYamlSafe } from '../sanitize.ts';
import type { ProviderList, SourceKind } from '../types.ts';

const REPEATABLE = ['tag', 'all_tags', 'exclude_tag', 'source', 'exclude_source', 'kind', 'domain', 'exclude_domain', 'locale'] as const;
const DATES = ['active_since', 'active_before', 'first_seen_since', 'first_seen_before'] as const;
const BOOLEANS = ['include_typo_suspects', 'no_role', 'has_name', 'bom'] as const;
const STRINGS = ['list', ...DATES, 'consent', 'limit', 'sample', 'seed', 'format', 'fields', 'name'] as const;
const KEYS = new Set<string>([...REPEATABLE, ...BOOLEANS, ...STRINGS]);
const FIELDS = ['email', 'name', 'locale', 'email_status', 'sources', 'tags', 'first_seen_at', 'last_seen_at', 'consent'] as const;
const FORMATS = ['csv', 'json', 'jsonl'] as const;
const KINDS = ['product', 'event', 'other'] as const;

type Repeatable = (typeof REPEATABLE)[number];
export type Field = (typeof FIELDS)[number];
export type ExportConsent = 'granted' | 'unknown';

export interface ExportSpec extends Partial<Record<Exclude<Repeatable, 'kind'>, string[]>>, Partial<Record<(typeof DATES)[number], string>> {
  list: ProviderList;
  kind?: SourceKind[];
  include_typo_suspects: boolean;
  no_role: boolean;
  has_name: boolean;
  consent?: ExportConsent;
  limit?: number;
  sample?: number;
  seed?: string;
  format: (typeof FORMATS)[number];
  fields: Field[];
  name: string;
  bom: boolean;
}

const flag = (key: string) => `--${key.replaceAll('_', '-')}`;

function readSpec(file: string): Record<string, unknown> {
  const parsed = parseYamlSafe(fs.readFileSync(file, 'utf8'));
  const issues = [...parsed.errors, ...parsed.warnings];
  if (issues.length) throw new Error(`Filter spec YAML is invalid (${issues.join('; ')}).`);
  if (parsed.value === null) return {};
  if (typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    throw new Error('Filter spec must be a YAML mapping.');
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.value)) {
    const canonical = key.replaceAll('-', '_');
    if (!KEYS.has(canonical)) throw new Error('Unknown filter spec key. Use option names with underscores or hyphens.');
    if (Object.hasOwn(result, canonical)) throw new Error(`Duplicate filter spec key for ${flag(canonical)}.`);
    result[canonical] = value;
  }
  return result;
}

function nonempty(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.normalize('NFKC').includes('@')) {
    throw new Error(`${flag(key)} requires non-empty text without an email address.`);
  }
  return value.trim();
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], key: string): T {
  const match = allowed.find((item) => item === value);
  if (match === undefined) throw new Error(`${flag(key)} must be one of ${allowed.join(', ')}.`);
  return match;
}

function choices(value: unknown, key: string): string[] {
  return [...new Set((Array.isArray(value) ? value : [value]).map((item) => nonempty(item, key)))];
}

function positiveInteger(value: unknown, key: string): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${flag(key)} must be a positive safe integer.`);
  }
  return number;
}

function dateBound(value: unknown, key: string): string {
  const input = nonempty(value, key);
  const iso = /^(\d{4}-\d{2}-\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(input);
  if (iso) {
    const day = new Date(`${iso[1]}T00:00:00Z`);
    const date = new Date(input.includes('T') && iso[2] === undefined ? `${input}Z` : input);
    if (Number.isFinite(day.getTime()) && day.toISOString().startsWith(`${iso[1]}T`) && Number.isFinite(date.getTime())) {
      return date.toISOString();
    }
  }
  throw new Error(`${flag(key)} must be an ISO calendar date or timestamp.`);
}

function validate(raw: Record<string, unknown>): ExportSpec {
  const spec: ExportSpec = {
    list: parseList(raw.list), format: 'csv', fields: ['email', 'name'], name: 'selection',
    include_typo_suspects: false, no_role: false, has_name: false, bom: false,
  };
  for (const key of BOOLEANS) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new Error(`${flag(key)} must be a boolean.`);
    spec[key] = value;
  }
  for (const key of REPEATABLE) {
    if (raw[key] === undefined) continue;
    const items = choices(raw[key], key);
    if (key === 'kind') spec.kind = items.map((item) => oneOf(item, KINDS, key));
    else if (key === 'domain' || key === 'exclude_domain') {
      const domains = items.map((item) => item.toLowerCase());
      if (domains.some((domain) => !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(domain))) {
        throw new Error(`${flag(key)} requires an exact email domain.`);
      }
      spec[key] = [...new Set(domains)];
    } else spec[key] = key === 'locale' ? [...new Set(items.map((item) => item.toLowerCase()))] : items;
  }
  for (const key of DATES) if (raw[key] !== undefined) spec[key] = dateBound(raw[key], key);
  if (raw.consent !== undefined) spec.consent = oneOf(raw.consent, ['granted', 'unknown'] as const, 'consent');
  if (raw.limit !== undefined) spec.limit = positiveInteger(raw.limit, 'limit');
  if (raw.sample !== undefined) spec.sample = positiveInteger(raw.sample, 'sample');
  if (raw.seed !== undefined) spec.seed = nonempty(Number.isSafeInteger(raw.seed) ? String(raw.seed) : raw.seed, 'seed');
  if (raw.format !== undefined) spec.format = oneOf(raw.format, FORMATS, 'format');
  if (raw.fields !== undefined) {
    const fields = typeof raw.fields === 'string' ? raw.fields.split(',') : raw.fields;
    spec.fields = choices(fields, 'fields').map((field) => oneOf(field, FIELDS, 'fields'));
    if (!spec.fields.length) throw new Error('--fields requires at least one field.');
  }
  if (raw.name !== undefined) spec.name = nonempty(raw.name, 'name');
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(spec.name)) {
    throw new Error('--name must be 1 to 64 ASCII letters, digits, underscores or hyphens and start with a letter or digit.');
  }
  if (spec.include_typo_suspects && spec.list !== 'not_blocked') {
    throw new Error('--include-typo-suspects requires --list not_blocked.');
  }
  if ((spec.sample === undefined) !== (spec.seed === undefined)) throw new Error('--sample and --seed must be used together.');
  if (spec.bom && spec.format !== 'csv') throw new Error('--bom is only supported with --format csv.');
  return spec;
}

export function parseExportListArgs(argv: string[]) {
  const { values, positionals } = parseCliArgs(argv, {
    ...Object.fromEntries(REPEATABLE.map((key) => [flag(key).slice(2), { type: 'string', multiple: true } as const])),
    ...Object.fromEntries(STRINGS.map((key) => [flag(key).slice(2), { type: 'string' } as const])),
    ...Object.fromEntries(BOOLEANS.map((key) => [flag(key).slice(2), { type: 'boolean' } as const])),
    spec: { type: 'string' }, 'dry-run': { type: 'boolean' },
  });
  if (positionals.length) throw new Error('Unexpected positional arguments.');
  const raw = typeof values.spec === 'string' ? readSpec(values.spec) : {};
  for (const key of KEYS) {
    const value = values[flag(key).slice(2)];
    if (value !== undefined) raw[key] = value;
  }
  return {
    workspace: values.workspace as string | undefined, json: values.json === true,
    dryRun: values['dry-run'] === true, spec: validate(raw),
  };
}
