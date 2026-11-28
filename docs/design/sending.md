# Sending (D39)

The planned delivery path is **Amazon SES Tokyo (`ap-northeast-1`) with a self-managed unsubscribe Worker**.
SQLite holds the audience and suppression records. The SES adapter, Worker and feedback integration are
planned work. The next milestone is an offline fixture run covering selection, opt-out and exclusion
from the next batch. [Roadmap](../TODO.md#sending)

The commands, configuration and per-delivery provider lists below describe the existing Brevo
implementation. Brevo is retired from rollout planning.
Design review: [R8](../agent-team/briefs/R8-review-sending.md) (Fable 5.2, 2026-11-28, adopted).
Related — [Outreach segmentation](../outreach/segmentation.md) · [Campaign compliance checklist](../outreach/compliance-checklist.md) · [Sending platform selection](../outreach/platform-selection.md).

Contract: `Sender` in [`scripts/lib/types.ts`](../../scripts/lib/types.ts). Tables:
[`schema/migrations/0004_campaigns.sql`](../../schema/migrations/0004_campaigns.sql).

## Principles

- **Marketing path only.** Brevo sends through email campaigns to a contact list; Brevo adds the
  unsubscribe footer and one-click `List-Unsubscribe`, hosts the unsubscribe page and applies its blocklist
  at send time. The transactional API (`/smtp/email`) is not used in v1.
- **A fresh provider list per delivery** (each test and each batch), named deterministically
  (`<prefix>-<campaign id>-b<batch>-<plan id 8>`, `…-t<test id>`). It holds exactly the planned
  recipients, so local suppressions hold by construction. No synced master list.
- **Push the minimum**: email, plus one name attribute only when the content uses `{{name}}` (the adapter
  checks the attribute exists first, since imports drop unknown attributes silently). No tags, sources or
  other fields. Never set the provider's blocklist flag from our side.
- **Core owns** the audience, gates, hashes, batches, thresholds and records. The adapter only talks to
  the provider (`providers/<name>/index.ts`, named export `sender`). `Provider` (export) stays as it is;
  Listmonk stays export-only.
- **A human confirms every external write.** The agent asks before `send test`, `send run` and
  `send cleanup`; the commands also refuse without their confirmation flags.

## Workspace files

`workspace/campaigns/<id>/` (id: lowercase letters, digits and hyphens; written by a human):

- `campaign.md`, YAML frontmatter:

  | Key | Meaning |
  |---|---|
  | `provider` | Sender name, e.g. `brevo`. |
  | `list` | `strict` (default) or `not_blocked`. |
  | `tags`, `exclude_tags` | Any-of include filter; exclude filter. |
  | `subject`, `preheader` | Required subject; optional preheader. |
  | `sender` | Alias from `config.yaml` `sending.senders` (default `default`). |
  | `reply_to` | Optional. |
  | `reason` | Why the recipient gets this mail ("You applied for … in …"). Required when any recipient lacks opt-in (always for `not_blocked`); rendered through `{{reason}}`, which must appear in the content. |
  | `batches` | Optional sizes, e.g. `[200, 500]`; the rest goes in a last batch. |
  | `accept_unverified` | `true` lets never-mailed addresses older than 6 months through without verification. Human decision. |

- `content.html` (required) and `content.txt` (optional). Placeholders: `{{name}}`, `{{name|fallback}}`,
  `{{reason}}`. Any other `{{…}}` is an error. The body must carry a contact line (sender name and a postal
  or contact address); `plan` warns when it finds none.

`config.yaml` (git-ignored):

```yaml
sending:
  senders:
    default: { email: news@your-domain.example, name: Your Name }
  test_recipients:            # aliases; addresses never go on the command line
    me: you@your-domain.example
  quiet_hours: { start: "21:00", end: "08:00", tz: Asia/Tokyo }   # Brevo refuses sends during this window
providers:
  brevo:
    daily_cap: 300            # default: Brevo free plan
    name_attribute: FIRSTNAME
    list_prefix: edp
```

`.env`: `BREVO_API_KEY`.

Brevo preflight reports when quiet hours end and refuses to send during the window.
Provider scheduling is tracked in [TODO](../TODO.md).

## Audience

From the database, at plan and again at run:

1. The list view (`v_sendable_strict` or `v_not_blocked`), tag filter (any of `tags`), minus `exclude_tags`.
2. Minus every suppressed address, minus `typo_suspect` status (even on `not_blocked`), minus every
   address already in `campaign_recipients` for this campaign with any status but `queued`.
3. Role addresses stay (maintainer, 2026-11-28); `plan` prints their count.
4. Never-mailed (no `submitted` row in any campaign) and last activity older than 6 months **or unknown**
   (no parseable date): blocked unless `accept_unverified: true`; `plan` prints both counts.

`audience_hash` (and each batch hash) = HMAC-SHA256 keyed with `MASK_HMAC_KEY` over the sorted normalized
addresses, so a printed hash cannot confirm a guessed address. `content_hash` = SHA-256 of subject,
preheader, sender, reply-to, reason, html and text. `plan id` = first 16 hex of SHA-256 over campaign id,
both hashes and the batch sizes.

## Approval classes

| Class | Calls | Gate |
|---|---|---|
| Read | account, senders, domain, attributes, list and campaign lookups, campaign status and statistics, process polling, blocked contacts, contacts modified since, **report exports** (`exportRecipients` creates a provider-side report job; it sends nothing and changes no contact, list or campaign) | none (`plan`, `status`, `pull`) |
| Write, no mail | create list, import contacts, create campaign, delete list | inside `send test`, `send run` (confirmed) and `send cleanup --confirm` |
| Send | `sendNow` | only inside a confirmed `send test` or `send run`; never retried |

## Commands (`scripts/send.ts`, skill `send-campaign`)

| Command | Effect |
|---|---|
| `send init <id> [--list strict\|not_blocked] [--sender <alias>]` | Local, no approval gate. Creates `campaign.md`, `content.html` and `content.txt` in a new `campaigns/<id>/` directory from templates. Defaults to `strict` and `default`. |
| `send preview <id> [--name <sample>]` | Local, no approval gate. Runs the campaign content checks and writes `output/campaigns/<id>/preview.html` and `preview.txt`. Prints the rendered subject and preheader, sender alias and masked address, and content warnings or problems. |
| `send plan <id>` | Read-only. Checks the campaign files, resolves the audience, runs `preflight` (provider: account, cap, credits, sender, domain) and a local DNS check (SPF and DMARC TXT of the sender domain; MX not needed). Refuses a freemail sender (curated provider list). Refuses when an override file is newer than the last successful merge. Prints masked counts (by tag, by domain, role addresses, never-mailed, excluded by reason), three masked samples, the batch plan and the plan id. Writes `output/campaigns/<id>/plan-<ts>.json` (counts and hashes, no addresses) and a `campaign_plans` row. |
| `send test <id> --to <alias>[,<alias>] --confirm` | One delivery to the configured test recipients with the current content. Records a `campaign_tests` row. |
| `send run <id> --plan <plan id> --confirm <n>` | Sends **the next batch only**; `<n>` is that batch's recipient count from the plan output. Holds the workspace lock. Refuses unless: the plan is the latest for the campaign and under 24 h old; a test of the same content hash reached `submitted`; no override is newer than the last merge; preflight has no problems; the next batch fits the daily cap; batch spacing holds (48 h after batch 1, 24 h after later ones, measured from `requested_at`) and a suppression pull ran after the previous batch's send; the campaign is not halted. Before the spacing gate it reconciles the previous batches exactly like `send status` (thresholds included) and refuses when the previous batch is not reconciled or its sent count is unknown or zero. Then it pulls suppressions, recomputes the audience, refuses when the batch's recipients changed (print the difference as counts and ask for a new plan), writes the recipients as `queued`, and drives `submit`. |
| `send resolve <id> (--batch <n> \| --test <n>) --as sent\|not-sent --confirm` | A human settles a `needs_human` or `failed` delivery after checking the provider's dashboard. `sent` → `submitted` (its queued recipients become `submitted`). `not-sent` → `failed`, and its recipient rows are removed so they are eligible again (only allowed when the provider shows the campaign as a draft or absent). |
| `send resolve <id> --campaign resume\|cancel --confirm` | A human resumes a halted campaign (status back to `sending`, halt reason kept in the note) or cancels it. |
| `send status <id>` | Read-only towards the provider: `status` and `results` for each submitted batch (and `accepted` when the provider holds fewer than planned, marking the rest `skipped`), updates `campaign_recipients` and `campaign_batches.reconciled_at`, prints rates and halts the campaign when a threshold is crossed. For each submitted test it reads `status` and sets `campaign_tests.reconciled_at` once the provider reports it sent. |
| `send pull` | `pullSuppressions` since the last pull → `suppressions` (`source` = provider name), plus `sync_log` (`direction = pull`). |
| `send cleanup <id> --confirm` | Calls `Sender.cleanup` for every batch and test with `reconciled_at` set (lists have a quota); records the updated journal. |

Output is masked. Use `--json` for machine-readable output. Exit 2 when a gate refuses.
Commands that use the database require migration 0004. Run `clean-and-merge` to apply it.

## Batches and thresholds

- Default batches: while the provider has no completed campaign, or when more than half of the audience
  is never-mailed, `200 → 500 → rest`; otherwise one batch up to the daily cap, then the rest in daily-cap
  chunks. Every default size is clamped to the daily cap (a larger step becomes several cap-sized
  batches). `batches` overrides; a size above the cap is refused at plan.
- Completion: a campaign becomes `completed` only when every planned batch is reconciled, at least 48 h
  have passed since the last batch's `requested_at`, and a `status` ran after that point.
- A `not_blocked` campaign (any recipient without opt-in) is refused until one `strict` campaign has
  completed without a halt. Use one campaign per source group so `reason` is true for every recipient.
- Halt (per campaign, cumulative, at least 2 events): hard bounces ≥ 1 %, unsubscribes ≥ 0.5 %,
  complaints ≥ 0.1 %; a single complaint halts while under 1 000 sent. (Half of Brevo's suspension
  levels: 2 % hard bounces, 1 % unsubscribes, 0.2 % complaints.) A halted campaign needs a human
  (`send resolve --campaign`); `send run` refuses.
- Rates never go silent: the denominator is the provider's sent count when above zero, else the batch's
  `accepted_count`; each numerator is the larger of the provider count and the local outcome count
  (`campaign_recipients`), a missing provider count counts as the local one. Brevo statistics are read
  from `campaignStats` when `globalStats` is empty or zero.
- Reconciliation also writes `suppressions` (`source` = provider) for `hard_bounced` → `bounced`,
  `unsubscribed`, `complained`, so later campaigns exclude them even if the account-wide pull misses them.
- `status` re-exports reports only for batches whose statistics changed since `reconciled_at` (rate limit);
  a list whose membership no longer matches `accepted_count` gets a note, not an error.

## Delivery state machine

`pending → list_created → import_submitted → import_verified → campaign_created → send_requested →
submitted`, or `needs_human` / `failed`. Core writes the journal (`campaign_batches` or `campaign_tests`)
after every step the adapter reports through `save`, before the next one.

- Creates look up the deterministic name first, so a create whose answer was lost is not repeated.
- After the import, the adapter polls the process and proceeds only when the list holds at most the
  planned count; fewer is fine (the difference is marked `skipped` by core after `results`), more is
  `failed`.
- A lost import answer (the request may have reached the provider, but no process id was saved) is
  resolved by importing the same recipients into the same delivery list again and polling the new
  process: list membership is a set, the import sends nothing, so repeating it is harmless. The adapter
  saves `provider_state.import_started_at` before the import request, so a resume knows an import may be
  in flight.
- An import that leaves 0 contacts in the list (or fewer than planned, for a test) is `failed` before any
  campaign is created. Imports use `updateExistingContacts: true` so contacts already known to the
  provider join the list; only the email (and the name attribute when used) is sent.
- A definite rejection of the send request (4xx other than 429) reads the campaign status: still a draft
  → `failed` with the code as note; otherwise `submitted`.
- A new test may start while earlier tests are `failed` or `needs_human` (only test recipients are
  affected). Re-planning a campaign with an unfinished batch checks only that batch's hash.
- The send request is never retried automatically. From `send_requested` the adapter only reads the
  campaign status: still a draft → `needs_human`; anything else → `submitted`.
- Per-recipient outcomes come later through `results` (`send status`).
- Rate limits: campaign endpoints allow about 100 requests per hour; poll sparingly and honour the
  provider's reset header.

## Brevo endpoints (adapter)

Account `GET /v3/account`; senders `GET /v3/senders`; domain `GET /v3/senders/domains/{domain}`;
attributes `GET /v3/contacts/attributes`; lists `GET/POST /v3/contacts/lists`, `DELETE
/v3/contacts/lists/{id}`; import `POST /v3/contacts/import` then `GET /v3/processes/{id}`; campaigns
`GET/POST /v3/emailCampaigns`, `POST /v3/emailCampaigns/{id}/sendNow`, `GET /v3/emailCampaigns/{id}`;
results `POST /v3/emailCampaigns/{id}/exportRecipients` (`hardBounces`, `softBounces`, `unsubscribed`)
then `GET /v3/processes/{id}`; suppressions `GET /v3/contacts?modifiedSince=…` (`emailBlacklisted`) and
`GET /v3/smtp/blockedContacts` (reason codes, compared case-insensitively without separators:
`unsubscribedVia*` → `unsubscribed`, `hardBounce` → `bounced`, `contactFlaggedAsSpam` → `complained`,
`adminBlocked` and unknown → `manual`; the window ends tomorrow UTC). A collection that omits both its key
and `count` is empty. The campaign create body carries no `type` field. A blocklisted address without a known reason is stored as
`manual` with note `provider-blocklist`. Endpoint details not confirmed by tests against a real account
are marked in the adapter README.

## Records

`campaigns`, `campaign_plans`, `campaign_tests`, `campaign_batches`, `campaign_recipients`
(migration 0004). `suppressions` rows from a pull use `source = <provider>`; merges never remove them.
`mask-data` hashes `campaign_recipients.email`; `query` treats the campaign tables' ids, states, counts and
timestamps as safe, and the email column as masked.

Delivery journals, test approvals and suppression pull cursors carry an account reference. Brevo derives
it from the account email returned by `GET /account` using HMAC-SHA256 keyed with `MASK_HMAC_KEY`.
The reference stays the same when rotating the Brevo API key for the same account. Changing the
account email or masking key changes the reference. Delivery operations refuse a mismatched reference,
and a legacy delivery that needs provider access is marked `needs_human`. A legacy cursor requires
human review. A test approval must match both the campaign content hash and the current account.
Run `send test` again if there is no matching approval.
