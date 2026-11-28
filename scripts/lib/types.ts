// Shared contracts for the pipeline. Owned by the director: change only by agreement,
// and keep docs/design/phase-1.md in sync. Every module imports its types from here.

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export type SourceKind = 'product' | 'event' | 'other';
export type ConsentBasis = 'opt_in' | 'transactional' | 'unknown';
export type ConsentStatus = 'granted' | 'denied' | 'unknown';
export type EmailStatus = 'valid' | 'role' | 'typo_suspect';
export type SuppressionReason = 'unsubscribed' | 'bounced' | 'complained' | 'manual';

/** Encodings a meta.md may declare. `auto` = detect (utf-8 → cp932 → gb18030), reported for review. */
export type DeclaredEncoding = 'auto' | 'utf-8' | 'utf-8-sig' | 'cp932' | 'gb18030' | 'utf-16le' | 'utf-16be';
/** Encoding actually used to decode a file. */
export type ResolvedEncoding = Exclude<DeclaredEncoding, 'auto'>;

/** Standard fields a source column can map to. Anything unmapped is kept in raw_fields. */
export type StandardField = 'email' | 'name' | 'created_at' | 'last_seen_at' | 'locale' | 'consent';
export const STANDARD_FIELDS: readonly StandardField[] = [
  'email', 'name', 'created_at', 'last_seen_at', 'locale', 'consent',
];

/** Flags on one address. Stored sorted and de-duplicated in contacts.flags. */
export type Flag =
  | 'role_address'          // local part is info@, support@, noreply@ ...
  | 'typo_suspect'          // domain looks like a known misspelling; see suggestion
  | 'typo_accepted'         // an override accepted the suggestion; normalized email was replaced
  | 'legacy_mobile_dots'    // consecutive dots or a dot before @ (old docomo/au addresses): allowed
  | 'split_from_multi'      // came from a cell holding several addresses
  | 'width_normalized';     // NFKC changed the value (full-width ＠ etc.)

export type RejectReason =
  | 'empty'                 // email cell empty or whitespace only
  | 'invalid_syntax'        // no usable address after normalization
  | 'excluded_by_override'; // matched workspace/overrides/exclude.yaml

// ---------------------------------------------------------------------------
// Email normalization (scripts/lib/email/) - pure, no I/O
// ---------------------------------------------------------------------------

export interface EmailCandidate {
  /** The substring of the cell this candidate came from (after splitting, before normalization). */
  raw: string;
  /** Normalized address, or null when rejected. */
  email: string | null;
  domain: string | null;
  status: EmailStatus | null;        // null when rejected
  flags: Flag[];
  suggestion: string | null;         // full suggested address for typo suspects
  rejectReason: RejectReason | null; // non-null iff email is null
}

/**
 * Normalize one cell. Returns one candidate per address found (a cell may hold several).
 * An empty cell returns a single candidate with rejectReason 'empty'.
 * Signature implemented by scripts/lib/email/normalize.ts:
 *   export function normalizeEmailCell(cell: string | null | undefined): EmailCandidate[];
 */
export type NormalizeEmailCell = (cell: string | null | undefined) => EmailCandidate[];

// ---------------------------------------------------------------------------
// Masking (scripts/lib/mask.ts) - pure except for the key argument
// ---------------------------------------------------------------------------
//   export function maskEmail(email: string): string;            // 't***@g***l.com'
//   export function maskName(name: string): string;              // '山*'
//   export function maskPhone(phone: string): string;            // '*********34'
//   export function hmacLocalPart(email: string, key: string, opts?: { keepDomain?: boolean }): string;
//   export function maskValue(field: string, value: string): string; // dispatch by field name

// ---------------------------------------------------------------------------
// Configuration: config.yaml (user-owned, git-ignored) and meta.md
// ---------------------------------------------------------------------------

export interface PipelineConfig {
  /** Absolute path, resolved from MAIL_PIPELINE_WORKSPACE, config.workspace, or <repo>/workspace. */
  workspace: string;
  sources: {
    /** Highest priority first. Unlisted sources follow, newest exported_at first, then by name. */
    priority: string[];
  };
  consent: {
    /** Consent bases whose sources count as opt-in for v_sendable_strict. Default ['opt_in']. */
    opt_in_bases: ConsentBasis[];
    /** Extra source names that count as opt-in regardless of basis. Default []. */
    opt_in_sources: string[];
  };
  masking: {
    /** Keep the real domain in masked exports (domain distribution stays visible). Default true. */
    keep_domain: boolean;
  };
  backups: {
    /** Number of database backups to keep in database/backups/. Default 20. */
    keep: number;
  };
  /** D39: sending defaults (docs/design/sending.md). Missing = no sender configured; `send` refuses. */
  sending: {
    senders: Record<string, { email: string; name: string }>;
    /** Alias → address. Addresses never go on the command line. */
    test_recipients: Record<string, string>;
    quiet_hours: { start: string; end: string; tz: string } | null;
  };
  /** D39: per-provider settings (`providers.<name>`), passed to the adapter as SenderContext.config. */
  providers: Record<string, Record<string, unknown>>;
}

export interface MetaFile {
  name: string;                  // file name inside resources/<source>/
  encoding: DeclaredEncoding;    // default 'auto'
  sheet?: string | null;         // xlsx only; default first sheet
  header_row?: number;           // 1-based; default 1
  table?: string | null;         // sqlite only: table to read
  query?: string | null;         // sqlite only: SELECT to run instead of table
  delimiter?: string | null;     // csv/tsv only; default auto
}

export interface SourceMeta {
  source: string;                // must equal the directory name
  kind: SourceKind;
  label: string | null;
  files: MetaFile[];
  /** Standard field -> original column name. Missing or empty = auto-detect. */
  columns: Partial<Record<StandardField, string | null>>;
  /** Raw consent cell values -> status. Missing = built-in defaults (docs/cleaning-rules.md). */
  consent_values?: { granted?: string[]; denied?: string[] };
  consent_basis: ConsentBasis;
  exported_at: string | null;    // YYYY-MM-DD
  /** D37: tag rules evaluated on every row of this source (meta.md `tags:`). Missing = no source tags. */
  tags?: SourceTagRule[];
  /**
   * D38: a human acknowledges that up to `missing` addresses found only in unlisted files or subdirectories
   * are not wanted (for example a page export that repeats the rows plus a few third-party addresses).
   */
  coverage_ack?: { missing: number; note: string };
  /** Absolute path of the source directory (filled by the loader, not written in meta.md). */
  dir: string;
}

// ---------------------------------------------------------------------------
// Tags (D37): source rules in meta.md, derived rules in overrides/tags.yaml
// ---------------------------------------------------------------------------

/** Tag names: a letter or digit first, then letters, digits and `: . _ -`; at most 64 characters. */
export const TAG_RE = /^[\p{L}\p{N}][\p{L}\p{N}:._-]{0,63}$/u;

/** One test on one original column. Text comparisons ignore case, width and surrounding spaces. */
export type TagTest =
  | { op: 'equals'; values: string[] }
  | { op: 'not_equals'; values: string[] }   // non-empty and none of the values
  | { op: 'nonempty' }
  | { op: 'gt' | 'gte' | 'lt' | 'lte'; number: number }
  | { op: 'within_days'; days: number };     // a date in the column, at most `days` before the run

export interface SourceTagRule {
  /** Tag name, or a template with `{value}` (then `map` is required). */
  tag: string;
  /** Original column name (the key in raw_fields). */
  field: string;
  /** Missing = `nonempty` (or, for a template, "the value is a key of map"). */
  test?: TagTest;
  /** Template only: cell value → the text put in place of `{value}`. Unmapped values give no tag. */
  map?: Record<string, string>;
  /** Where the rule was written, for contact_tags.rule and messages (e.g. "meta.md tags[2]"). */
  origin: string;
}

/** A tag from other tags and source membership; every condition given must hold. Evaluated in file order. */
export interface DerivedTagRule {
  tag: string;
  any_tags?: string[];
  all_tags?: string[];
  none_tags?: string[];
  any_sources?: string[];
  all_sources?: string[];
  /** At least this many current sources (of `kind`, when given). */
  min_sources?: number;
  kind?: SourceKind;
  /** None of the contact's current sources is of these kinds (D37, e.g. event-only contacts). */
  none_kinds?: SourceKind[];
  origin: string;
}

// ---------------------------------------------------------------------------
// Overrides: workspace/overrides/*.yaml (human decisions, read on every run)
// ---------------------------------------------------------------------------

export interface Overrides {
  /** typo-decisions.yaml */
  typo: Array<{ email: string; action: 'accept' | 'reject'; suggested?: string; note?: string }>;
  /** suppressions.yaml */
  suppressions: Array<{ email: string; reason: SuppressionReason; note?: string }>;
  /** consents.yaml */
  consents: Array<{ email: string; source: string; status: ConsentStatus; note?: string }>;
  /** exclude.yaml: test accounts etc. `email` exact match or `pattern` (glob on normalized email). */
  exclude: Array<{ email?: string; pattern?: string; note?: string }>;
  /** D37 tags.yaml: derived tag rules (missing file = none). */
  tags?: DerivedTagRule[];
}

// ---------------------------------------------------------------------------
// Reading and staging (scripts/lib/read/, scripts/lib/stage.ts)
// ---------------------------------------------------------------------------

export type FileFormat = 'csv' | 'tsv' | 'xlsx' | 'json' | 'sqlite';

export interface ColumnMapping {
  field: StandardField;
  column: string | null;
  how: 'meta' | 'header_synonym' | 'content_sniff' | 'none';
  confidence: number;            // 0..1; meta = 1
}

export interface FileProbe {
  file: string;
  format: FileFormat;
  encoding: ResolvedEncoding | null;      // null for xlsx / sqlite
  encodingHow: 'meta' | 'bom' | 'detected' | 'n/a';
  encodingCandidates: ResolvedEncoding[]; // encodings that decoded without error, in try order
  headers: string[];
  rowCount: number;
  mappings: ColumnMapping[];
}

/** One staged row = one address candidate (a split cell yields several rows). */
export interface StagedRow {
  source: string;
  file: string;
  row_number: number;            // 1-based data row
  split_index: number;           // 0 unless split_from_multi
  raw_email: string;
  email: string;                 // normalized
  email_domain: string;
  email_status: EmailStatus;
  flags: Flag[];
  suggested_email: string | null;
  name: string | null;
  locale: string | null;
  created_at: string | null;     // ISO date or datetime
  last_seen_at: string | null;
  consent_raw: string | null;
  consent_status: ConsentStatus;
  raw_fields: Record<string, string | null>;
}

export interface RejectedRow {
  source: string;
  file: string;
  row_number: number;
  raw_value: string | null;
  reason: RejectReason;
}

export interface FileStats {
  file: string;
  sha256: string;
  encoding: ResolvedEncoding | null;
  encodingHow: FileProbe['encodingHow'];
  mappings: ColumnMapping[];
  rows_read: number;
  empty: number;
  invalid: number;
  cells_split: number;           // cells that held more than one address
  dup_in_file: number;           // extra occurrences of an address already seen in the same file
  role: number;
  typo_suspect: number;
}

/** Written to output/staging/<source>/stats.json next to rows.parquet and rejected.parquet. */
export interface SourceStageResult {
  source: string;
  files: FileStats[];
  staged_rows: number;
  rejected_rows: number;
  unique_emails: number;
  dir: string;                   // absolute staging directory
  /** D38: coverage check of files staging does not read. Missing when the source has none. */
  coverage?: CoverageResult;
}

/** D38: addresses in unlisted files and subdirectories of a source. Counts only, never names or values. */
export interface CoverageResult {
  files_scanned: number;
  /** Files the scanner cannot read (images, unknown binaries), by lowercase extension. */
  files_unscanned: Array<{ ext: string; count: number }>;
  addresses_found: number;       // distinct normalized addresses
  /** Found, but not among the source's staged addresses, rejected values or exclude overrides. */
  addresses_missing: number;
  /** meta.md coverage_ack covers addresses_missing. */
  acknowledged: boolean;
}

// ---------------------------------------------------------------------------
// Merge and report (scripts/lib/merge.ts, scripts/lib/report.ts)
// ---------------------------------------------------------------------------

export interface MergeStats {
  run_id: string;
  backup_path: string | null;
  sources: string[];
  priority_order: string[];      // resolved order actually used
  contacts_total: number;
  contacts_new: number;
  contacts_orphaned: number;     // newly orphaned in this run
  cross_source_dups: number;     // addresses present in 2+ sources
  overlap: Array<{ a: string; b: string; contacts: number }>;
  overrides_applied: { typo: number; suppressions: number; consents: number; exclude: number };
  /**
   * D36: (address, source) groups with more than one row in this run (for example two user ids), how many
   * got `_merged_rows`, how many hit the cap, and the largest group. by_source lists sources with groups > 0.
   */
  /** D37: contacts (not orphaned) per tag after this run, sorted by tag. */
  tags: Array<{ tag: string; contacts: number }>;
  same_address_rows: {
    groups: number; stacked: number; capped: number; max_rows: number;
    by_source: Array<{ source: string; groups: number; stacked: number }>;
  };
}

export interface RunReport {
  run_id: string;
  generated_at: string;
  stage: SourceStageResult[];
  merge: MergeStats | null;      // null for --dry-run
  /** Masked samples only. Never full addresses. */
  samples: {
    invalid: Array<{ source: string; file: string; row_number: number; masked: string; reason: RejectReason }>;
    typo: Array<{ masked: string; masked_suggestion: string; sources: string[] }>;
    low_confidence_mappings: Array<{ source: string; file: string; mapping: ColumnMapping }>;
    auto_encodings: Array<{ source: string; file: string; encoding: ResolvedEncoding | null; candidates: ResolvedEncoding[] }>;
  };
}

// ---------------------------------------------------------------------------
// Providers (providers/<name>/index.ts)
// ---------------------------------------------------------------------------

export type ProviderList = 'strict' | 'not_blocked';

export interface ProviderContext {
  workspace: string;
  dbPath: string;
  env: Record<string, string | undefined>;   // provider's own keys from .env only
  dryRun: boolean;                            // true unless the user confirmed --apply
  log: (line: string) => void;                // masked output only
}

export interface PushPlan {
  provider: string;
  list: ProviderList;
  to_add: number;
  to_update: number;
  to_remove: number;
  export_file: string | null;                 // file written under output/exports/
  notes: string[];
}

export interface PullResult {
  provider: string;
  suppressions_found: number;
  suppressions_new: number;
}

export interface Provider {
  name: string;
  /** Env keys this provider needs (documented in .env.example). */
  envKeys: string[];
  /** D37: `tags`, when given, keeps only contacts that have at least one of them (`export --tag`, repeatable). */
  pushContacts(ctx: ProviderContext, opts: { list: ProviderList; tags?: string[] }): Promise<PushPlan>;
  pullSuppressions(ctx: ProviderContext): Promise<PullResult>;
}

// ---------------------------------------------------------------------------
// Sending (D39): a sibling of Provider, exported as `sender` from providers/<name>/index.ts.
// Core (scripts/send.ts, scripts/lib/send/) owns the audience, gates, hashes, batches, thresholds and
// records; the adapter only talks to the provider. Every adapter call is an external read or write and
// runs only after a human confirmed the command (AGENTS.md data rule 4), except `preflight`, `status`,
// `results` and `pullSuppressions`, which only read.
// ---------------------------------------------------------------------------

export interface SenderContext {
  workspace: string;
  env: Record<string, string | undefined>;    // the sender's own keys from .env only
  config: Record<string, unknown>;            // config.yaml `providers.<name>` section
  fetch: typeof fetch;                        // injected; tests pass a mock, never the network
  now: () => Date;
  log: (line: string) => void;                // masked output only
}

export interface SenderAddress { email: string; name: string }

export interface DeliveryContent {
  subject: string;
  preheader: string | null;
  html: string;                               // core placeholders: {{name}}, {{name|fallback}}, {{reason}} (already rendered)
  text: string | null;
  from: SenderAddress;
  reply_to: string | null;
  /** The content uses {{name}}: the adapter pushes the name attribute and maps the placeholder. */
  uses_name: boolean;
  scheduled_at: string | null;                // ISO; quiet hours (config) only ever delay
}

export interface DeliveryRecipient { email: string; name: string | null }

export interface Delivery {
  campaign_id: string;
  kind: 'test' | 'batch';
  batch_no: number;                           // 0 for a test
  /** Deterministic provider-side name, so an ambiguous create is looked up, never repeated. */
  name: string;
  recipients: DeliveryRecipient[];
  content: DeliveryContent;
}

export type DeliveryState =
  | 'pending' | 'list_created' | 'import_submitted' | 'import_verified' | 'campaign_created'
  | 'send_requested' | 'submitted' | 'needs_human' | 'failed';

export interface DeliveryJournal {
  state: DeliveryState;
  provider_state: Record<string, unknown>;    // opaque to core (list id, process id, campaign id …)
  provider_ref: string | null;                // the provider's campaign id, once known
  accepted_count: number | null;              // recipients the provider holds for this delivery
  note: string | null;                        // masked; why a human is needed, or the error code
}

export interface SenderPreflight {
  problems: string[];                         // any entry blocks `send test` and `send run`
  warnings: string[];
  daily_cap: number | null;
  credits_left: number | null;
  sender_verified: boolean | null;
  domain_authenticated: boolean | null;       // provider-side DKIM / domain status
  /** R10 #7: opaque, stable identity of the provider account the key belongs to (an HMAC of the provider's
   *  account identifier, never the raw value). Delivery records, test approvals and suppression cursors are
   *  bound to it; null when the provider cannot tell (then live commands refuse). */
  account_ref: string | null;
}

export interface DeliveryStatus {
  provider_status: string;                    // provider wording, masked
  sent: number | null;
  delivered: number | null;
  hard_bounces: number | null;
  soft_bounces: number | null;
  unsubscribes: number | null;
  complaints: number | null;
}

export type RecipientOutcome = 'hard_bounced' | 'soft_bounced' | 'unsubscribed' | 'complained';

export interface ProviderSuppression {
  email: string;                              // as the provider holds it; core normalizes
  reason: SuppressionReason;
  note: string;                               // provider reason code, never personal data
}

export interface Sender {
  name: string;
  envKeys: string[];
  /** Read-only checks: account, cap, credits, sender and domain status. */
  preflight(ctx: SenderContext, content: DeliveryContent): Promise<SenderPreflight>;
  /**
   * Advances one delivery from `journal` until it is `submitted`, `needs_human` or `failed`. Calls `save`
   * after every external step; core writes it to the database before the next step runs. Never repeats a
   * send request: from `send_requested` it only reads the provider's status.
   */
  submit(ctx: SenderContext, delivery: Delivery, journal: DeliveryJournal,
    save: (next: DeliveryJournal) => void): Promise<DeliveryJournal>;
  status(ctx: SenderContext, journal: DeliveryJournal): Promise<DeliveryStatus>;
  /** Per-recipient outcomes known so far (bounces, unsubscribes, complaints). */
  results(ctx: SenderContext, journal: DeliveryJournal): Promise<Array<{ email: string; outcome: RecipientOutcome }>>;
  /**
   * Addresses the provider holds for this delivery (from `import_verified` on). Core calls it when
   * `accepted_count` is below the planned count and marks the planned recipients not returned as `skipped`.
   */
  accepted(ctx: SenderContext, journal: DeliveryJournal): Promise<string[]>;
  /**
   * Deletes the provider-side resources of one reconciled delivery that have a quota (Brevo: its contact
   * list; the campaign stays for statistics). Idempotent: an already missing resource is not an error.
   * Returns the journal with `provider_state` updated, which core saves.
   */
  cleanup(ctx: SenderContext, journal: DeliveryJournal): Promise<DeliveryJournal>;
  /** Account-wide blocks since `since` (ISO, null = all). */
  pullSuppressions(ctx: SenderContext, since: string | null): Promise<ProviderSuppression[]>;
}

// ---------------------------------------------------------------------------
// CLI conventions (every scripts/*.ts entry point)
// ---------------------------------------------------------------------------
// - Flags: --workspace <path> overrides the workspace; --json prints machine-readable output.
// - Every command except init-workspace calls requireWorkspace() first and exits 2 when the
//   workspace is missing, not initialized, or inside the repo but not git-ignored.
// - stdout is masked by default. Full values only go to the database and output/exports/.
// - Exit codes: 0 ok, 1 error, 2 precondition failed (workspace / confirmation missing).
/** D36: keys merge adds to contact_sources.raw_fields for other rows of the same address in one source. */
export const MERGED_ROWS_KEY = '_merged_rows';
export const MERGED_ROWS_OMITTED_KEY = '_merged_rows_omitted';

export const EXIT = { OK: 0, ERROR: 1, PRECONDITION: 2 } as const;
