# T16 rework brief: R9 review findings

Read `docs/agent-team/briefs/_common.md`, then `docs/agent-team/briefs/R9-result.md` (12 findings and the
decision for each) and the amended spec `docs/design/sending.md` (commit 38af02e: Audience item 4 and the hash
note, the two `send resolve` rows and the `send run` row in Commands, "Batches and thresholds", "Delivery state
machine", and the Brevo endpoints paragraph). The T16 code is uncommitted in this checkout
(`scripts/send.ts`, `scripts/lib/send/`, `providers/brevo/`, `providers/index.ts`, query/masked-copy tests,
docs, skill); you built it in the previous round, the brief was `docs/agent-team/briefs/T16.md`.

Implement all 12 decisions, each with a test that fails without the fix. Update
`skills/send-campaign/SKILL.md` and `providers/brevo/README.md` where behaviour changes (`send resolve`, the
completion rule, warm-up, unknown activity). Same lease and rules as T16.md; same acceptance (tsc, `pnpm test`,
your test files with names, the temp-workspace `send plan` run with the key unset, `check-staged-emails --all`).
Never read workspace/, .env*, config.yaml; never call the network; no state-changing git. When the spec is
silent on a detail that changes neither who gets mail, nor whether mail is sent, nor what data leaves the
machine, choose the safest option and list it under decisions; otherwise stop and list it.
