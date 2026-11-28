import { hash, keyedHash, normalizedAddress } from '../../scripts/lib/send/campaign.ts';
import type {
  Delivery, DeliveryContent, DeliveryJournal, DeliveryStatus, ProviderSuppression, RecipientOutcome,
  Sender, SenderContext, SenderPreflight, SuppressionReason,
} from '../../scripts/lib/types.ts';
import { BrevoApi, BrevoError, collection, csvEmails, id, number, object, objects } from './api.ts';

function attribute(ctx: SenderContext): string {
  const name = ctx.config.name_attribute ?? 'FIRSTNAME';
  if (typeof name !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(name)) throw new Error('Invalid Brevo name_attribute.');
  return name;
}

function dailyCap(ctx: SenderContext): number {
  const cap = number(ctx.config.daily_cap ?? 300);
  if (!cap) throw new Error('Brevo daily_cap must be a positive integer.');
  return cap;
}

function folderId(ctx: SenderContext): number | null {
  if (ctx.config.folder_id === undefined) return null;
  const folder = number(ctx.config.folder_id);
  if (!folder) throw new Error('Brevo folder_id must be a positive integer.');
  return folder;
}

async function preflight(ctx: SenderContext, content: DeliveryContent): Promise<SenderPreflight> {
  const checks: SenderPreflight = {
    problems: [], warnings: [], daily_cap: null, credits_left: null,
    sender_verified: null, domain_authenticated: null, account_ref: null,
  };
  try {
    checks.daily_cap = dailyCap(ctx);
    folderId(ctx);
    if (content.uses_name) attribute(ctx);
  } catch (err) {
    checks.problems.push((err as Error).message);
  }
  if (content.scheduled_at !== null) {
    checks.problems.push('Brevo quiet-hours scheduling needs live verification. Retry after quiet hours.');
  }
  if (!ctx.env.BREVO_API_KEY) {
    checks.problems.push('BREVO_API_KEY is missing.');
    return checks;
  }
  const api = new BrevoApi(ctx);
  // Keep requests sequential so an account/authentication failure never triggers further reads.
  try {
    const account = await api.request('GET', '/account');
    const email = typeof account.email === 'string' ? normalizedAddress(account.email) : null;
    const key = ctx.env.MASK_HMAC_KEY;
    if (email && key?.trim()) checks.account_ref = keyedHash(['brevo-account', email], key);
    if (!key?.trim()) checks.problems.push('MASK_HMAC_KEY is missing. Run init-workspace.');
    if (!email) checks.problems.push('Brevo did not report a usable account email.');
    // Recovery and reconciliation use preflight with an empty sender to verify only the account.
    if (!content.from.email) return checks;

    const domain = content.from.email.split('@')[1]!;
    const plans = objects(account.plan ?? []);
    if (!plans.length) checks.warnings.push('Brevo did not report plan or credit details.');
    if (plans.length && plans.every((plan) => plan.type === 'free')) {
      checks.daily_cap = Math.min(checks.daily_cap ?? 300, 300);
    }
    const balances = plans.filter((plan) => plan.creditsType === 'emails' || plan.creditsType === 'sendLimit')
      .map((plan) => number(plan.credits)).filter((value) => value !== null);
    if (balances.length) checks.credits_left = balances.reduce((sum, value) => sum + value, 0);
    if (checks.credits_left === 0) checks.problems.push('Brevo reports no email credits remaining.');

    const senders = collection(await api.request('GET', '/senders'), 'senders');
    checks.sender_verified = senders.some((entry) => typeof entry.email === 'string' &&
      normalizedAddress(entry.email) === content.from.email && entry.active === true);
    if (!checks.sender_verified) checks.problems.push('The configured sender is not active in Brevo.');

    const info = await api.request('GET', `/senders/domains/${encodeURIComponent(domain)}`);
    checks.domain_authenticated = info.authenticated === true && info.verified !== false;
    if (!checks.domain_authenticated) checks.problems.push('The sender domain is not authenticated in Brevo.');

    if (content.uses_name) {
      if (!await hasNameAttribute(api, attribute(ctx))) checks.problems.push('Brevo does not have the configured name attribute.');
    }
  } catch (err) {
    checks.problems.push(err instanceof BrevoError ? err.message : 'Could not validate the Brevo preflight response.');
  }
  return checks;
}

async function hasNameAttribute(api: BrevoApi, field: string): Promise<boolean> {
  const attributes = collection(await api.request('GET', '/contacts/attributes'), 'attributes');
  return attributes.some((entry) => entry.name === field && (entry.type === undefined || entry.type === 'text'));
}

async function lookup(api: BrevoApi, resource: string, field: string, name: string) {
  let match: Record<string, unknown> | undefined;
  const folders = new Set<number>();
  const query: Record<string, string> = resource === '/emailCampaigns' ? { type: 'classic' } : {};
  for await (const page of api.pages(resource, field, query)) {
    for (const item of page) {
      const folder = number(item.folderId);
      if (folder) folders.add(folder);
      if (item.name !== name) continue;
      if (match) throw new Error('More than one Brevo resource has the delivery name.');
      match = item;
    }
  }
  return { match, folders };
}

async function listEmails(api: BrevoApi, list: number): Promise<string[]> {
  const emails = new Set<string>();
  for await (const page of api.pages(`/contacts/lists/${list}/contacts`, 'contacts')) {
    for (const contact of page) {
      const email = typeof contact.email === 'string' ? normalizedAddress(contact.email) : null;
      if (!email || emails.has(email)) throw new Error('Brevo returned an invalid or duplicated list member.');
      emails.add(email);
    }
  }
  return [...emails];
}

function substitute(template: string, field: string): string {
  return template.replace(/{{name(?:\|([^{}\r\n]+))?}}/g, (_token: string, fallback: string | undefined) => {
    if (fallback === undefined) return `{{ contact.${field} }}`;
    return `{{ contact.${field} | default: ${JSON.stringify(fallback)} }}`;
  });
}

function safeStatus(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,24}$/.test(value)) {
    throw new Error('Brevo did not report a usable campaign status.');
  }
  return value.toLowerCase();
}

function campaignRef(journal: DeliveryJournal): number {
  return id(journal.provider_ref && /^\d+$/.test(journal.provider_ref) ? Number(journal.provider_ref) : null);
}

async function submit(
  ctx: SenderContext, delivery: Delivery, initial: DeliveryJournal, save: (next: DeliveryJournal) => void,
): Promise<DeliveryJournal> {
  let journal = initial;
  if (['submitted', 'needs_human', 'failed'].includes(journal.state)) return journal;
  const api = new BrevoApi(ctx);
  const write = (changes: Partial<DeliveryJournal>, provider: Record<string, unknown> = {}) => {
    journal = { ...journal, ...changes, provider_state: { ...journal.provider_state, ...provider } };
    save(journal);
    return journal;
  };
  if (journal.state === 'send_requested') {
    const current = await api.request('GET', `/emailCampaigns/${campaignRef(journal)}`);
    return safeStatus(current.status) === 'draft'
      ? write({ state: 'needs_human', note: 'send-request-still-draft' })
      : write({ state: 'submitted' });
  }
  if (delivery.content.scheduled_at !== null) throw new Error('Brevo quiet-hours scheduling needs live verification.');
  const field = delivery.content.uses_name ? attribute(ctx) : null;
  if (field && (journal.state === 'pending' || journal.state === 'list_created') && !await hasNameAttribute(api, field)) {
    return write({ state: 'failed', note: 'missing-name-attribute' });
  }

  if (journal.state === 'pending') {
    const { match, folders } = await lookup(api, '/contacts/lists', 'lists', delivery.name);
    if (match && !journal.provider_state.list_create_started_at) {
      return write({ state: 'failed', note: 'list-name-already-in-use' });
    }
    let list: number;
    if (match) {
      list = id(match.id);
      const folder = folderId(ctx);
      if ((folder !== null && match.folderId !== folder) || (await listEmails(api, list)).length > 0) {
        return write({ state: 'failed', note: 'existing-list-does-not-match-delivery' });
      }
    } else {
      const folder = folderId(ctx) ?? (folders.size === 1 ? [...folders][0] : undefined);
      if (!folder) throw new Error('Set Brevo folder_id to the id of the delivery-list folder.');
      write({}, { list_create_started_at: ctx.now().toISOString() });
      list = id((await api.request('POST', '/contacts/lists', { name: delivery.name, folderId: folder })).id);
    }
    write({ state: 'list_created' }, { list_id: list });
  }

  const list = id(journal.provider_state.list_id);
  if (journal.state === 'list_created') {
    write({}, { import_started_at: ctx.now().toISOString() });
    const result = await api.request('POST', '/contacts/import', {
      listIds: [list], updateExistingContacts: true, emptyContactsAttributes: false,
      jsonBody: delivery.recipients.map(({ email, name }) => field && name
        ? { email, attributes: { [field]: name } } : { email }),
    });
    write({ state: 'import_submitted' }, { import_id: id(result.processId) });
  }

  const planned = new Set(delivery.recipients.map(({ email }) => email));
  async function verifyMembers(): Promise<string[] | null> {
    const actual = await listEmails(api, list);
    if (actual.length > planned.size || actual.some((email) => !planned.has(email))) return null;
    return actual;
  }

  if (journal.state === 'import_submitted') {
    await api.process(id(journal.provider_state.import_id));
    const actual = await verifyMembers();
    if (!actual) return write({ state: 'failed', note: 'unplanned-list-members' });
    write({ state: 'import_verified', accepted_count: actual.length }, {
      accepted_count: actual.length, list_membership_hash: hash(actual.sort()),
    });
  }

  const expectedCount = number(journal.provider_state.accepted_count);
  const expectedMembership = journal.provider_state.list_membership_hash;
  if (expectedCount === null || typeof expectedMembership !== 'string') {
    return write({ state: 'needs_human', note: 'missing-verified-list-membership' });
  }
  if (expectedCount === 0 || delivery.kind === 'test' && expectedCount !== planned.size) {
    return write({ state: 'failed', note: 'insufficient-list-members' });
  }
  if (journal.state === 'import_verified') {
    const { match } = await lookup(api, '/emailCampaigns', 'campaigns', delivery.name);
    let campaign: number;
    if (match) {
      if (!journal.provider_state.campaign_create_started_at) {
        return write({ state: 'failed', note: 'campaign-name-already-in-use' });
      }
      campaign = id(match.id);
    } else {
      const content = delivery.content;
      const map = (value: string) => field ? substitute(value, field) : value;
      write({}, { campaign_create_started_at: ctx.now().toISOString(), campaign_name: delivery.name });
      const created = await api.request('POST', '/emailCampaigns', {
        name: delivery.name, subject: map(content.subject), sender: content.from,
        recipients: { listIds: [list] }, htmlContent: map(content.html),
        ...(content.preheader === null ? {} : { previewText: map(content.preheader) }),
        ...(content.reply_to === null ? {} : { replyTo: content.reply_to }),
      });
      campaign = id(created.id);
    }
    write({ state: 'campaign_created', provider_ref: String(campaign) });
  }

  if (journal.state !== 'campaign_created') throw new Error('Unexpected Brevo delivery state.');
  const campaign = campaignRef(journal);
  let draftMatches: boolean;
  let actual: string[] | null;
  try {
    draftMatches = await matchesDraft(api, campaign, list, delivery.content.from);
    actual = draftMatches ? await verifyMembers() : null;
  } catch {
    return write({ state: 'needs_human', note: 'pre-send-verification-unavailable' });
  }
  if (!draftMatches) {
    return write({ state: 'needs_human', note: 'recorded-campaign-does-not-match-delivery' });
  }
  if (!actual || actual.length !== expectedCount || hash(actual.sort()) !== expectedMembership) {
    return write({ state: 'needs_human', note: 'pre-send-list-membership-changed' });
  }
  write({ state: 'send_requested' });
  try {
    await api.request('POST', `/emailCampaigns/${campaign}/sendNow`);
  } catch (err) {
    if (!(err instanceof BrevoError) || err.status === null || err.status < 400 || err.status >= 500 || err.status === 429) throw err;
    const current = await api.request('GET', `/emailCampaigns/${campaign}`);
    if (safeStatus(current.status) === 'draft') return write({ state: 'failed', note: `send-request-http-${err.status}` });
  }
  return write({ state: 'submitted' });
}

async function matchesDraft(api: BrevoApi, campaign: number, list: number, from: DeliveryContent['from']): Promise<boolean> {
  const current = await api.request('GET', `/emailCampaigns/${campaign}`);
  if (safeStatus(current.status) !== 'draft') return false;
  const sender = object(current.sender);
  if (typeof sender.email !== 'string' || normalizedAddress(sender.email) !== from.email || sender.name !== from.name) return false;
  const recipients = object(current.recipients);
  return Array.isArray(recipients.lists) && recipients.lists.length === 1 && recipients.lists[0] === list &&
    Object.entries(recipients).every(([key, value]) => key === 'lists' ||
      (['exclusionLists', 'segments', 'segmentIds'].includes(key) && Array.isArray(value) && value.length === 0));
}

function statistics(data: Record<string, unknown>): DeliveryStatus {
  const stats = data.statistics == null ? {} : object(data.statistics);
  const global = stats.globalStats == null ? {} : object(stats.globalStats);
  const counts = ['sent', 'delivered', 'hardBounces', 'softBounces', 'unsubscriptions', 'complaints'];
  const campaign = stats.campaignStats;
  const useCampaign = campaign != null && !counts.some((key) => (number(global[key]) ?? 0) > 0);
  const rows = useCampaign ? Array.isArray(campaign) ? objects(campaign) : [object(campaign)] : [global];
  const count = (key: string): number | null => {
    const values = rows.map((row) => number(row[key])).filter((value) => value !== null);
    return values.length ? values.reduce((sum, value) => sum + value, 0) : number(global[key]);
  };
  return {
    provider_status: safeStatus(data.status), sent: count('sent'), delivered: count('delivered'),
    hard_bounces: count('hardBounces'), soft_bounces: count('softBounces'),
    unsubscribes: count('unsubscriptions'), complaints: count('complaints'),
  };
}

function suppressionReason(value: unknown): { reason: SuppressionReason; note: string } {
  const code = typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]/g, '') : '';
  if (code === 'unsubscribed' || code.startsWith('unsubscribedvia')) {
    return { reason: 'unsubscribed', note: 'unsubscribed' };
  }
  if (['hardbounce', 'invalidemail'].includes(code)) {
    return { reason: 'bounced', note: 'hard-bounce' };
  }
  if (['contactflaggedasspam', 'complaint', 'contactcomplaint', 'spamcomplaint', 'spam'].includes(code)) {
    return { reason: 'complained', note: 'contact-flagged-as-spam' };
  }
  return { reason: 'manual', note: 'provider-blocklist' };
}

async function pullSuppressions(ctx: SenderContext, since: string | null): Promise<ProviderSuppression[]> {
  const api = new BrevoApi(ctx);
  const blocks = new Map<string, ProviderSuppression[]>();
  const tomorrow = new Date(ctx.now().getTime());
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const dates: Record<string, string> = { endDate: tomorrow.toISOString().slice(0, 10) };
  if (since !== null) dates.startDate = since.slice(0, 10);
  for await (const page of api.pages('/smtp/blockedContacts', 'contacts', dates)) {
    for (const contact of page) {
      const email = typeof contact.email === 'string' ? normalizedAddress(contact.email) : null;
      if (!email) continue;
      const code = contact.reason && typeof contact.reason === 'object' ? object(contact.reason).code : contact.reason;
      const entry = { email, ...suppressionReason(code) };
      const entries = blocks.get(email) ?? [];
      entries.push(entry);
      blocks.set(email, entries);
    }
  }
  const query: Record<string, string> = since === null ? {} : { modifiedSince: since };
  for await (const page of api.pages('/contacts', 'contacts', query)) {
    for (const contact of page) {
      if (contact.emailBlacklisted !== true || typeof contact.email !== 'string') continue;
      const email = normalizedAddress(contact.email);
      if (email && !blocks.has(email)) blocks.set(email, [{ email, reason: 'manual', note: 'provider-blocklist' }]);
    }
  }
  return [...blocks.values()].flat();
}

export const sender: Sender = {
  name: 'brevo', envKeys: ['BREVO_API_KEY', 'MASK_HMAC_KEY'], preflight, submit, pullSuppressions,
  async status(ctx, journal) {
    const api = new BrevoApi(ctx);
    const absent = () => statistics({ status: 'absent' });
    const campaign = journal.provider_ref === null ? await findCampaign(api, journal) : campaignRef(journal);
    if (campaign === null) return absent();
    try {
      return statistics(await api.request('GET', `/emailCampaigns/${campaign}`));
    } catch (err) {
      if (err instanceof BrevoError && err.status === 404) return absent();
      throw err;
    }
  },
  async results(ctx, journal) {
    const api = new BrevoApi(ctx);
    const campaign = journal.provider_ref === null ? await findCampaign(api, journal) : campaignRef(journal);
    if (campaign === null) throw new Error('Brevo could not find the delivery campaign.');
    const stats = statistics(await api.request('GET', `/emailCampaigns/${campaign}`));
    const reports = [
      ['hardBounces', 'hard_bounced', stats.hard_bounces],
      ['softBounces', 'soft_bounced', stats.soft_bounces],
      ['unsubscribed', 'unsubscribed', stats.unsubscribes],
    ] as const;
    const outcomes: Array<{ email: string; outcome: RecipientOutcome }> = [];
    for (const [recipientsType, outcome, count] of reports) {
      if (count === 0) continue;
      const result = await api.request('POST', `/emailCampaigns/${campaign}/exportRecipients`, { recipientsType });
      const process = await api.process(id(result.processId));
      const csv = await api.downloadReport(process.export_url ?? process.exportUrl);
      for (const email of csvEmails(csv)) outcomes.push({ email, outcome });
    }
    return outcomes;
  },
  async accepted(ctx, journal) {
    try {
      return await listEmails(new BrevoApi(ctx), id(journal.provider_state.list_id));
    } catch (err) {
      if (err instanceof BrevoError && err.status === 404) return [];
      throw err;
    }
  },
  async cleanup(ctx, journal) {
    if (journal.provider_state.list_deleted_at) return journal;
    const list = id(journal.provider_state.list_id);
    try {
      await new BrevoApi(ctx).request('DELETE', `/contacts/lists/${list}`);
    } catch (err) {
      if (!(err instanceof BrevoError) || err.status !== 404) throw err;
    }
    return { ...journal, provider_state: { ...journal.provider_state, list_deleted_at: ctx.now().toISOString() } };
  },
};

async function findCampaign(api: BrevoApi, journal: DeliveryJournal): Promise<number | null> {
  if (!journal.provider_state.campaign_create_started_at) return null;
  const name = journal.provider_state.campaign_name;
  if (typeof name !== 'string') throw new Error('Brevo could not verify the missing campaign reference.');
  const { match } = await lookup(api, '/emailCampaigns', 'campaigns', name);
  return match ? id(match.id) : null;
}
