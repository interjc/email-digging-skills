# R8 result: review of D38 and D39 (Fable 5.2 on OpenCode, 2026-11-28)

Brief: [R8-review-sending.md](R8-review-sending.md). Adopted in full by the director (maintainer's rule:
"拿不准的 … 以他的推荐为准"); the resulting spec is [docs/design/sending.md](../../design/sending.md) and the
D38 row in [phase-1.md](../../design/phase-1.md). Brevo facts were checked against Brevo's public docs by the
reviewer unless marked *unsure*.

## Answers

1. **Marketing or transactional path: campaigns for every marketing send; no `/smtp/email` in v1.**
   Brevo adds the unsubscribe footer and one-click `List-Unsubscribe`, hosts the unsubscribe page and applies
   its blocklist at send time, so no endpoint is needed. Brevo classes promotional mail as marketing and
   suspends separately for bad transactional results; per-recipient idempotence (`headers.idempotencyKey`,
   UUID, 30-minute TTL) does not outweigh that. Test sends: the same pipeline against a seed list of the
   configured test recipients (`sendTest` is limited to 50 a day and appears to need existing contacts,
   *unsure*).
2. **A fresh Brevo list per campaign batch, never a synced master list.** The list equals the hashed
   audience and local suppressions hold by construction; Brevo's copy is disposable. Push email only, plus
   one name attribute when the content uses `{{name}}` (check it exists first: import silently ignores
   unknown attributes). No tags or sources. Never set `emailBlacklist`; Brevo's blocklist is per contact
   across the account. Delete old lists after reconciliation, with human approval (list quota about 300,
   *unsure*). *Unsure*: whether re-import can clear a blocklist flag, and whether
   `updateExistingContacts: false` still adds existing contacts to the list; test on a scratch account.
3. **Keep plan → test → run and add five checks.** `run` requires a recorded test of the same content hash.
   `plan` refuses when overrides are newer than the last merge (`suppressions.yaml` reaches the database only
   at merge, so a fresh manual suppression would otherwise get mail). Always exclude `typo_suspect`, even on
   `not_blocked`. A first-send cap and batches (see 6). `run` holds the workspace lock. Quiet hours: a config
   window applied through `scheduledAt`, warning only.
4. **A journaled state machine per batch**: `list_created → import_submitted(processId) → import_verified →
   campaign_created(provider_ref) → send_requested → sent | suspended`. Write the next state before each
   external write; deterministic list and campaign names, so an ambiguous create is looked up, not repeated.
   After import, poll the process and proceed only if the list size is at most the planned count; record the
   difference as `skipped`. Never retry `sendNow` automatically; on an unclear result read the campaign
   status: `draft` → ask the human, anything else → treat as sent (status names *unsure*). Recipients need a
   `submitted` status; per-recipient results arrive later through `exportRecipients`. Campaign endpoints
   allow 100 requests an hour: poll sparingly, honour `x-sib-ratelimit-reset`. (Transactional, if ever: one
   idempotency key per chunk, retry 429/5xx with the same key inside 30 minutes, then reconcile.)
5. **Polling only (webhooks need a public URL).** `GET /contacts?modifiedSince=` with `emailBlacklisted`;
   `POST /emailCampaigns/{id}/exportRecipients` (`hardBounces`, `softBounces`, `unsubscribed`) then
   `GET /processes/{id}`; `GET /smtp/blockedContacts` for reason codes; campaign statistics for rates. No
   per-address complaint export for campaigns (*unsure* whether `blockedContacts` covers them): store a
   blocklisted address with no known reason as suppressed, with a note. Instead of "pull older than 24 h":
   `run` pulls first and stops if the audience changed; the next batch needs at least 24 hours since the
   previous send plus a pull after that point.
6. **Event-only contacts: a separate campaign, after one clean send to the strict list.** Brevo suspends
   above 2 % hard bounces, 1 % unsubscribes or 0.2 % complaints; it tests a random subset of new contacts for
   1–3 hours, and a second suspension can be permanent. Halt at half those rates, cumulative per campaign:
   hard bounces ≥ 1 %, unsubscribes ≥ 0.5 %, complaints ≥ 0.1 %, with at least 2 events, except that one
   complaint halts under 1 000 sent. Batches 200 → 500 → rest; 48 hours after the first, then 24 hours. A
   required `reason` in the frontmatter, rendered in the body; one campaign per source group so the line is
   true for every recipient. Never-mailed addresses older than about 6 months need verification or an
   explicit `--accept-unverified`.
7. **A sibling `Sender`, a named export from the same `providers/<name>/index.ts`.** `loadProvider` requires
   both `Provider` methods and Listmonk stays export-only. Core owns audience, gates, hashes, batches,
   thresholds and records; the adapter owns `preflight`, a resumable `submit(delivery, state)` returning
   opaque provider state for core to persist, `status`, and per-recipient `results`. Fits Amazon SES too.
   The context needs `fetch`, config and a state saver.
8. **D38: list duplicates by default, with two fixes; coverage check, not parsing; run it in both places.**
   Identical rows stack nothing, but `occurrences` doubles and `same_address_rows.groups` counts every
   address, which hides the real D36 signal: do not count rows identical to the representative. File order
   is the recency tiebreak, so a column-subset twin listed last becomes the representative and every contact
   gets `_merged_rows`: the draft must put the fuller file last and say so. Coverage check rather than
   parsing (pages repeat the CSV rows, have no column semantics, may hold third-party addresses). One shared
   function in `add-source` and staging, results in `stats.json` and the report. An acknowledgement key in
   `meta.md`, or the warning becomes permanent noise.
9. **Also needed.** A read-only preflight in `plan`: `GET /account` (plan, credits, daily cap),
   `GET /senders`, `GET /senders/domains/{domain}` (verified, authenticated, DKIM/DMARC), plus a local DNS
   check of SPF and DMARC. Refuse a freemail From address. Free plan: 300 mails a day as the default cap.
   Shared IPs need no IP warm-up; the batches are the domain warm-up. Content check: sender name and a
   postal or contact line (Japan's display duties; not legal advice).

## Defects and risks in the drafts

- `send test --to <address>` puts a real address into the agent's context and shell history: use an alias.
- `sent` cannot be known from `sendNow`: status model needs `submitted` plus reconciliation.
- `campaigns` needs a child table for batches (per-batch list, campaign reference, state).
- Coverage false positives: image names with a scale suffix (`logo` + `@2x` + `.png`); drop matches whose "TLD" is a file extension.
- Coverage gaps: "text files only" misses XLSX or SQLite in a subdirectory; reuse the staged-email scanner
  and report unscanned files by count and extension.
- Coverage output: per-row page file names are often people's names; print counts only.
- Coverage comparison: include rejected and excluded addresses, or an excluded test account reads as
  missing forever.
- `loadMeta` accepts only names directly in the source directory: say "move or re-export it", not "list it".
- Role addresses stay, but `plan` should print their count (`abuse@`, `postmaster@` invite complaints).
- Brevo's help says marketing mail needs explicit consent; the loose list is the maintainer's call, but the
  cost of a miss is the account.
- `messageVersions` limits differ between Brevo pages (2 000 recipients and 99 per version, versus 1 000).
- Stale docs: `consent-policy.md` ("Phase 1 only writes a local dry-run CSV"), `schema.md` (`sync_log`),
  `providers/README.md`, requirements §7 need updating with D39.
