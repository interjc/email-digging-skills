# Cleaning and merge rules

Keep original files read-only. The scripts write staging and reports under `workspace/output/`.
Record human decisions in `workspace/overrides/`, not in an input file or the database.

## Source directory contents

Only regular files directly under `resources/<source>/` are data candidates. Subdirectories
are not parsed as tables; `meta.md`, `meta.draft.md`, `NOTES.txt` and all `.md` files are
never data.

`add-source` detects both exact duplicates (same header set and same multiset of rows,
ignoring column and row order) and column-subset twins (a file whose columns are a strict
subset of another file's and whose rows, projected onto the shared columns, form the same
multiset). Files with the same headers but different rows are not duplicates.

Under D38, `add-source` lists suspected duplicates by default so every file that may hold
data is read and merged by address:

- Exact duplicates are marked with
  `# same headers and rows as <file>; read anyway, merged by address (D38)`.
- Because file order is the recency tiebreak (later = newer, D36), a column-subset twin
  is placed **before** the fuller file with more columns and marked with
  `# same rows as <file> with fewer columns; listed first so <file> stays the representative`.

The metadata loader warns about unlisted data files, and staging reads only the files
listed in `meta.md`. Both `add-source` and staging run a coverage check over unlisted
files and subdirectories (text encodings, XLSX and SQLite; unreadable images and unknown
binaries are counted by extension, with a 20 MB per-file cap and 20,000-file cap). Matches
whose trailing segment is a file extension (such as scale-suffix image names) are ignored.
Found addresses are compared against the source's staged addresses, rejected values
(normalized when possible) and `overrides/exclude.yaml`. Output prints counts only —
subdirectory file names and addresses are never printed. When unread files contain
addresses missing from the read files, the pipeline warns to move or re-export that data
as a listed file, unless `coverage_ack: { missing: <n>, note: <text> }` in `meta.md`
covers the count. See [the metadata template](meta-template.md#source-directory-contents).

## Encodings

For text inputs, resolve the encoding in this order:

1. Use the non-`auto` encoding from `meta.md` (`encodingHow: meta`). A decode error is a hard
   error, not a reason to try a different encoding.
2. If there is a byte order mark (BOM), use it (`encodingHow: bom`): `EF BB BF` means
   `utf-8-sig`, `FF FE` means `utf-16le`, and `FE FF` means `utf-16be`.
3. Try `utf-8`, `cp932`, then `gb18030` with fatal decoding (`encodingHow: detected`). If
   UTF-8 fails and both CP932 and GB18030 decode, prefer the better header synonym match.
   If that ties, kana (`U+3040`–`U+30FF`) favors CP932. List every successful candidate in
   try order and ask a human to confirm every detected result.

CP932 is common in Japanese Excel CSV exports. Node's `TextDecoder` uses the WHATWG
`shift_jis` label for Windows-31J, which supports characters such as `①`, `㈱` and `髙`.
GB18030 handles Chinese exports, including four-byte sequences. Excel's “Unicode Text”
export is typically UTF-16LE TSV.

Decode text in Node with `TextDecoder(label, { fatal: true })`. Write decoded text as UTF-8
without a BOM under `output/staging/<source>/_decoded/` for DuckDB to read. Do not rely on
DuckDB to decode non-UTF-8 text: its GB18030 table rejects four-byte sequences. XLSX and
SQLite inputs do not have a resolved text encoding.

## Email normalization

1. A null, missing or whitespace-only cell yields one rejection with reason `empty`.
2. Apply Unicode NFKC to the address and add `width_normalized` if it changes the address
   part. Remove `U+200B`–`U+200D`, `U+2060`, `U+FEFF`, `U+00AD` and control characters.
   Trim whitespace (including `U+3000`). Strip `mailto:` regardless of case and surrounding
   angle brackets, double or single quotes, parentheses and square brackets. For
   `Name <addr>`, keep the address.
3. Split multiple addresses on commas, semicolons, `、`, `，`, `；`, the pipe character,
   newlines and whitespace. Two or more non-empty parts get `split_from_multi`.
   Collapse duplicate parts within the cell.
4. Lowercase the entire address. Keep dots and `+tag` aliases distinct; do not apply
   Gmail-style dot or plus folding.
5. Validate the syntax below. Reject failures as `invalid_syntax` with no normalized
   address. Keep the original input for review.
6. Flag a leading, trailing or consecutive dot in the local part as `legacy_mobile_dots`.
   These addresses still pass syntax validation.
7. Look up the local part before any `+` in
   [`scripts/lib/rules/role-locals.json`](../scripts/lib/rules/role-locals.json). If it
   matches (for example `info` or `support`), flag `role_address` and set status `role`.
   Do not discard role addresses.
8. Flag suspected domain typos in three offline steps (first match wins):
   - Exact domain table in [`scripts/lib/rules/domain-typos.json`](../scripts/lib/rules/domain-typos.json).
   - Suffix rules below (`.co.jo`, `.ne.jo`, `.or.jo`, `.con`, `.cmo`, `.comm`, `.nett`).
   - Curated provider-distance matching in [`scripts/lib/email/providers.ts`](../scripts/lib/email/providers.ts)
     against [`scripts/lib/rules/providers.json`](../scripts/lib/rules/providers.json): skip any domain already
     in `providers` or `known_real`; find providers at Damerau-Levenshtein (Optimal String Alignment) distance
     exactly `1` from the full domain; suggest only when there is a single candidate, that candidate is not at
     distance `1` from any other provider, the label count matches, and the first differing label has at least
     `5` characters in the candidate.
   A match yields status and flag `typo_suspect` and suggests the same local part with the corrected domain.
   Do not apply any correction automatically.

Syntax: exactly one `@`, total length at most 254 characters, and a local part of 1–64
characters from this set:

```text
A-Za-z0-9.!#$%&'*+/=?^_`{|}~-
```

The domain has at least two non-empty labels containing only lowercase ASCII letters,
digits or hyphens. A label cannot start or end with a hyphen. The final label has at least
two letters and contains letters only.

Suffix suggestions: `.co.jo` → `.co.jp`, `.ne.jo` → `.ne.jp`, `.or.jo` → `.or.jp`,
`.con` / `.cmo` / `.comm` → `.com`, and `.nett` → `.net`. For example, `member@example.con`
suggests `member@example.com`. Status precedence is `typo_suspect`, then `role`, then
`valid`; keep both flags when both rules match.

Optional DNS triage (`node scripts/check-domains.ts [--dns]`): reads undecided `typo_suspect`
contacts and writes `output/reports/domain-check.yaml` without touching `workspace/overrides/`.
Without `--dns`, no network calls are made and every suspect is listed as **ambiguous**. With
`--dns`, bare domains (never local parts) are queried through the host's DNS resolver per
RFC 5321 §5.1 (MX, falling back to A/AAAA on `ENODATA`) and RFC 7505 (null MX `0 .` refuses).
A suspect is **obvious** (pre-filled `action: accept` with DNS evidence in `note`) only when
the typed domain refuses mail and the suggested domain accepts mail; all other cases (typed
domain accepts mail, suggested domain refuses, or temporary DNS errors such as `ETIMEOUT` /
`ESERVFAIL` / `ECONNREFUSED`) are **ambiguous** (`action: null` with the reason). A human still
decides every fix by copying agreed entries into `workspace/overrides/typo-decisions.yaml`.

## Dates

Accept `YYYY-MM-DD`, `YYYY/MM/DD`, `YYYY/M/D`, `YYYY.MM.DD`, and `YYYY年M月D日`.
Each may be followed by ` H:mm[:ss]`. Also accept ISO-8601 datetimes and, in a date column,
Excel serial numbers from 1 to 100000 in the 1900 date system.

Form exports can use `MMMM D, YYYY h:mm A` or `MMMM D, YYYY`, with a full English month name
or a three-letter abbreviation. For example, `June 28, 2025 11:46 AM`, `Jun 28, 2025 11:46 AM`,
`June 28, 2025` and `Jun 28, 2025` are valid. Month names are case-insensitive. On the
12-hour clock, 12 AM becomes hour `00` and 12 PM becomes hour `12`.

Output `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm:ss` without timezone conversion. Unparseable
dates become null; the original field value stays in `raw_fields`.

## Column detection

Use explicit `meta.md` mappings first. Compare headers after NFKC, lowercasing, and removing
spaces, underscores and hyphens.

| Standard field | Header synonyms |
|---|---|
| `email` | email, e-mail, mail, mailaddress, emailaddress, メール, メールアドレス, eメール, 邮箱, 电子邮件, 邮件地址, 电邮 |
| `name` | name, fullname, displayname, username, 氏名, 名前, お名前, 姓名, 名字, 用户名, 联系人 |
| `created_at` | createdat, created, registeredat, signupdate, signedupat, joined, date, 登録日, 登録日時, 申込日, 申込日時, 作成日, 注册时间, 注册日期, 创建时间, submissiontime, submittedat, 提交时间 |
| `last_seen_at` | updatedat, lastseen, lastlogin, lastloginat, lastactive, 最終ログイン, 最終ログイン日時, 更新日, 更新日時, 最后登录, 最后登录时间 |
| `locale` | locale, language, lang, 言語, 语言 |
| `consent` | consent, newsletter, optin, subscribe, subscribed, marketing, メルマガ, メルマガ配信, メールマガジン, 配信希望, ニュースレター, 订阅, 订阅邮件, 接收邮件 |

`Submission time` and `Submitted at` normalize to exact `created_at` synonyms. An explicit
mapping has confidence `1.0`, an exact synonym match `0.9`, and a synonym contained in a
header `0.7`. If the email header cannot be identified, check the first 200 non-empty
values per column after NFKC. Pick the column with the highest share containing `@` if
that share is at least 50%. This is `content_sniff`; confidence is the share.

Use and report mappings below `0.8` for review. If no email column can be found, skip that
file, report an error and fail the run without changing the database. Invalid `meta.md` also
stops the run before database changes.

## Dedupe and merge

Stage each source as `rows.parquet`, `rejected.parquet` and `stats.json`. One staged row
represents one usable address candidate, so a split cell can produce more than one row.
Count extra normalized occurrences within each file. Keep empty, invalid and excluded
entries as rejections for review rather than modifying the inputs.

Upsert one contact per normalized email, across files and sources, preserving its ID and
all current source tags. Keep the raw email and original fields from the representative
row for each contact and source. Keep source first- and last-seen dates from date columns
or null when no usable date is available.

For names and other merged profile fields, take the first non-empty value in the resolved
source order. Listed sources follow `sources.priority` from highest to lowest. Unlisted
sources follow them, newest `exported_at` first, then by name.

Resolve consent separately for each source. Newest file wins; a denial wins a conflict
within the same file. See [consent policy](consent-policy.md) for value matching and evidence.
Back up the existing database before merging. Mark addresses missing from all sources as
orphaned, rather than deleting them. See [merge lifecycle](schema.md#merge-lifecycle) for
which tables are rebuilt and which keep history.

Representative row for each (address, source): the newest file wins, judged by a `YYYY-MM-DD`
date in the file name; files without a date rank below dated ones, in their `meta.md` order
(later = newer). Within the file, the latest activity wins (`last_seen_at`, else `created_at`), so
when one person registered twice under different user ids, the latest user is the representative
(D36). Rows with no dates fall back to the later row number; this is only a deterministic
tiebreak, because export order does not reliably say which account is newer. Contact-level
`first_seen_at` is the earliest `first_seen_at` over all of the contact's sources.

Rows of the same address in one source are merged into one `contact_sources` row (D36):

- `name` and `locale` take the first non-empty value in that recency order, so an empty name on the
  latest user is filled from an older one. Across sources, source priority still decides.
- `raw_fields` is the representative's original columns plus `_merged_rows`: for each other row,
  most recent first, `{file, row_number, fields}`, where `fields` holds only the values that differ
  from the representative. Rows with the same differences are kept once. At most 20 entries are
  kept, and the rest are counted in `_merged_rows_omitted`. If a source has a real column named
  `_merged_rows`, its rows are not stacked, and the merge warns once.
- Consent is not "latest user wins". The newest file decides, and inside it one `denied` row blocks
  the address, even when a later registration said yes (D15). Use `overrides/consents.yaml` for a
  real exception.
- Markers that live only in `raw_fields`, such as a blocked or suspended flag, may sit on an older
  row inside `_merged_rows`. When you query for them, scan `_merged_rows` too, treat a marker on any
  row as applying to the address, and record it in `overrides/suppressions.yaml`.

## Tags

Tags (D37) are labels for filtering lists, such as "paid" or a course name. A human writes the
rules; the merge applies them on every run and stores the result in `contact_tags`.

**Source rules** live in the source's `meta.md`, under `tags:`. Each rule names an original column
(`field`, the header as it appears in `raw_fields`) and at most one test:

| Test | Matches when the cell… |
|---|---|
| (none) or `nonempty: true` | is not empty |
| `equals: <value or list>` | equals one of the values |
| `not_equals: <value or list>` | is not empty and equals none of the values |
| `gt`, `gte`, `lt`, `lte: <number>` | is a number (commas and currency signs ignored) in that range |
| `within_days: <n>` | is a date at most `n` days before the run (so the tag can change between runs) |

Text comparisons ignore case, full-width forms and surrounding spaces. A rule matches an address
when **any** of its rows in that source matches, so every user id of one address counts (D36).

A tag may contain `{value}`; then `map` is required and turns each cell value into the text put in
its place. A value missing from `map` gives no tag, and the merge warns with a count, never the
value. Cell values are never used as tag names directly.

```yaml
tags:
  - tag: plan:{value}
    field: Plan
    map:
      Free: free
      Pro (yearly): pro
  - tag: paid
    field: Paid Orders
    gt: 0
  - tag: active
    field: Last Login
    within_days: 90
```

**Derived rules** live in `overrides/tags.yaml`, a list applied in order after the source rules.
Every condition given must hold, and a later rule sees the tags of earlier ones:

| Key | Holds when the contact… |
|---|---|
| `any_tags`, `all_tags`, `none_tags` | has any, all or none of these tags |
| `any_sources`, `all_sources` | is in any or all of these sources |
| `min_sources` (+ optional `kind`) | is in at least this many sources (of that kind) |
| `none_kinds` | is in no source of these kinds (`product`, `event`, `other`) |

```yaml
- tag: paid-any
  any_tags: [paid, plan:pro]
- tag: free-only
  all_tags: [plan:free]
  none_tags: [paid-any]
- tag: events-2plus
  min_sources: 2
  kind: event
- tag: event-only
  min_sources: 1
  kind: event
  none_kinds: [product, other]
```

The merge warns when a rule's column is in no row of its source, and when a derived rule refers
to a tag no contact has or to an unknown source. `clean-and-merge` prints the contact count per
tag, and the run report has a tag table.

## Human overrides

Put each YAML list in the named file under `workspace/overrides/`. The scripts read the
files on every run. A missing file is an empty list. `note` is optional in every list.

**`typo-decisions.yaml`** — `action` is `accept` or `reject`. On acceptance, replace only the
normalized address, preserve the raw input, and flag `typo_accepted`. Rejection does not
apply the suggestion. `suggested` is optional.

```yaml
- email: member@example.con
  action: accept
  suggested: member@example.com
  note: Confirmed the corrected address.
- email: guest@example.co.jo
  action: reject
```

**`suppressions.yaml`** — `reason` is `unsubscribed`, `bounced`, `complained` or `manual`.
An inserted suppression stays in the database even if its entry is removed from YAML.

```yaml
- email: pause@example.jp
  reason: manual
  note: Do not send to this address.
```

**`consents.yaml`** — a human decision for one email and source. `status` is `granted`,
`denied` or `unknown`. The override is recorded as evidence.

```yaml
- email: reader@example.jp
  source: product-a
  status: denied
  note: Confirmed the recipient withdrew consent.
```

**`exclude.yaml`** — match a test account by exact email or a glob on normalized email.
Matches are rejected as `excluded_by_override`.

```yaml
- email: tester@example.jp
- pattern: 'test-*@example.jp'
  note: Test accounts.
```

Conflicting entries for the same key in one override file: the last entry wins and the report
warns. An exclusion matches either the address before or after an accepted typo correction.


**`tags.yaml`** — derived tag rules, not addresses. See [tags](#tags).

## Cleaning report

The scripts write Markdown and JSON under `output/reports/`. The report includes:

- Per file: rows read, empty email count, invalid count, number of cells split, in-file
  duplicates (extra occurrences), role address count and suspected typo count.
- Per file: encoding and column mappings, including confidence for the mappings. Highlight
  detected encodings and their candidates, and mappings to review.
- Across sources: number of addresses found in two or more sources, final unique contact
  count and the source-overlap matrix.
- Merge details when available: resolved source order, new contacts, newly orphaned
  contacts, backup path and counts of applied overrides.
- Masked samples of invalid entries and suspected typos (including masked suggestions).

A dry run has no merge results. See [masking](masking.md) for what can be displayed or shared.
