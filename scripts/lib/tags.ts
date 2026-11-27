// Contact tags (D37). Pure: parse rules from meta.md / overrides/tags.yaml and evaluate them.
// Source rules look at the original columns (raw_fields) of every staged row of an address in a source,
// so all user ids of one address count (D36), not only the representative. Derived rules combine tags
// and source membership. Messages name columns and rules, never cell values (they may be personal).

import type { DerivedTagRule, SourceKind, SourceTagRule, TagTest } from './types.ts';
import { TAG_RE } from './types.ts';
import { parseDate } from './read/dates.ts';

const KINDS: readonly SourceKind[] = ['product', 'event', 'other'];
const SOURCE_KEYS = ['tag', 'field', 'equals', 'not_equals', 'nonempty', 'gt', 'gte', 'lt', 'lte', 'within_days', 'map'];
const TEST_KEYS = ['equals', 'not_equals', 'nonempty', 'gt', 'gte', 'lt', 'lte', 'within_days'];
const DERIVED_KEYS = ['tag', 'any_tags', 'all_tags', 'none_tags', 'any_sources', 'all_sources', 'min_sources', 'kind', 'none_kinds', 'note'];
const TEMPLATE = '{value}';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Comparison form of a cell or rule value: NFKC, trimmed, lowercased. */
export function tagToken(v: unknown): string {
  return String(v ?? '').normalize('NFKC').trim().toLowerCase();
}

function checkTag(tag: unknown, where: string, errors: string[], template: boolean): string | null {
  if (typeof tag !== 'string' || tag.trim() === '') { errors.push(`${where}.tag: required`); return null; }
  const t = tag.trim();
  const sample = template ? t.replaceAll(TEMPLATE, 'x') : t;
  if (!TAG_RE.test(sample)) {
    errors.push(`${where}.tag: "${t}" must start with a letter or digit and use only letters, digits and : . _ - (at most 64)`);
    return null;
  }
  return t;
}

function stringList(v: unknown, where: string, errors: string[]): string[] | null {
  const list = Array.isArray(v) ? v : [v];
  if (list.length === 0 || list.some((x) => x === null || x === undefined || typeof x === 'object')) {
    errors.push(`${where}: expected a value or a list of values`);
    return null;
  }
  return list.map((x) => String(x));
}

function parseTest(e: Record<string, unknown>, where: string, errors: string[]): TagTest | undefined | null {
  const given = TEST_KEYS.filter((k) => e[k] !== undefined && e[k] !== null);
  if (given.length === 0) return undefined;
  if (given.length > 1) { errors.push(`${where}: use one test, got ${given.join(', ')}`); return null; }
  const k = given[0] as string;
  const v = e[k];
  if (k === 'equals' || k === 'not_equals') {
    const values = stringList(v, `${where}.${k}`, errors);
    return values === null ? null : { op: k, values };
  }
  if (k === 'nonempty') {
    if (v !== true) { errors.push(`${where}.nonempty: must be true`); return null; }
    return { op: 'nonempty' };
  }
  if (k === 'within_days') {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) { errors.push(`${where}.within_days: must be a whole number >= 1`); return null; }
    return { op: 'within_days', days: v };
  }
  if (typeof v !== 'number' || !Number.isFinite(v)) { errors.push(`${where}.${k}: must be a number`); return null; }
  return { op: k as 'gt' | 'gte' | 'lt' | 'lte', number: v };
}

/** meta.md `tags:` → rules. Errors and warnings name keys and positions only. */
export function parseSourceTagRules(raw: unknown, errors: string[], warnings: string[]): SourceTagRule[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) { errors.push('tags: expected a list of { tag, field, <test> }'); return []; }
  const rules: SourceTagRule[] = [];
  const seen = new Set<string>();
  raw.forEach((e: unknown, i: number) => {
    const where = `tags[${i}]`;
    if (!isObj(e)) { errors.push(`${where}: expected a mapping`); return; }
    for (const k of Object.keys(e)) if (!SOURCE_KEYS.includes(k)) warnings.push(`meta.md: unknown key "${where}.${k}" ignored`);
    const template = typeof e.tag === 'string' && e.tag.includes(TEMPLATE);
    const tag = checkTag(e.tag, where, errors, template);
    if (typeof e.field !== 'string' || e.field.trim() === '') errors.push(`${where}.field: required (an original column name)`);
    const test = parseTest(e, where, errors);
    let map: Record<string, string> | undefined;
    if (e.map !== undefined && e.map !== null) {
      if (!isObj(e.map) || Object.keys(e.map).length === 0) errors.push(`${where}.map: expected a mapping of cell value → tag text`);
      else {
        map = {};
        for (const [from, to] of Object.entries(e.map)) {
          const out = typeof to === 'string' || typeof to === 'number' ? String(to).trim() : '';
          if (out === '' || (tag !== null && !TAG_RE.test(tag.replaceAll(TEMPLATE, out)))) {
            errors.push(`${where}.map: entry ${Object.keys(map).length + 1} must map to text that makes a valid tag`);
            continue;
          }
          const key = tagToken(from);
          if (key in map) { errors.push(`${where}.map: entry ${Object.keys(map).length + 1} repeats a value`); continue; }
          map[key] = out;
        }
      }
    }
    if (template && map === undefined) errors.push(`${where}: a tag with ${TEMPLATE} needs a map (cell values are never used as tag names directly)`);
    if (!template && map !== undefined) errors.push(`${where}: map is only used with a ${TEMPLATE} tag`);
    if (tag === null || typeof e.field !== 'string' || test === null) return;
    const key = `${tag}|${e.field}`;
    if (seen.has(key)) warnings.push(`meta.md: ${where} repeats tag "${tag}" on the same column`);
    seen.add(key);
    const rule: SourceTagRule = { tag, field: e.field, origin: `meta.md ${where}` };
    if (test) rule.test = test;
    if (map) rule.map = map;
    rules.push(rule);
  });
  return rules;
}

/** overrides/tags.yaml (a list) → derived rules. */
export function parseDerivedTagRules(raw: unknown, errors: string[]): DerivedTagRule[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) { errors.push('tags.yaml: expected a list of entries at the top level'); return []; }
  const rules: DerivedTagRule[] = [];
  raw.forEach((e: unknown, i: number) => {
    const where = `tags.yaml entry ${i + 1}`;
    if (!isObj(e)) { errors.push(`${where}: must be a mapping`); return; }
    for (const k of Object.keys(e)) if (!DERIVED_KEYS.includes(k)) errors.push(`${where}: unknown key "${k}"`);
    const tag = checkTag(e.tag, where, errors, false);
    const rule: DerivedTagRule = { tag: tag ?? '', origin: `tags.yaml[${i + 1}]` };
    let conditions = 0;
    for (const k of ['any_tags', 'all_tags', 'none_tags', 'any_sources', 'all_sources'] as const) {
      if (e[k] === undefined || e[k] === null) continue;
      const list = stringList(e[k], `${where}.${k}`, errors);
      if (list) { rule[k] = list.map((x) => x.trim()); conditions++; }
    }
    if (e.min_sources !== undefined && e.min_sources !== null) {
      if (typeof e.min_sources !== 'number' || !Number.isInteger(e.min_sources) || e.min_sources < 1) errors.push(`${where}.min_sources: must be a whole number >= 1`);
      else { rule.min_sources = e.min_sources; conditions++; }
    }
    if (e.kind !== undefined && e.kind !== null) {
      if (!KINDS.includes(e.kind as SourceKind)) errors.push(`${where}.kind: must be one of ${KINDS.join(', ')}`);
      else if (rule.min_sources === undefined) errors.push(`${where}.kind: only used together with min_sources`);
      else rule.kind = e.kind as SourceKind;
    }
    if (e.none_kinds !== undefined && e.none_kinds !== null) {
      const list = stringList(e.none_kinds, `${where}.none_kinds`, errors);
      if (list && list.some((k) => !KINDS.includes(k.trim() as SourceKind))) errors.push(`${where}.none_kinds: each must be one of ${KINDS.join(', ')}`);
      else if (list) { rule.none_kinds = list.map((k) => k.trim() as SourceKind); conditions++; }
    }
    if (conditions === 0) errors.push(`${where}: needs at least one of any_tags, all_tags, none_tags, any_sources, all_sources, min_sources, none_kinds`);
    if (tag !== null) rules.push(rule);
  });
  return rules;
}

function num(v: string): number | null {
  const t = v.replace(/[,\s¥￥$€]/g, '');
  if (t === '' || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t)) return null;
  return Number(t);
}

function passes(test: TagTest | undefined, cell: string, nowIso: string): boolean {
  const token = tagToken(cell);
  if (!test || test.op === 'nonempty') return token !== '';
  switch (test.op) {
    case 'equals': return test.values.some((v) => tagToken(v) === token);
    case 'not_equals': return token !== '' && !test.values.some((v) => tagToken(v) === token);
    case 'within_days': {
      const d = parseDate(cell);
      if (d === null) return false;
      const ms = Date.parse(`${d.slice(0, 10)}T00:00:00Z`);
      const now = Date.parse(nowIso);
      return Number.isFinite(ms) && ms <= now && now - ms <= test.days * 86_400_000;
    }
    default: {
      const n = num(cell);
      if (n === null) return false;
      return test.op === 'gt' ? n > test.number : test.op === 'gte' ? n >= test.number : test.op === 'lt' ? n < test.number : n <= test.number;
    }
  }
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  return typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v);
}

export interface SourceTagResult {
  /** tag → origin of the first rule that produced it. */
  tags: Map<string, string>;
  /** Rule origins whose template met a value missing from its map (count of rows). */
  unmapped: Map<string, number>;
}

/** Tags for one address in one source: a rule matches when any of the rows passes. */
export function evaluateSourceTags(rules: SourceTagRule[], rows: Array<Record<string, unknown>>, nowIso: string): SourceTagResult {
  const tags = new Map<string, string>();
  const unmapped = new Map<string, number>();
  for (const rule of rules) {
    for (const row of rows) {
      if (!(rule.field in row)) continue;
      const cell = cellText(row[rule.field]);
      if (!rule.map) {
        if (passes(rule.test, cell, nowIso) && !tags.has(rule.tag)) tags.set(rule.tag, rule.origin);
        continue;
      }
      if (tagToken(cell) === '' || (rule.test && !passes(rule.test, cell, nowIso))) continue;
      const out = rule.map[tagToken(cell)];
      if (out === undefined) { unmapped.set(rule.origin, (unmapped.get(rule.origin) ?? 0) + 1); continue; }
      const tag = rule.tag.replaceAll(TEMPLATE, out);
      if (!tags.has(tag)) tags.set(tag, rule.origin);
    }
  }
  return { tags, unmapped };
}

/** Derived tags for one contact, in rule order; a later rule sees the tags of earlier ones. */
export function evaluateDerivedTags(
  rules: DerivedTagRule[], have: Set<string>, sources: Array<{ source: string; kind: string }>,
): Map<string, string> {
  const out = new Map<string, string>();
  const all = new Set(have);
  const names = new Set(sources.map((s) => s.source));
  for (const r of rules) {
    if (r.any_tags && !r.any_tags.some((t) => all.has(t))) continue;
    if (r.all_tags && !r.all_tags.every((t) => all.has(t))) continue;
    if (r.none_tags && r.none_tags.some((t) => all.has(t))) continue;
    if (r.any_sources && !r.any_sources.some((s) => names.has(s))) continue;
    if (r.all_sources && !r.all_sources.every((s) => names.has(s))) continue;
    if (r.none_kinds && sources.some((s) => (r.none_kinds as string[]).includes(s.kind))) continue;
    if (r.min_sources !== undefined && sources.filter((s) => r.kind === undefined || s.kind === r.kind).length < r.min_sources) continue;
    if (!out.has(r.tag)) out.set(r.tag, r.origin);
    all.add(r.tag);
  }
  return out;
}
