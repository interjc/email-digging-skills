---
name: outreach-compliance
description: Reviews an outreach audience, message and provider path against consent and delivery requirements. Use before planning any campaign or exporting a contact list meant for mailing.
---

# outreach-compliance

## Purpose

Record whether a proposed audience and message can proceed to planning or local export for mailing.

## Preconditions

- Use an initialized, git-ignored workspace and a merged database. Merge pending override changes before using the counts.
- For the planned SES Tokyo path, verify affirmative opt-in during local review. Record Worker opt-out and SES feedback reconciliation as pending delivery checks until the integration exists. See the [platform audit](../../docs/outreach/platform-selection.md#planned-delivery-path).
- Identify the campaign ID, proposed message, recipient criteria and intended provider path. For a new send campaign, run the local `send init` before creating the review file. For an export-only review with no campaign, use a separate local ID.

## Commands

Map the request to [S0–S3](../../docs/outreach/segmentation.md). Use counts to check the proposed list and filters. Tag names below are examples only. Use the same `--workspace` path on each command if working outside the default workspace.

```sh
node scripts/query.ts --preset tags
node scripts/query.ts --preset sendable --list strict --tag event-only --limit 1
node scripts/export-list.ts --list strict --tag paid-any --dry-run
```

For a combination of export filters, use `export-list --dry-run` with the intended flags or `--spec`. Use [query-list](../query-list/SKILL.md) for aggregate SQL checks. Check strict-list overlap for S2 and S3. For campaign counts, mirror `list`, `tags` and `exclude_tags` using `--list`, `--tag` and `--exclude-tag`. The final send plan applies additional gates.

## Reading the output

- Check masked totals and any selection or freshness warnings. Tag totals can overlap. Use the count for the combined filters instead of adding individual tag counts.
- Fill the [campaign checklist](../../docs/outreach/compliance-checklist.md) with a status, reason and evidence reference for each item. Use the [platform audit](../../docs/outreach/platform-selection.md) to identify terms and delivery checks for the intended path.
- Save the completed checklist to `workspace/campaigns/<id>/compliance.md` in the active workspace. For an export-only review, create the local record directory if needed. Keep the checklist outside version control and store only masked counts and evidence references.

## Human decisions and where they live

The maintainer records S2 eligibility and resolves any red item. Stop before `send plan` or the mailing export on red and ask the maintainer to resolve it. Refresh the checklist when the audience, message or sending path changes. Keep consent and suppression decisions in the workspace overrides.

## Never do

Keep raw addresses, consent evidence and exports out of the conversation. This skill performs local review only. It never sends, uploads contacts or authorizes sending.
