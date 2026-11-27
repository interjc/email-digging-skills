import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateDerivedTags, evaluateSourceTags, parseDerivedTagRules, parseSourceTagRules } from './tags.ts';

const NOW = '2026-11-27T00:00:00.000Z';

function rules(raw: unknown) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const r = parseSourceTagRules(raw, errors, warnings);
  return { r, errors, warnings };
}

test('source tag rules: every test kind, any row of the address can match', () => {
  const { r, errors } = rules([
    { tag: 'paid', field: 'Paid Orders', gt: 0 },
    { tag: 'delivered', field: 'Delivered', equals: 'yes' },
    { tag: 'not-free', field: 'Plan', not_equals: ['Free'] },
    { tag: 'has-key', field: 'Key' },
    { tag: 'recent', field: 'Last Used', within_days: 30 },
    { tag: 'big', field: 'Amount', gte: 1000 },
  ]);
  assert.deepEqual(errors, []);
  const rows = [
    { 'Paid Orders': '0', Delivered: 'No', Plan: 'free', Key: '', 'Last Used': '2026-11-20', Amount: '1,200' },
    { 'Paid Orders': '2', Delivered: 'ＹＥＳ', Plan: ' Free ', Key: '', 'Last Used': '2025-01-01', Amount: '' },
  ];
  const { tags } = evaluateSourceTags(r, rows, NOW);
  assert.deepEqual([...tags.keys()].sort(), ['big', 'delivered', 'paid', 'recent']);
  assert.equal(tags.get('paid'), 'meta.md tags[0]');
  // A row whose plan is not free (on another user id of the same address) adds not-free.
  const more = evaluateSourceTags(r, [...rows, { Plan: 'Pro' }], NOW);
  assert.ok(more.tags.has('not-free'));
  // A missing column never matches; a date in the future does not count as recent.
  assert.equal(evaluateSourceTags(r, [{ 'Last Used': '2027-01-01' }], NOW).tags.size, 0);
});

test('source tag rules: {value} templates need a map; unmapped values give no tag and are counted', () => {
  const { r, errors } = rules([{ tag: 'course:{value}', field: 'membership', map: { 免费: 'free', 'Web 一次买断': 'web' } }]);
  assert.deepEqual(errors, []);
  const res = evaluateSourceTags(r, [{ membership: '免费' }, { membership: 'web 一次买断' }, { membership: 'Unknown plan' }, { membership: '' }], NOW);
  assert.deepEqual([...res.tags.keys()].sort(), ['course:free', 'course:web']);
  assert.equal(res.unmapped.get('meta.md tags[0]'), 1);

  assert.ok(rules([{ tag: 'course:{value}', field: 'membership' }]).errors.some((e) => e.includes('needs a map')));
  assert.ok(rules([{ tag: 'paid', field: 'x', map: { a: 'b' } }]).errors.some((e) => e.includes('only used with')));
  assert.ok(rules([{ tag: 'c:{value}', field: 'x', map: { a: 'has space' } }]).errors.some((e) => e.includes('valid tag')));
});

test('source tag rules: validation messages never echo cell values; bad names and tests are refused', () => {
  const { errors, warnings } = rules([
    { tag: 'bad tag', field: 'x' },
    { tag: 'ok', field: '' },
    { tag: 'two', field: 'x', gt: 1, equals: 'a' },
    { tag: 'n', field: 'x', gt: 'five' },
    { tag: 'd', field: 'x', within_days: 0 },
    { tag: 'e', field: 'x', nonempty: false },
    { tag: 'w', field: 'x', colour: 'red' },
  ]);
  assert.equal(errors.length, 6);
  assert.ok(warnings.some((w) => w.includes('tags[6].colour')));
  assert.ok(rules('nope').errors[0]?.startsWith('tags: expected a list'));
  assert.deepEqual(rules(undefined).r, []);
  // Tag names may use other scripts.
  assert.deepEqual(rules([{ tag: '付费用户', field: 'x' }]).errors, []);
});

test('derived tag rules: conditions combine with AND, later rules see earlier ones', () => {
  const errors: string[] = [];
  const r = parseDerivedTagRules([
    { tag: 'paid-any', any_tags: ['course:paid', 'app:paid'] },
    { tag: 'free-only', all_tags: ['course:free'], none_tags: ['paid-any'] },
    { tag: 'both', all_sources: ['src-a', 'src-b'] },
    { tag: 'events-2', min_sources: 2, kind: 'event' },
    { tag: 'vip', any_tags: 'paid-any', any_sources: 'src-a' },
    { tag: 'event-only', min_sources: 1, kind: 'event', none_kinds: ['product', 'other'] },
  ], errors);
  assert.deepEqual(errors, []);
  const srcs = [{ source: 'src-a', kind: 'product' }, { source: 'ev-1', kind: 'event' }, { source: 'ev-2', kind: 'event' }];
  const a = evaluateDerivedTags(r, new Set(['app:paid', 'course:free']), srcs);
  assert.deepEqual([...a.keys()], ['paid-any', 'events-2', 'vip']);
  assert.equal(a.get('vip'), 'tags.yaml[5]');
  const b = evaluateDerivedTags(r, new Set(['course:free']), [...srcs, { source: 'src-b', kind: 'product' }]);
  assert.deepEqual([...b.keys()], ['free-only', 'both', 'events-2']);
  // Only event sources → event-only; a product source anywhere rules it out.
  const c = evaluateDerivedTags(r, new Set(), [{ source: 'ev-1', kind: 'event' }]);
  assert.deepEqual([...c.keys()], ['event-only']);

  const bad: string[] = [];
  parseDerivedTagRules([{ tag: 'x' }, { tag: 'y', kind: 'event', any_tags: 'a' }, { tag: 'z', min_sources: 0 }, { tag: 'q', any_tags: 'a', extra: 1 }, { tag: 'k', none_kinds: ['shop'] }], bad);
  assert.equal(bad.length, 7); // z: bad min_sources and then no condition left
});
