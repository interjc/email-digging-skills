import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { maskEmail } from '../mask.ts';
import { LIST_VIEWS } from '../query.ts';
import type { Campaign } from './campaign.ts';

export interface AudienceRecipient {
  id: number;
  email: string;
  name: string | null;
}

interface Candidate extends AudienceRecipient {
  email_status: string;
  tags: string;
  eligible: number | null;
  suppressed: number;
  handled: number;
  mailed: number;
  activity: string | null;
}

export function audienceHash(recipients: Array<{ email: string }>, key: string): string {
  const emails = recipients.map(({ email }) => email).sort();
  return createHmac('sha256', key).update(JSON.stringify(emails)).digest('hex');
}

function sixMonthsBefore(now: Date): number {
  const cutoff = new Date(now);
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 6);
  const end = new Date(cutoff);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return cutoff.setUTCDate(Math.min(day, end.getUTCDate()));
}

export function getAudience(db: DatabaseSync, campaign: Campaign, now: Date) {
  const view = LIST_VIEWS[campaign.list];
  const rows = db.prepare(`
    SELECT c.id, c.email, c.name, c.email_status, COALESCE(t.tags, '[]') AS tags,
      v.id AS eligible,
      EXISTS (SELECT 1 FROM suppressions s WHERE s.email = c.email) AS suppressed,
      EXISTS (SELECT 1 FROM campaign_recipients r
        WHERE r.campaign_id = ? AND r.email = c.email AND r.status <> 'queued') AS handled,
      EXISTS (SELECT 1 FROM campaign_recipients r WHERE r.email = c.email AND r.status IN
        ('submitted', 'hard_bounced', 'soft_bounced', 'unsubscribed', 'complained')) AS mailed,
      COALESCE((SELECT MAX(COALESCE(last_seen_at, first_seen_at)) FROM contact_sources WHERE contact_id = c.id),
        c.first_seen_at) AS activity
    FROM contacts c
    LEFT JOIN ${view} v ON v.id = c.id
    LEFT JOIN v_contact_tags t ON t.contact_id = c.id
    WHERE c.orphaned_at IS NULL
    ORDER BY c.email COLLATE BINARY`);
  const recipients: AudienceRecipient[] = [];
  const byTag = new Map<string, number>();
  const byDomain = new Map<string, number>();
  const excluded = { include_tags: 0, exclude_tags: 0, suppressed: 0, typo_suspect: 0, list_view: 0, handled: 0, unverified: 0 };
  const cutoff = sixMonthsBefore(now);
  const includeTags = new Set(campaign.tags);
  const excludeTags = new Set(campaign.excludeTags);
  let role = 0;
  let neverMailed = 0;
  let older = 0;
  let unknown = 0;
  let mailed = 0;

  for (const row of rows.iterate(campaign.id) as Iterable<Candidate>) {
    const tags: string[] = JSON.parse(row.tags);
    if (includeTags.size && !tags.some((tag) => includeTags.has(tag))) excluded.include_tags++;
    else if (tags.some((tag) => excludeTags.has(tag))) excluded.exclude_tags++;
    else if (row.suppressed) excluded.suppressed++;
    else if (row.email_status === 'typo_suspect') excluded.typo_suspect++;
    else if (row.eligible === null) excluded.list_view++;
    else if (row.handled) excluded.handled++;
    else {
      const activity = row.activity === null ? NaN : Date.parse(row.activity);
      const old = !row.mailed && activity < cutoff;
      const undated = !row.mailed && !Number.isFinite(activity);
      if (!row.mailed) neverMailed++;
      if (old) older++;
      if (undated) unknown++;
      if ((old || undated) && !campaign.acceptUnverified) {
        excluded.unverified++;
        continue;
      }
      recipients.push({ id: row.id, email: row.email, name: row.name });
      if (row.email_status === 'role') role++;
      if (row.mailed) mailed++;
      for (const tag of tags) byTag.set(tag, (byTag.get(tag) ?? 0) + 1);
      const domain = maskEmail(row.email).split('@')[1] ?? '***';
      byDomain.set(domain, (byDomain.get(domain) ?? 0) + 1);
    }
  }
  return {
    recipients, mailed,
    counts: {
      audience: recipients.length, role, never_mailed: neverMailed, never_mailed_older_than_six_months: older,
      never_mailed_unknown_activity: unknown,
      by_tag: Object.fromEntries(byTag), by_domain: Object.fromEntries(byDomain), excluded,
    },
    samples: recipients.slice(0, 3).map(({ email }) => maskEmail(email)),
  };
}

export function batchSizes(total: number, sizes: number[], warmup: boolean, cap: number | null, first: number): number[] {
  const result: number[] = [];
  let left = total;
  const initial = [...sizes];
  if (!sizes.length && warmup) {
    for (const step of [200, 500]) {
      for (let remaining = step; remaining > 0;) {
        const size = Math.min(remaining, cap ?? remaining);
        initial.push(size);
        remaining -= size;
      }
    }
  }
  for (const requested of initial.slice(first - 1)) {
    if (!left) break;
    const size = Math.min(requested, left);
    result.push(size);
    left -= size;
  }
  while (left > 0) {
    const size = sizes.length || cap === null ? left : Math.min(cap, left);
    result.push(size);
    left -= size;
  }
  return result;
}

export function batchHashes(recipients: AudienceRecipient[], sizes: number[], key: string): string[] {
  let start = 0;
  return sizes.map((size) => {
    const digest = audienceHash(recipients.slice(start, start + size), key);
    start += size;
    return digest;
  });
}
