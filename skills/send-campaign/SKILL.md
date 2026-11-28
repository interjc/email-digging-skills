---
name: send-campaign
description: Scaffolds and previews marketing campaigns locally, then plans, tests, sends, and reconciles them through a configured sending provider. Use when preparing a campaign, sending an approved batch, reviewing delivery results, pulling suppressions, or cleaning up reconciled provider lists.
---

# send-campaign

## Purpose

Send a marketing campaign to a reviewed audience from the merged SQLite database
through a configured Sender. The local database records the plan, test, delivery
steps, recipient outcomes and suppressions.

## Preconditions

For the planned SES Tokyo and unsubscribe Worker integration, use `init` and `preview` for local preparation. The existing delivery commands target the Brevo adapter. [Sending roadmap](../../docs/TODO.md#sending)

- Use an initialized, git-ignored workspace. Merge changes to overrides before planning.
- Run [outreach-compliance](../outreach-compliance/SKILL.md) before `send plan`.
- Configure sender and test recipient aliases in the ignored `config.yaml`.
  See the [sending design](../../docs/design/sending.md).
- Follow the [consent policy](../../docs/consent-policy.md). A loose-list campaign
  needs a reason rendered in the HTML and a completed, unhalted strict campaign.

## Local campaign preparation

```sh
node scripts/send.ts init <id> [--list strict|not_blocked] [--sender <alias>]
node scripts/send.ts preview <id> [--name <sample>]
```

Edit the campaign files and use the generated preview to check the content. SES delivery support is planned.

## Existing Brevo command reference

```sh
node scripts/send.ts plan <id>
node scripts/send.ts test <id> --to <alias>[,<alias>] --confirm
node scripts/send.ts run <id> --plan <plan-id> --confirm <next-batch-count>
node scripts/send.ts status <id>
node scripts/send.ts pull
node scripts/send.ts cleanup <id> --confirm
node scripts/send.ts resolve <id> --batch <n> --as sent|not-sent --confirm
node scripts/send.ts resolve <id> --test <n> --as sent|not-sent --confirm
node scripts/send.ts resolve <id> --campaign resume|cancel --confirm
```

All commands accept `--workspace <path>` and `--json`. Exit `0` reports success,
`1` an operational error, and `2` a gate refusal. A plan can show preflight
problems while still returning the masked counts and plan ID.

## Reading local previews

- Initialize the campaign, then edit `campaigns/<id>/campaign.md`, `content.html`
  and `content.txt`. Replace the sender name and contact or postal address in the footer.
- Run preview to write `output/campaigns/<id>/preview.html` and `preview.txt` locally.
  Without `--name`, the preview uses each placeholder's fallback. Show the local
  preview paths and any warnings to the human. Fix any problems and run preview again.

## Existing Brevo delivery workflow

- Plan the audience and wait for the human's approval before you run `send test`.
  After the test, run the approved batch, check status and pull suppressions before
  the next batch. Each confirmed run checks previous batches for delivery problems
  before it requests one batch.
- A newer plan, changed content, an expired plan or a changed batch audience
  requires a current plan. Changed content also needs a submitted test for the
  current content hash. Run the merge first if overrides changed.
- A count mismatch requires the next batch size from the current plan. A daily cap or
  credit refusal requires available capacity or a new plan with smaller batches.
- Wait 48 hours after the first batch and 24 hours after each later batch. A successful
  suppression pull must start after the preceding send request. After the last
  batch, run status at least 48 hours after its send request to complete the campaign
  once all batches have reconciled.
- The default warm-up steps are 200, 500 and the remaining audience, with each
  step divided into daily-cap batches as needed. The ladder applies until the
  provider has a completed campaign and whenever more than half of the eligible
  audience has never been mailed.
- Check missing credentials, sender/domain authentication or the name attribute in
  the provider settings. During Brevo quiet hours, use the end time printed by
  preflight to determine when the command can run.
- A failed delivery or one that needs human review requires inspection of the
  provider list, campaign and journal. Use `status` to recover an unanswered send
  request. A human can resolve a failed or uncertain delivery as sent after
  checking the provider dashboard. Resolving it as not sent requires a draft or
  absent provider campaign and releases the batch's recipients for a fresh plan.
  Use `resolve --campaign` to record the human's decision to resume or cancel a
  halted campaign. The cumulative thresholds still apply when sending resumes.

## Approvals for the Brevo commands

Ask the human before every `test`, `run`, `cleanup` or `resolve`, then use the confirmation
flag only for that approved command. Before asking, show the masked audience counts,
list, batch size, plan ID, content hash, audience hash, and any preflight warnings.
For a test, name the configured aliases and test count. For cleanup, show the
reconciled deliveries whose lists are eligible.
For resolution, identify the delivery or campaign and the decision the human
verified in the provider dashboard.

The human chooses the content, audience tags, batch sizes and whether
never-mailed addresses older than six months or with unknown activity can be
included. The plan counts both groups. Record those choices in the campaign files.
The entries in `batches` are numbered from the first batch of the campaign, including
batches already sent when replanning.

## Never do

Keep addresses in configuration and the workspace. Use aliases on the command line,
show only masked output, and leave the generated plan files to the script. After
a send request with an unclear result, inspect status before any further action.
