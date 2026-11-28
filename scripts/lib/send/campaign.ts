import { createHash, createHmac } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { normalizeEmailCell } from '../email/normalize.ts';
import { isProviderDomain } from '../email/providers.ts';
import { PreconditionError } from '../errors.ts';
import { parseList, parseTags } from '../query.ts';
import { parseYamlSafe } from '../sanitize.ts';
import type { DeliveryContent, PipelineConfig, ProviderList } from '../types.ts';

export interface Campaign {
  id: string;
  provider: string;
  list: ProviderList;
  senderAlias: string;
  tags: string[];
  excludeTags: string[];
  batches: number[];
  acceptUnverified: boolean;
  content: DeliveryContent;
  contentHash: string;
  warnings: string[];
}

export const CAMPAIGN_ID = /^[a-z0-9-]+$/;
const PROVIDER = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const PLACEHOLDER = /{{([^{}]*)}}/g;
const NAME = /^name(?:\|([^{}\r\n]+))?$/;
export const HOUR = 60 * 60 * 1000;

export function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function keyedHash(value: unknown, key: string): string {
  return createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
}

export function normalizedAddress(value: string): string | null {
  const candidates = normalizeEmailCell(value);
  return candidates.length === 1 ? candidates[0]!.email : null;
}

function readCampaignFile(workspace: string, id: string, file: string, optional = false): string | null {
  const relative = path.join('campaigns', id, file);
  const target = path.join(workspace, relative);
  try {
    if (fs.realpathSync(target) !== path.join(fs.realpathSync(workspace), relative) || !fs.statSync(target).isFile()) {
      throw new PreconditionError(`${file} must be a regular file in the campaign directory.`);
    }
    return fs.readFileSync(target, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    if (optional) return null;
    throw new PreconditionError(`The campaign is missing ${file}.`);
  }
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  return value.replace(/[&<>"']/g, (c) => entities[c]!);
}

export function readCampaign(workspace: string, id: string, config: PipelineConfig): Campaign {
  if (!CAMPAIGN_ID.test(id)) throw new PreconditionError('Campaign id must use lowercase letters, digits and hyphens.');
  const front = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?$)/m.exec(readCampaignFile(workspace, id, 'campaign.md')!);
  if (!front || front.index !== 0) throw new PreconditionError('campaign.md needs YAML frontmatter.');
  const yaml = parseYamlSafe(front[1]!);
  if (yaml.errors.length || yaml.warnings.length || yaml.value === null || typeof yaml.value !== 'object' || Array.isArray(yaml.value)) {
    throw new PreconditionError('campaign.md frontmatter must be a valid YAML mapping.');
  }
  const data = yaml.value as Record<string, unknown>;
  const fields = ['provider', 'list', 'tags', 'exclude_tags', 'subject', 'preheader', 'sender', 'reply_to', 'reason', 'batches', 'accept_unverified'];
  if (Object.keys(data).some((key) => !fields.includes(key))) throw new PreconditionError('Unknown campaign.md frontmatter key.');
  const string = (key: string, required = false): string | null => {
    const value = data[key];
    if (value === undefined || value === null) {
      if (required) throw new PreconditionError(`campaign.md requires ${key}.`);
      return null;
    }
    if (typeof value !== 'string' || value.trim() === '') throw new PreconditionError(`campaign.md ${key} must be nonempty text.`);
    return value.trim();
  };
  const tags = (key: string): string[] => {
    const value = data[key];
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string' || tag.trim() === '')) {
      throw new PreconditionError(`campaign.md ${key} must be a list of nonempty tags.`);
    }
    return parseTags(value);
  };
  const provider = string('provider', true)!;
  if (!PROVIDER.test(provider)) throw new PreconditionError('Invalid campaign provider name.');
  if (data.list !== undefined && data.list !== 'strict' && data.list !== 'not_blocked') {
    throw new PreconditionError('campaign.md list must be strict or not_blocked.');
  }
  const list = parseList(data.list);
  const alias = string('sender') ?? 'default';
  const from = Object.hasOwn(config.sending.senders, alias) ? config.sending.senders[alias] : undefined;
  const fromEmail = from ? normalizedAddress(from.email) : null;
  if (!from || !fromEmail || /[\r\n]/.test(from.name)) throw new PreconditionError('Configure a valid sender alias in sending.senders.');
  if (isProviderDomain(fromEmail.split('@')[1]!)) throw new PreconditionError('A freemail sender is not allowed.');
  const reply = string('reply_to');
  const replyTo = reply === null ? null : normalizedAddress(reply);
  if (reply !== null && replyTo === null) throw new PreconditionError('campaign.md reply_to must be a single email address.');
  const reason = string('reason');
  const subject = string('subject', true)!;
  const preheader = string('preheader');
  if ([subject, preheader].some((value) => value && /[\r\n]/.test(value))) {
    throw new PreconditionError('The subject and preheader must each fit on one line.');
  }
  const html = readCampaignFile(workspace, id, 'content.html')!;
  const plain = readCampaignFile(workspace, id, 'content.txt', true);
  if (!html.trim()) throw new PreconditionError('content.html is empty.');
  const visibleHtml = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<[^>]*>/gi, ' ');
  if (list === 'not_blocked' && (!reason || !visibleHtml.includes('{{reason}}'))) {
    throw new PreconditionError('A not_blocked campaign requires reason and {{reason}} in content.html.');
  }
  if (reason && /{{|}}|{%|%}/.test(reason)) throw new PreconditionError('The campaign reason must be literal text.');

  let usesName = false;
  function render(value: string, isHtml = false, delivered = true): string {
    const unmatched = value.replace(PLACEHOLDER, '');
    if (/{{|}}|{%|%}/.test(unmatched)) throw new PreconditionError('Unknown or malformed campaign placeholder.');
    return value.replace(PLACEHOLDER, (token: string, key: string) => {
      if (key === 'reason' && reason) return isHtml ? escapeHtml(reason) : reason;
      if (!NAME.test(key)) throw new PreconditionError('Unknown campaign placeholder or missing reason.');
      if (delivered) usesName = true;
      return token;
    });
  }

  const batches = data.batches ?? [];
  if (!Array.isArray(batches) || batches.some((size) => !Number.isSafeInteger(size) || size <= 0)) {
    throw new PreconditionError('campaign.md batches must be a list of positive integers.');
  }
  if (data.accept_unverified !== undefined && typeof data.accept_unverified !== 'boolean') {
    throw new PreconditionError('campaign.md accept_unverified must be true or false.');
  }
  const content = {
    subject: render(subject), preheader: preheader === null ? null : render(preheader),
    from: { email: fromEmail, name: from.name }, reply_to: replyTo,
    // Keep the optional reason line in the draft without requiring it for a strict campaign.
    html: render(reason === null ? html.replaceAll('<!-- <p>{{reason}}</p> -->', '') : html, true),
    text: plain === null ? null : render(plain, false, false),
    uses_name: false, scheduled_at: null,
  };
  content.uses_name = usesName;
  const warnings: string[] = [];
  const visible = visibleHtml.replaceAll('{{reason}}', reason ?? '');
  if (visible.includes('[Sender name]') || visible.includes('[Postal or contact address]') ||
      !visible.includes(from.name) || !(/<address[\s>]|mailto:|\b(?:contact|postal address)\b|〒\s*\d{3}-?\d{4}/i.test(content.html) ||
      visible.includes(fromEmail))) {
    warnings.push('No sender name and contact or postal address line was detected in content.html.');
  }
  return {
    id, provider, list, senderAlias: alias, tags: tags('tags'), excludeTags: tags('exclude_tags'),
    batches: batches as number[], acceptUnverified: data.accept_unverified === true,
    content, contentHash: hash([subject, preheader, content.from, replyTo, reason, html, plain]), warnings,
  };
}

export function renderPreview(content: DeliveryContent, name?: string) {
  const sample = name?.trim();
  const render = (value: string, html = false) => value.replace(PLACEHOLDER, (token: string, key: string) => {
    const match = NAME.exec(key);
    if (!match) return token;
    const text = sample || match[1] || '';
    return html ? escapeHtml(text) : text;
  });
  return {
    subject: render(content.subject),
    preheader: content.preheader === null ? null : render(content.preheader),
    html: render(content.html, true),
    text: content.text === null ? '' : render(content.text),
  };
}

export function checkOverrides(db: DatabaseSync, workspace: string): void {
  const row = db.prepare("SELECT MAX(started_at) AS time FROM runs WHERE command = 'clean-and-merge' AND status = 'ok'").get();
  const merged = typeof row?.time === 'string' ? Date.parse(row.time) : -Infinity;
  const dir = path.join(workspace, 'overrides');
  if (fs.realpathSync(dir) !== path.join(fs.realpathSync(workspace), 'overrides')) {
    throw new PreconditionError('Restore the normal overrides directory before sending.');
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const stat = fs.lstatSync(path.join(dir, entry.name));
    // Compare the newest time, including replacements installed with an older mtime.
    if (entry.isSymbolicLink() || Math.trunc(Math.max(stat.mtimeMs, stat.ctimeMs)) > merged) {
      throw new PreconditionError('Overrides changed after the last successful merge.', 'Run clean-and-merge, then make a new plan.');
    }
  }
}

export type TxtResolver = Pick<Resolver, 'resolveTxt'>;
export function createTxtResolver(): TxtResolver {
  return new Resolver({ timeout: 1500, tries: 1 });
}

export async function checkDns(content: DeliveryContent, resolver: TxtResolver): Promise<string[]> {
  const domain = content.from.email.split('@')[1]!;
  const records = await Promise.allSettled([resolver.resolveTxt(domain), resolver.resolveTxt(`_dmarc.${domain}`)]);
  return records.flatMap((result, index) => {
    const label = index === 0 ? 'SPF' : 'DMARC';
    const pattern = index === 0 ? /^v=spf1(?:\s|$)/i : /^v=DMARC1(?:\s*;|$)/i;
    return result.status === 'fulfilled' && result.value.some((chunks) => pattern.test(chunks.join('')))
      ? [] : [`Could not verify a ${label} TXT record for the sender domain.`];
  });
}

/** Find the first minute outside the quiet window in its configured time zone (including DST). */
export function quietUntil(now: Date, quiet: PipelineConfig['sending']['quiet_hours']): string | null {
  if (!quiet || quiet.start === quiet.end) return null;
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone: quiet.tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  function isQuiet(at: Date): boolean {
    const time = clock.format(at);
    return quiet!.start < quiet!.end ? time >= quiet!.start && time < quiet!.end : time >= quiet!.start || time < quiet!.end;
  }
  if (!isQuiet(now)) return null;
  const minute = 60_000;
  for (let t = Math.floor(now.getTime() / minute) * minute + minute; t <= now.getTime() + 26 * HOUR; t += minute) {
    const candidate = new Date(t);
    if (!isQuiet(candidate)) return candidate.toISOString();
  }
  throw new Error('Could not resolve the end of quiet hours.');
}
