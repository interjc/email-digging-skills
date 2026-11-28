# R9 result: code review of T16 (Fable 5.2 on OpenCode, 2026-11-28)

Brief: [R9-review-T16.md](R9-review-T16.md). Verdict: ready after fixes. No path found that sends without the
confirmed command, sends outside the confirmed batch, or calls `sendNow` twice. The director turned every
finding into spec text ([docs/design/sending.md](../../design/sending.md), commit 38af02e); the rework brief
is [T16-rework.md](T16-rework.md).

| # | Kind | Finding (file at review time) | Spec decision |
|---|---|---|---|
| 1 | defect | `run` never evaluates thresholds; only `status` halts (workflow.ts:266) | `run` reconciles previous batches before the spacing gate; refuses when the previous batch is unreconciled or its sent count unknown/zero |
| 2 | defect | one null statistic or sent = 0 silences every rate (reconcile.ts:95); Brevo `globalStats` may be zeros | denominators/numerators fall back to local counts; `campaignStats` fallback |
| 3 | defect | `completed` set on first `status` after send, unlocking `not_blocked` (reconcile.ts:167) | completed only after 48 h since the last request and a later `status` |
| 4 | defect | unknown activity date passes the unverified gate (audience.ts:75) | unknown counts as unverified, printed |
| 5 | defect | no way out of `failed` / `needs_human` / `halted`; replan demands whole remaining audience unchanged; a stuck test blocks new tests | `send resolve`; replan checks only the unfinished batch; new tests allowed past failed/needs_human |
| 6 | risk | `updateExistingContacts: false` may skip known contacts (index.ts:177) | `true`; 0 accepted (tests: fewer than planned) → failed before campaign create |
| 7 | risk | outcomes never become suppressions (reconcile.ts:59) | reconciliation writes suppressions |
| 8 | defect/risk | warm-up sizes not clamped to cap; warm-up off once anyone was mailed (audience.ts:100) | clamp; ladder while no completed campaign or > 50 % never-mailed |
| 9 | risk | block reason codes are camelCase; endDate today UTC (index.ts:262, 279) | case/separator-insensitive mapping; window ends tomorrow UTC |
| 10 | risk | `status` re-exports every call (rate limit); membership mismatch throws forever (reconcile.ts:65) | re-export only on changed stats; mismatch → note |
| 11 | risk | `type: 'classic'`; `pages()` on empty collection; UTC cap day; definite 4xx on sendNow → needs_human | drop `type`; empty collection tolerated; 4xx + draft → failed |
| 12 | risk (low) | unsalted address hashes printed (audience.ts:23) | HMAC with `MASK_HMAC_KEY` |
