import type { DatabaseSync } from 'node:sqlite';
import { PreconditionError } from '../errors.ts';
import { sanitizeText } from '../sanitize.ts';
import type { DeliveryJournal, DeliveryState, DeliveryStatus, ProviderList } from '../types.ts';
import type { Campaign } from './campaign.ts';

export const RESOLVED_NOT_SENT = 'human-resolved-not-sent';

export interface CampaignRow {
  id: string;
  provider: string;
  list: ProviderList;
  status: 'planned' | 'sending' | 'halted' | 'completed' | 'cancelled';
}

export interface PlanRow {
  id: string;
  campaign_id: string;
  content_hash: string;
  audience_hash: string;
  audience_count: number;
  batches: string;
  plan_file: string;
  created_at: string;
}

export interface JournalRow {
  state: DeliveryState;
  provider_state: string;
  provider_ref: string | null;
  accepted_count?: number | null;
  note: string | null;
  content_hash: string;
  reconciled_at: string | null;
}

export interface BatchRow extends JournalRow {
  campaign_id: string;
  batch_no: number;
  plan_id: string;
  planned_count: number;
  accepted_count: number | null;
  requested_at: string | null;
}

export interface TestRow extends JournalRow {
  campaign_id: string;
  id: number;
  recipients: number;
}

/** Core metadata lives beside the opaque adapter journal in the existing JSON column. */
export interface LocalDelivery {
  name: string;
  input_hash: string;
  requested_at?: string;
  statistics?: DeliveryStatus;
  resolved_plan_file?: string;
  attempt?: number;
}

export function readJournal(row: JournalRow): { journal: DeliveryJournal; local: LocalDelivery } {
  const { _local, ...providerState } = JSON.parse(row.provider_state) as Record<string, unknown> & { _local: LocalDelivery };
  return {
    local: _local,
    journal: {
      state: row.state, provider_state: providerState, provider_ref: row.provider_ref,
      accepted_count: row.accepted_count ?? null, note: row.note,
    },
  };
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function savedCampaign(db: DatabaseSync, id: string): CampaignRow {
  const row = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id) as unknown as CampaignRow | undefined;
  if (!row) throw new PreconditionError('The campaign has no records.', 'Run send plan first.');
  return row;
}

export function ensureCampaign(db: DatabaseSync, campaign: Campaign, now: string): CampaignRow {
  db.prepare(`
    INSERT INTO campaigns (id, provider, list, status, created_at, updated_at)
    VALUES (?, ?, ?, 'planned', ?, ?) ON CONFLICT(id) DO NOTHING`)
    .run(campaign.id, campaign.provider, campaign.list, now, now);
  const row = savedCampaign(db, campaign.id);
  if (row.provider !== campaign.provider || row.list !== campaign.list) {
    throw new PreconditionError('The recorded campaign provider or list changed.', 'Use a new campaign id for a different provider or list.');
  }
  return row;
}

export function latestPlan(db: DatabaseSync, id: string): PlanRow | undefined {
  return db.prepare('SELECT * FROM campaign_plans WHERE campaign_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(id) as unknown as PlanRow | undefined;
}

export function batchesFor(db: DatabaseSync, id: string): BatchRow[] {
  return db.prepare('SELECT * FROM campaign_batches WHERE campaign_id = ? ORDER BY batch_no').all(id) as unknown as BatchRow[];
}

export function testsFor(db: DatabaseSync, id: string): TestRow[] {
  return db.prepare('SELECT * FROM campaign_tests WHERE campaign_id = ? ORDER BY id').all(id) as unknown as TestRow[];
}

export function initialState(local: LocalDelivery, accountRef: string): string {
  return journalState({ account_ref: accountRef }, local);
}

export function journalState(providerState: Record<string, unknown>, local: LocalDelivery): string {
  return JSON.stringify({ ...providerState, _local: local });
}

export function saver(db: DatabaseSync, row: BatchRow | TestRow, local: LocalDelivery, now: () => Date) {
  const { account_ref } = readJournal(row).journal.provider_state;
  return (next: DeliveryJournal): void => {
    const time = now().toISOString();
    if (next.state === 'send_requested') local.requested_at ??= time;
    const state = journalState({ ...next.provider_state, account_ref }, local);
    const note = next.note === null ? null : sanitizeText(next.note);
    if ('id' in row) {
      db.prepare(`
        UPDATE campaign_tests SET state = ?, provider_state = ?, provider_ref = ?, note = ?, updated_at = ?
        WHERE id = ?`).run(next.state, state, next.provider_ref, note, time, row.id);
      return;
    }
    transaction(db, () => {
      db.prepare(`
        UPDATE campaign_batches
        SET state = ?, provider_state = ?, provider_ref = ?, accepted_count = ?, note = ?, requested_at = ?, updated_at = ?
        WHERE campaign_id = ? AND batch_no = ?`)
        .run(next.state, state, next.provider_ref, next.accepted_count, note, local.requested_at ?? null, time, row.campaign_id, row.batch_no);
      if (next.state === 'submitted' || next.state === 'failed') {
        db.prepare(`
          UPDATE campaign_recipients SET status = ?, updated_at = ? WHERE campaign_id = ? AND batch_no = ?
            AND (status = 'queued' OR (status = 'failed' AND ? = 'submitted'))`)
          .run(next.state, time, row.campaign_id, row.batch_no, next.state);
      }
    });
  };
}

export function requireMatchingAccount(stored: unknown, current: string, record: string): void {
  if (typeof stored !== 'string' || !stored) {
    throw new PreconditionError(`The recorded ${record} has no provider account reference and needs human review.`);
  }
  if (stored !== current) {
    throw new PreconditionError(`The configured provider account does not match the recorded ${record}.`,
      'Restore the credentials and MASK_HMAC_KEY for the original account.');
  }
}

export function requireDeliveryAccount(db: DatabaseSync, row: BatchRow | TestRow, current: string, now: () => Date): void {
  const stored = readJournal(row).journal.provider_state.account_ref;
  if (typeof stored !== 'string' || !stored) {
    const time = now().toISOString();
    const note = 'missing-provider-account-ref';
    if ('id' in row) {
      db.prepare("UPDATE campaign_tests SET state = 'needs_human', note = ?, updated_at = ? WHERE id = ?")
        .run(note, time, row.id);
    } else {
      db.prepare("UPDATE campaign_batches SET state = 'needs_human', note = ?, updated_at = ? WHERE campaign_id = ? AND batch_no = ?")
        .run(note, time, row.campaign_id, row.batch_no);
    }
  }
  requireMatchingAccount(stored, current, 'delivery');
}
