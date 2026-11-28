# R9 brief: code review of T16 (sending through Brevo, D39)

You are a reviewer. Do not edit any file and do not run state-changing git. Never read `workspace/`,
`.env`, `.env.*` (except `.env.example`) or `config.yaml` (except `config.example.yaml`). Never call the
network. You may run `pnpm test`, `node --test <file>` and `./node_modules/.bin/tsc --noEmit -p .`.

## What to review

The uncommitted T16 change in this checkout (`git status`, `git diff`, and the new files):
`scripts/send.ts`, `scripts/lib/send/*.ts`, `providers/index.ts`, `providers/brevo/*`,
`scripts/lib/query.ts` (campaign tables), `skills/send-campaign/SKILL.md`, docs. Spec:
`docs/design/sending.md`; contract: `Sender` in `scripts/lib/types.ts`; tables:
`schema/migrations/0004_campaigns.sql`; brief: `docs/agent-team/briefs/T16.md`; design review behind it:
`docs/agent-team/briefs/R8-result.md`.

This code will send marketing mail to real people from a CLI an agent runs. Hunt for correctness bugs,
ranked by harm:

1. Anything that can send mail without the confirmed command, send to someone not in the confirmed batch
   (suppressed, denied, typo suspect, excluded, already handled, outside the tag filter), or send the same
   batch twice (crash/resume paths, lost responses, `sendNow` retries, re-plans, concurrent runs).
2. Gates in the spec that are missing or can be bypassed (plan freshness and identity, typed count, test of
   the same content hash, override freshness, spacing, pull after previous batch, daily cap, halt,
   strict-before-loose, audience change after pull, workspace lock).
3. Data leaving the machine beyond the spec (fields pushed to Brevo, the API key in logs or downloads),
   and full addresses or names in stdout, plan files, errors or the masked query paths.
4. Journal correctness: is every external step saved before the next one; can a resume skip a step or
   redo a create; are `accepted`/`skipped`/`results` reconciled correctly.
5. Brevo API usage that is likely wrong (endpoints, bodies, status names, pagination, rate-limit header),
   marked as a risk rather than a defect when you cannot be sure offline.
6. Threshold and batch math (2-event minimum, single complaint under 1 000, 200 → 500 → rest, daily cap).

## Report

A list of findings, most severe first: file:line, what is wrong, a concrete failure scenario, and a
suggested fix. Mark each as defect (you are confident) or risk (needs live verification). Then a one-line
verdict: ready to commit, ready after the listed fixes, or needs rework. Under about 1200 words.
