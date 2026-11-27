# R8 brief: design review of D38 (read every data file) and D39 (sending through a provider, Brevo first)

You are a reviewer. Give a recommendation for each question; do not edit any file and do not run
state-changing git. Never read `workspace/`, `.env`, `.env.*` (except `.env.example`) or `config.yaml`
(except `config.example.yaml`). You may read anything else in the repository. Use public Brevo API
documentation from memory or the web if your tools allow it; say which facts you are unsure of.

## Context

Read `AGENTS.md`, `docs/init/REQUIREMENTS.md` (§7 providers, §10–§13), `docs/design/phase-1.md`
(D15, D23, D30, D33, D36, D37), `docs/consent-policy.md`, `docs/schema.md`, `scripts/lib/types.ts`
(`Provider`, `ProviderContext`), `scripts/export.ts`, `providers/README.md`, `providers/listmonk/`,
`scripts/add-source.ts`, `scripts/lib/meta.ts` (`listSourceDir`), `scripts/lib/stage.ts`.

The maintainer's new decisions (2026-11-28), not up for review:
- Contacts that only come from event sources (consent basis `transactional`) get a tag and go on the
  loose list (`v_not_blocked`); the maintainer treats them as people interested in new offers.
- Role addresses (info@ and the like) stay.
- The first cleaning of a source must read **every file that may hold data**, then merge, total and
  dedupe. Today a suspected duplicate file is written commented out in the `meta.md` draft, and
  subdirectories and `.md` files are ignored.
- No encryption for local backups; gitleaks plus the staged-email scan guard the repository.
- Listmonk moves to the TODO list. The maintainer will instead hand over sending-provider resources
  (mainly Brevo, maybe others later) and wants the agent to run the sending, so the repository needs a
  maintained sending skill and scripts.

Typical shape of the real data: a few thousand contacts, one person sending; no web server runs (it is a
local CLI pipeline), so there is no self-hosted unsubscribe endpoint.

## D38 draft: read every data file

1. `add-source` drafts list **every** data file in `files:`. A suspected duplicate stays listed, with a
   comment `# same headers and rows as <file>`; D36 already merges the same address across files of one
   source, so a duplicate adds no contact and only stacks nothing (identical rows collapse).
2. Coverage check. Some exports (for example Notion database exports) put one `.md` page per row in a
   subdirectory, plus attachments. The pipeline keeps not parsing them as data, but staging (and
   `add-source`) scans unlisted files and subdirectories (text files only, size-capped) for address-like
   strings, normalizes them, and reports counts only: files scanned, addresses found, and addresses not
   present in the listed files of that source. More than zero → a warning that asks a human to export or
   list the missing data.

## D39 draft: sending

- Provider plugins keep `pushContacts` / `pullSuppressions`; sending is a new optional capability on the
  `Provider` interface (or a sibling `Sender` interface), first implemented by `providers/brevo/`.
  Listmonk stays export-only.
- Campaign content is human-written and lives in the workspace: `workspace/campaigns/<id>/campaign.md`
  (frontmatter: provider, list `strict` | `not_blocked`, `tags` any-of, `exclude_tags`, subject,
  preheader, from / reply-to (defaults in `config.yaml`), `max_recipients`) plus `content.html` and
  `content.txt`. Personalization limited to `{{name}}` with a fallback.
- Commands (new `scripts/send.ts`, skill `send-campaign`):
  1. `send plan <id>`: resolves the audience from the database (list view, tag filter, minus suppressed,
     minus already sent for this campaign), checks content (subject, sender, an unsubscribe placeholder or
     the provider's own footer, broken placeholders), prints masked counts by tag and domain and a few
     masked samples, writes `output/campaigns/<id>/plan-<ts>.json` with an audience hash, a content hash
     and the count, and prints a plan id. No network except optional read-only provider checks.
  2. `send test <id> --to <address from config>`: sends only to the configured test recipients.
  3. `send run <id> --plan <plan id> --confirm <count>`: refuses when the audience or content hash changed
     since the plan, the plan is older than 24 h, the count is above `max_recipients` or the provider's
     daily cap, or the last suppression pull is older than 24 h. The agent asks the human before 2 and 3
     (AGENTS.md data rule 4).
  4. `send pull`: provider → local `suppressions` (unsubscribed, hard bounce, complaint), recorded in
     `sync_log`.
- Records: migration 0004 with `campaigns` (id, provider, provider_ref, content_hash, plan_hash, status,
  timestamps) and `campaign_recipients` (campaign_id, email, contact_id, status queued | sent | failed |
  skipped, provider_message_id, attempted_at, error_code), unique (campaign_id, email), so a run resumes
  without sending twice.
- Secrets: `BREVO_API_KEY` in `.env`. Sender identity, daily cap and test recipients in `config.yaml`.
- Tests mock `fetch`; no network in tests.

## Questions (answer each with a recommendation and one or two sentences why)

1. Brevo has a marketing path (contact lists + email campaigns: import contacts into a list, create a
   campaign, `sendNow`; Brevo adds its unsubscribe footer and keeps its own blocklist) and a transactional
   path (`/smtp/email`, optionally batched with `messageVersions`). Which should marketing sends use, and
   is the other one still useful (test sends, small batches)? Consider Brevo's terms, unsubscribe handling
   without our own endpoint, `List-Unsubscribe` / one-click requirements of large mailbox providers,
   per-recipient idempotence and resumability.
2. If the marketing path: push the full sendable list once and keep it in sync, or a fresh Brevo list per
   campaign holding only that audience? Which attributes to push (minimize personal data: email, name,
   tags?), and how do we stop Brevo's copy drifting from the local database (the local db stays the only
   source of truth; unsubscribes made at Brevo must come back)?
3. Is the plan → test → run gate with plan id, hashes, typed count and freshness checks enough, too much,
   or missing something (for example a hard cap on the first send to a list that was never mailed, staged
   rollout by batches, quiet hours)?
4. Idempotence and failure: with the marketing path the send is one API call for the whole campaign. How
   should the records and the resume logic look (store the Brevo campaign id, check its status before any
   retry, never call `sendNow` twice)? With the transactional path, what batch size, pacing and retry
   policy on 429 / 5xx?
5. Feedback loop: which Brevo endpoints or webhooks give unsubscribes, hard and soft bounces and spam
   complaints for a CLI with no server? Is "refuse to send when the last pull is older than 24 h" right?
6. The loose list now includes event-only contacts (maintainer's decision). Mechanically, what should the
   tool do for a first send to such a segment (separate campaign, smaller first batch, a line saying why
   they get the mail, watching bounce and complaint rates and stopping above a threshold)? Give numbers if
   you recommend thresholds.
7. Interface: optional methods on `Provider`, or a separate `Sender` interface registered from the same
   `providers/<name>/index.ts`? Keep it general enough for Amazon SES or others later.
8. D38: list duplicates by default (as drafted) or keep them commented out but require an explicit
   decision? Coverage check for subdirectory pages as drafted, or parse such pages as data? Where should
   the check run (add-source, staging, both)?
9. Anything else missing or wrong (bounce-rate control before the first send, requirement §13's paid
   verification, warm-up, sender domain authentication SPF / DKIM / DMARC checks the tool could run).

## Report

A numbered list: question, recommendation, reason. Then a short list of defects or risks in the drafts.
Keep it under about 1200 words.
