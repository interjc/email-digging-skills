# R10 result: pre-live audit (gpt-yoko, 2026-11-28)

Verdict: hold the first live send. The flow test to the maintainer's own test inbox is unaffected.

Findings (reviewer's ranking; file:line at 0314dd3):

1. Defect: header contains-match maps `Unsubscribed` to consent and `true` reads as granted (`read/synonyms.ts:38`, `read/consent.ts:27`).
2. Defect: an accepted typo correction changes the key; suppressions and consent overrides keep the original address, so the corrected address is eligible (`stage.ts:77`, `merge.ts:577`, `merge.ts:681`).
3. Defect: merge deletes a source's consent rows on refresh; a denial dropped from the new export lets another source's grant win (`merge.ts:528`, `0002_views.sql:4`).
4. Defect: `exclude.yaml` only applies to rows staged in the current run; retained memberships stay eligible (`stage.ts:271`, `merge.ts:392`).
5. Defect: freshness gate compares mtimes with a merge start time taken after overrides were read (`clean-and-merge.ts:80,133`, `send/campaign.ts:157`).
6. Defect: Brevo list membership is verified before campaign creation, not right before `sendNow` (`brevo/index.ts:185,237`).
7. Risk: tests, journals and cursors are keyed by provider name, not account (`send.ts:104`, `reconcile.ts:8`, `brevo/index.ts:364`).
8. Risk: a zero-sent strict campaign can complete and unlock the loose list (`reconcile.ts:162`, `workflow.ts:283`).
9. Defect: `query` keeps full names in two cases (display name holding an address; compound query inheriting safe-column metadata) (`query.ts:243,383`).
10. Defect: source filenames pass into reports and the masked copy (`report.ts:103`, `masked-copy.ts:93`).
11. Defect: staged scan skips type changes (`T`) and prints raw filenames (`scan/scanner.ts:505`, `check-staged-emails.ts:32`).
12. Defect: a symlinked `output/staging` lets `--dry-run` replace and delete a source directory (`stage.ts:159,197`, `clean-and-merge.ts:154`).

Doc contradictions: consent-policy "newest decides" vs merge skipping unknown rows; quiet hours warning vs refusal;
masking policy vs approved Brevo import; clean-and-merge skill vs D35 `--auto-accept`.

Triage (director): 1–5 are merge/consent and stay in-house; 6–12 go to GPT after T17 lands (send.ts lease).
Live send is gated on 1–6 and 8 plus a real-data exposure check for 1–4.
