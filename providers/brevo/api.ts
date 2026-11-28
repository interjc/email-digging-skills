import { setTimeout as delay } from 'node:timers/promises';
import type { SenderContext } from '../../scripts/lib/types.ts';

const ROOT = 'https://api.brevo.com/v3';
const PAGE = 50;

export class BrevoError extends Error {
  readonly status: number | null;

  constructor(operation: string, status: number | null, wait?: number) {
    super(`Brevo ${operation} ${status === null ? 'did not return a usable response' : `returned HTTP ${status}`}${
      wait === undefined ? '' : `; wait at least ${Math.ceil(wait / 1000)} seconds before trying again`}.`);
    this.status = status;
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unexpected Brevo response shape.');
  return value as Record<string, unknown>;
}

export function objects(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('Unexpected Brevo response collection.');
  return value.map(object);
}

export function collection(body: Record<string, unknown>, field: string) {
  if (body[field] === undefined && body.count === undefined) return [];
  return objects(body[field] ?? (body.count === 0 ? [] : undefined));
}

export function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function id(value: unknown): number {
  const parsed = number(value);
  if (!parsed) throw new Error('Brevo did not return a valid resource id.');
  return parsed;
}

function rateLimitMs(headers: Headers, now: Date): number {
  const reset = headers.get('x-sib-ratelimit-reset');
  if (reset !== null && /^\d+(?:\.\d+)?$/.test(reset)) {
    const time = Number(reset);
    return Math.max(0, time > 1_000_000_000 ? time * 1000 - now.getTime() : time * 1000);
  }
  const retry = headers.get('retry-after');
  if (retry !== null) {
    if (/^\d+$/.test(retry)) return Number(retry) * 1000;
    const time = Date.parse(retry);
    if (Number.isFinite(time)) return Math.max(0, time - now.getTime());
  }
  return 1000;
}

export class BrevoApi {
  readonly ctx: SenderContext;
  readonly key: string;

  constructor(ctx: SenderContext) {
    this.ctx = ctx;
    const key = ctx.env.BREVO_API_KEY;
    if (!key) throw new Error('BREVO_API_KEY is missing.');
    this.key = key;
  }

  async request(method: 'GET' | 'POST' | 'DELETE', resource: string, body?: unknown): Promise<Record<string, unknown>> {
    // The path and method are supplied by the adapter. Never expose a response body, URL or secret in errors.
    const endpoint = resource.split('?')[0]!.replace(/^\/senders\/domains\/.+$/, '/senders/domains/{domain}');
    const operation = `${method} ${endpoint}`;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.ctx.fetch(`${ROOT}${resource}`, {
          method,
          headers: { 'api-key': this.key, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        throw new BrevoError(operation, null);
      }
      if (response.status === 429) {
        const wait = rateLimitMs(response.headers, this.ctx.now());
        await response.body?.cancel();
        if (method === 'GET' && attempt === 0 && wait <= 60_000) {
          if (wait > 0) await delay(wait);
          continue;
        }
        throw new BrevoError(operation, 429, wait);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new BrevoError(operation, response.status);
      }
      if (response.status === 204 || response.status === 202 && response.headers.get('content-length') === '0') return {};
      try {
        const text = await response.text();
        return text.trim() === '' ? {} : object(JSON.parse(text));
      } catch {
        throw new BrevoError(operation, null);
      }
    }
  }

  async *pages(resource: string, field: string, query: Record<string, string> = {}) {
    let offset = 0;
    for (;;) {
      const params = new URLSearchParams({ ...query, limit: String(PAGE), offset: String(offset) });
      const body = await this.request('GET', `${resource}?${params}`);
      const rows = collection(body, field);
      const count = number(body.count);
      yield rows;
      offset += rows.length;
      if (count === null ? rows.length < PAGE : offset >= count) return;
      if (rows.length === 0 || offset >= 1_000_000) throw new Error('Brevo pagination did not finish.');
    }
  }

  async process(process: number): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const data = await this.request('GET', `/processes/${process}`);
      if (data.status === 'completed') return data;
      if (data.status === 'failed' || data.status === 'cancelled') throw new Error('A Brevo background process failed.');
      if (data.status !== 'queued' && data.status !== 'in_process') throw new Error('Unknown Brevo background process status.');
      if (attempt < 5) await delay(5000);
    }
    throw new Error('A Brevo background process is still running. Check status or resume the delivery later.');
  }

  async downloadReport(value: unknown): Promise<string> {
    let url: URL;
    try {
      if (typeof value !== 'string') throw new Error();
      url = new URL(value);
      // Process downloads may be signed. Never attach the API key or follow a redirect.
      const supported = /(?:^|\.)(?:brevo\.com|sendinblue\.com|s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com|storage\.googleapis\.com)$/i;
      if (url.protocol !== 'https:' || url.username || url.password || url.port || !supported.test(url.hostname)) throw new Error();
    } catch {
      throw new Error('Brevo returned an unsupported report download location.');
    }
    try {
      const response = await this.ctx.fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error();
      return await response.text();
    } catch {
      throw new Error('Could not download the Brevo recipient report.');
    }
  }
}

export function csvEmails(text: string): string[] {
  // Scan the CSV without copying any extra report fields into the journal or log.
  const data = text.replace(/^\uFEFF/, '');
  const separator = data.split(/\r?\n/, 1)[0]?.includes(';') ? ';' : ',';
  let emailIndex: number | undefined;
  const emails: string[] = [];
  let record: string[] = [];
  let field = '';
  let quoted = false;
  const push = () => {
    record.push(field);
    if (emailIndex === undefined) {
      emailIndex = record.findIndex((key) => ['email', 'email address', 'email_address'].includes(key.trim().toLowerCase()));
      if (emailIndex === -1) throw new Error('Brevo recipient report is missing its email column.');
    } else if (record[emailIndex]?.trim()) emails.push(record[emailIndex]!.trim());
    record = [];
    field = '';
  };
  for (let i = 0; i < data.length; i++) {
    const char = data[i];
    if (char === '"') {
      if (quoted && data[i + 1] === '"') { field += '"'; i++; }
      else quoted = !quoted;
    } else if (quoted) field += char;
    else if (char === separator) { record.push(field); field = ''; }
    else if (char === '\n') push();
    else if (char !== '\r') field += char;
  }
  if (quoted) throw new Error('Brevo recipient report contains an incomplete CSV record.');
  if (field || record.length) push();
  if (emailIndex === undefined) throw new Error('Brevo recipient report has no header.');
  return emails;
}
