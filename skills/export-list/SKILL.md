---
name: export-list
description: Turn a plain-language audience request into a reviewable filter spec and export matching contacts to a local CSV, JSON, or JSONL file. Use when the maintainer asks for a filtered contact list or a count before exporting one.
---

# Export a filtered contact list

Use the initialized workspace and its merged database. Follow [AGENTS.md](../../AGENTS.md)
and the [masking rules](../../docs/masking.md).

1. Map the request to existing tag and source names. Use masked `query-list` presets such as
   `tags` and `sources` to confirm the available names. Use the strict list by default. Select
   `not_blocked` only at the maintainer's explicit request. It can include contacts with
   unknown consent. Typo suspects require both `not_blocked` and `include_typo_suspects: true`.
2. Save the proposed YAML under `workspace/filters/<name>.yaml` in the active workspace.
   Translate relative dates to explicit bounds. For “paid members active in 2026, no role
   addresses,” a spec could look like this if the workspace has both tags.

   ```yaml
   name: active-paid-members
   all_tags: [paid, member]
   active_since: '2026-01-01'
   active_before: '2027-01-01'
   no_role: true
   fields: [email, name]
   ```

3. Run the dry run. Always show the effective spec and the dry-run counts to the maintainer.
   Include any freshness warning. Wait for approval of that selection before generating the
   export. If the selection changes, show the revised spec and counts for approval.

   ```sh
   node scripts/export-list.ts --workspace /path/to/workspace --spec /path/to/workspace/filters/active-paid-members.yaml --dry-run --json
   ```

4. Reuse the approved spec and flags, omitting `--dry-run`. Report the paths and counts.
   The command writes the export and its metadata sidecar under `output/exports/`. Keep both
   local. Never open the exported contact file into agent context. The export gives no permission
   to upload addresses or send mail. Apply the [outreach rules](../../docs/outreach/) to decide
   which segment may receive which message.

## Spec and flags

CLI flags replace the corresponding YAML values. YAML accepts underscores or hyphens in
option names. Different filters combine with AND. Within `tag`, `source`, `kind`, `domain`,
and `locale`, any value can match. `all_tags` requires every listed tag. Exclusions reject
a contact that matches any listed excluded value. Use YAML lists or repeat the CLI flag.

| YAML keys | Meaning |
|---|---|
| `list`, `include_typo_suspects` | Base list and explicit typo-suspect opt-in. Suppressed, denied, excluded and orphaned contacts are ineligible. |
| `tag`, `all_tags`, `exclude_tag` | For example, match any of `[plan:pro, plan:team]`, require `[member, paid]`, or exclude `[test]`. |
| `source`, `exclude_source`, `kind` | Match source membership or source kinds `product`, `event`, `other`. |
| `domain`, `exclude_domain`, `locale` | Exact values, compared without case. |
| `no_role`, `has_name` | Exclude role addresses or require a non-blank name, respectively. |
| `consent` | `granted` requires a resolved contact-level grant from at least one source. Other eligible contacts have status `unknown`, including those eligible through source opt-in alone. |
| `active_since`, `active_before` | Latest source activity, using each source's first-seen date when its last-seen date is missing, then falling back to the contact's first-seen date when no source has activity. |
| `first_seen_since`, `first_seen_before` | Contact first-seen date. For both date filters, `since` is inclusive and `before` is exclusive. Use ISO dates or timestamps. Dates and timestamps without an offset use UTC. |
| `limit`, `sample`, `seed` | Limit caps the result. Sample requires a seed and gives a deterministic order for the same selection and seed. If both sizes are set, the smaller caps the result. Unsampled exports use email order. |
| `format`, `fields`, `name`, `bom` | Format defaults to CSV. Fields default to `[email, name]`; other fields are `locale`, `email_status`, `sources`, `tags`, `first_seen_at`, `last_seen_at` (latest activity), and `consent`. For CLI fields, pass a comma-separated list. Use an ASCII label in `name` and enable `bom` for Excel CSVs. |

Counts reflect the final selection, including any limit or sample. A contact can count toward
several tags and sources. The sidecar records the effective spec, counts, SHA-256, merge run ID,
export time and freshness. If overrides changed since the last successful merge, the command
warns and marks the export stale. Pending blocks can narrow a stale selection. Run
`clean-and-merge` and preview again to use the updated snapshot.
