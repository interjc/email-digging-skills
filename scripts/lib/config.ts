// config.yaml loader (user-owned, git-ignored, at the repository root). Defaults mirror
// config.example.yaml, so a missing config.yaml behaves like the example.

import fs from 'node:fs';
import path from 'node:path';
import type { ConsentBasis, PipelineConfig } from './types.ts';
import { repoRoot, resolveWorkspace } from './paths.ts';
import { parseYamlSafe, sanitizeError, sanitizeText } from './sanitize.ts';
import type { ResolveOpts } from './paths.ts';

export interface LoadConfigOpts extends ResolveOpts {
  /** Receives unknown-key warnings. Default: print to stderr. */
  onWarning?: (message: string) => void;
}

const CONSENT_BASES: readonly ConsentBasis[] = ['opt_in', 'transactional', 'unknown'];

const KNOWN_KEYS: Record<string, readonly string[] | null> = {
  workspace: null,
  sources: ['priority'],
  consent: ['opt_in_bases', 'opt_in_sources'],
  masking: ['keep_domain'],
  backups: ['keep'],
  sending: ['senders', 'test_recipients', 'quiet_hours'],
  providers: null,
};

export const DEFAULTS = {
  sources: { priority: [] as string[] },
  consent: { opt_in_bases: ['opt_in'] as ConsentBasis[], opt_in_sources: [] as string[] },
  masking: { keep_domain: true },
  backups: { keep: 20 },
} as const;

const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const ADDRESS_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** D39 `sending:` section. Messages name keys and aliases, never addresses. */
function parseSending(sending: Record<string, unknown>): PipelineConfig['sending'] {
  const aliasMap = (v: unknown, label: string): Record<string, unknown> => {
    if (v === undefined || v === null) return {};
    if (!isRecord(v)) throw new Error(`config.yaml: "sending.${label}" must be a mapping of alias → value.`);
    for (const k of Object.keys(v)) if (!ALIAS_RE.test(k)) throw new Error(sanitizeText(`config.yaml: "sending.${label}" alias "${k}" must use lowercase letters, digits, _ and - (at most 32).`));
    return v;
  };
  const senders: PipelineConfig['sending']['senders'] = {};
  for (const [alias, v] of Object.entries(aliasMap(sending.senders, 'senders'))) {
    if (!isRecord(v) || typeof v.email !== 'string' || !ADDRESS_RE.test(v.email.trim()) || typeof v.name !== 'string' || v.name.trim() === '') {
      throw new Error(`config.yaml: "sending.senders.${alias}" needs an email address and a name.`);
    }
    senders[alias] = { email: v.email.trim(), name: v.name.trim() };
  }
  const test: Record<string, string> = {};
  for (const [alias, v] of Object.entries(aliasMap(sending.test_recipients, 'test_recipients'))) {
    if (typeof v !== 'string' || !ADDRESS_RE.test(v.trim())) throw new Error(`config.yaml: "sending.test_recipients.${alias}" must be an email address.`);
    test[alias] = v.trim();
  }
  let quiet: PipelineConfig['sending']['quiet_hours'] = null;
  const q = sending.quiet_hours;
  if (q !== undefined && q !== null) {
    if (!isRecord(q) || typeof q.start !== 'string' || !HHMM_RE.test(q.start) || typeof q.end !== 'string' || !HHMM_RE.test(q.end) || typeof q.tz !== 'string') {
      throw new Error('config.yaml: "sending.quiet_hours" must be { start: "HH:MM", end: "HH:MM", tz: <IANA zone> }.');
    }
    try { new Intl.DateTimeFormat('en', { timeZone: q.tz }); } catch { throw new Error('config.yaml: "sending.quiet_hours.tz" is not a known time zone.'); }
    quiet = { start: q.start, end: q.end, tz: q.tz };
  }
  return { senders, test_recipients: test, quiet_hours: quiet };
}

function parseProviders(v: unknown): PipelineConfig['providers'] {
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) throw new Error('config.yaml: "providers" must be a mapping of provider name → settings.');
  const out: PipelineConfig['providers'] = {};
  for (const [name, settings] of Object.entries(v)) {
    if (settings === null || settings === undefined) { out[name] = {}; continue; }
    if (!isRecord(settings)) throw new Error(sanitizeText(`config.yaml: "providers.${name}" must be a mapping.`));
    out[name] = settings;
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function section(doc: Record<string, unknown>, name: string): Record<string, unknown> {
  const v = doc[name];
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) throw new Error(`config.yaml: "${name}" must be a mapping.`);
  return v;
}

function stringList(v: unknown, label: string, fallback: readonly string[]): string[] {
  if (v === undefined || v === null) return [...fallback];
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`config.yaml: "${label}" must be a list of strings.`);
  }
  return v as string[];
}

/** Parse and validate config text (no file access). Returns the config without the workspace path resolved. */
export function parseConfig(text: string): { config: Omit<PipelineConfig, 'workspace'>; warnings: string[] } {
  try {
    return parseConfigUnsafe(text);
  } catch (err) {
    throw new Error(sanitizeError(err));
  }
}

function parseConfigUnsafe(text: string): { config: Omit<PipelineConfig, 'workspace'>; warnings: string[] } {
  const parsed = parseYamlSafe(text);
  if (parsed.errors.length > 0) throw new Error(`config.yaml is not valid YAML (${parsed.errors.join('; ')}).`);
  let doc = parsed.value;
  if (doc === null || doc === undefined) doc = {};
  if (!isRecord(doc)) throw new Error('config.yaml: the top level must be a mapping.');

  const warnings: string[] = parsed.warnings.map((w) => `config.yaml: YAML warning (${w}).`);
  for (const [key, value] of Object.entries(doc)) {
    const known = KNOWN_KEYS[key];
    if (known === undefined) {
      warnings.push(sanitizeText(`config.yaml: unknown key "${key}" (ignored).`));
    } else if (known !== null && isRecord(value)) {
      for (const sub of Object.keys(value)) {
        if (!known.includes(sub)) warnings.push(sanitizeText(`config.yaml: unknown key "${key}.${sub}" (ignored).`));
      }
    }
  }

  if (doc.workspace !== undefined && doc.workspace !== null && typeof doc.workspace !== 'string') {
    throw new Error('config.yaml: "workspace" must be a string.');
  }

  const sources = section(doc, 'sources');
  const consent = section(doc, 'consent');
  const masking = section(doc, 'masking');
  const backups = section(doc, 'backups');

  const bases = stringList(consent.opt_in_bases, 'consent.opt_in_bases', DEFAULTS.consent.opt_in_bases);
  for (const b of bases) {
    if (!(CONSENT_BASES as readonly string[]).includes(b)) {
      throw new Error(`config.yaml: consent.opt_in_bases has "${b}"; allowed: ${CONSENT_BASES.join(', ')}.`);
    }
  }

  let keepDomain: boolean = DEFAULTS.masking.keep_domain;
  if (masking.keep_domain !== undefined && masking.keep_domain !== null) {
    if (typeof masking.keep_domain !== 'boolean') throw new Error('config.yaml: "masking.keep_domain" must be true or false.');
    keepDomain = masking.keep_domain;
  }

  let keep: number = DEFAULTS.backups.keep;
  if (backups.keep !== undefined && backups.keep !== null) {
    if (typeof backups.keep !== 'number' || !Number.isInteger(backups.keep) || backups.keep < 1) {
      throw new Error('config.yaml: "backups.keep" must be an integer >= 1.');
    }
    keep = backups.keep;
  }

  return {
    config: {
      sources: { priority: stringList(sources.priority, 'sources.priority', DEFAULTS.sources.priority) },
      consent: {
        opt_in_bases: bases as ConsentBasis[],
        opt_in_sources: stringList(consent.opt_in_sources, 'consent.opt_in_sources', DEFAULTS.consent.opt_in_sources),
      },
      masking: { keep_domain: keepDomain },
      backups: { keep },
      sending: parseSending(section(doc, 'sending')),
      providers: parseProviders(doc.providers),
    },
    warnings,
  };
}

/** Load `<repo>/config.yaml` (defaults when missing) and resolve the workspace path. */
export function loadConfig(opts: LoadConfigOpts = {}): PipelineConfig {
  const root = opts.repoRoot ?? repoRoot();
  let text = '';
  try {
    text = fs.readFileSync(path.join(root, 'config.yaml'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const { config, warnings } = parseConfig(text);
  const report = opts.onWarning ?? ((m: string) => process.stderr.write(`Warning: ${m}\n`));
  for (const w of warnings) report(w);
  return { workspace: resolveWorkspace({ ...opts, repoRoot: root }), ...config };
}
