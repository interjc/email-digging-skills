import assert from 'node:assert/strict';

export interface MockRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown> | null;
  headers: Headers;
}

type Script = (request: MockRequest) => Response | undefined;

export const SENDER_EMAIL = 'news@example.org';
export const API_KEY = 'fixture-api-key';
export const ACCOUNT_EMAIL = 'owner@example.org';
export const MASK_KEY = 'fixture-mask-key';

export function mockBrevo(script?: Script) {
  const requests: MockRequest[] = [];
  const lists = new Map<number, { name: string; emails: string[] }>();
  const campaigns = new Map<number, { name: string; list: number; status: string; sender?: { email: string; name: string } }>();
  const reports = new Map<number, string>();
  const exports = new Map<string, string>();
  const state = {
    accountEmail: ACCOUNT_EMAIL as string | null,
    blocklist: [] as Array<{ email: string; emailBlacklisted: boolean }>,
    blocks: [] as Array<{ email: string; reason: unknown }>,
    stats: { sent: 100, delivered: 100, hardBounces: 0, softBounces: 0, unsubscriptions: 0, complaints: 0 } as
      Record<string, number | null>,
    campaignStats: undefined as unknown,
    importEmails: (emails: string[]) => emails,
    afterRequest: (_request: MockRequest) => {},
    sendStatus: 'sent',
    sendError: null as number | null,
  };
  let nextId = 1;

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.ok(url.hostname === 'api.brevo.com' || url.hostname === 'reports.brevo.com', 'unexpected provider host');
    const path = url.pathname.replace(/^\/v3/, '');
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    if (url.hostname === 'api.brevo.com') assert.equal(headers.get('api-key'), API_KEY);
    else assert.equal(headers.has('api-key'), false);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : null;
    const request = { method, path, query: url.searchParams, body, headers };
    requests.push(request);
    const finish = (response: Response) => {
      state.afterRequest(request);
      return response;
    };
    const scripted = script?.(request);
    if (scripted) return finish(scripted);
    const json = (value: unknown) => finish(Response.json(value));
    const empty = () => finish(new Response(null, { status: 204 }));
    const notFound = () => finish(new Response(null, { status: 404 }));

    if (path.startsWith('/result/')) return finish(new Response(exports.get(path.slice('/result/'.length)) ?? 'Email\r\n'));
    if (path === '/account') return json({ email: state.accountEmail, plan: [{ type: 'free', creditsType: 'sendLimit', credits: 300 }] });
    if (path === '/senders') return json({ senders: [{ email: SENDER_EMAIL, active: true }] });
    if (path === '/senders/domains/example.org') return json({ authenticated: true, verified: true });
    if (path === '/contacts/attributes') return json({ attributes: [{ name: 'FIRSTNAME', type: 'text' }] });
    if (path === '/contacts' && method === 'GET') return json({ count: state.blocklist.length, contacts: state.blocklist });
    if (path === '/smtp/blockedContacts') return json({ count: state.blocks.length, contacts: state.blocks });
    if (path === '/contacts/lists' && method === 'GET') {
      return json({ count: lists.size, lists: [...lists].map(([id, list]) => ({ id, name: list.name, folderId: 39 })) });
    }
    if (path === '/contacts/lists' && method === 'POST') {
      assert.equal(body?.folderId, 39);
      const id = nextId++;
      lists.set(id, { name: String(body?.name), emails: [] });
      return json({ id });
    }
    if (path === '/contacts/import') {
      const [list] = body?.listIds as number[];
      const emails = (body?.jsonBody as Array<{ email: string }>).map(({ email }) => email);
      const data = lists.get(list!)!;
      data.emails = [...new Set([...data.emails, ...state.importEmails(emails)])];
      return json({ processId: nextId++ });
    }
    const contacts = /^\/contacts\/lists\/(\d+)\/contacts$/.exec(path);
    if (contacts) {
      const emails = lists.get(Number(contacts[1]))?.emails;
      if (!emails) return notFound();
      const offset = Number(request.query.get('offset'));
      const limit = Number(request.query.get('limit'));
      return json({ count: emails.length, contacts: emails.slice(offset, offset + limit).map((email) => ({ email })) });
    }
    const list = /^\/contacts\/lists\/(\d+)$/.exec(path);
    if (list && method === 'DELETE') return lists.delete(Number(list[1])) ? empty() : notFound();

    if (path === '/emailCampaigns' && method === 'GET') {
      return json({ count: campaigns.size, campaigns: [...campaigns].map(([id, campaign]) => ({ id, name: campaign.name })) });
    }
    if (path === '/emailCampaigns' && method === 'POST') {
      const id = nextId++;
      const lists = (body?.recipients as { listIds: number[] }).listIds;
      campaigns.set(id, {
        name: String(body?.name), list: lists[0]!, status: 'draft',
        sender: body?.sender as { email: string; name: string },
      });
      return json({ id });
    }
    const campaign = /^\/emailCampaigns\/(\d+)(?:\/(sendNow|exportRecipients))?$/.exec(path);
    if (campaign) {
      const recorded = campaigns.get(Number(campaign[1]))!;
      if (!recorded) return notFound();
      if (campaign[2] === 'sendNow') {
        recorded.status = state.sendStatus;
        if (state.sendError !== null) return finish(new Response(null, { status: state.sendError }));
        return empty();
      }
      if (campaign[2] === 'exportRecipients') {
        const processId = nextId++;
        reports.set(processId, String(body?.recipientsType));
        return json({ processId });
      }
      return json({
        status: recorded.status, sender: recorded.sender, recipients: { lists: [recorded.list], exclusionLists: [] },
        statistics: { globalStats: state.stats, campaignStats: state.campaignStats },
      });
    }
    const process = /^\/processes\/(\d+)$/.exec(path);
    if (process) {
      const report = reports.get(Number(process[1]));
      return json({
        status: 'completed', ...(report ? { export_url: `https://reports.brevo.com/result/${report}` } : {}),
      });
    }
    throw new Error(`Unscripted request ${method} ${path}`);
  };
  return {
    fetch, state, requests, lists, campaigns, exports,
    calls: (method: string, path: string | RegExp) => requests.filter((call) => call.method === method &&
      (typeof path === 'string' ? call.path === path : path.test(call.path))),
  };
}
