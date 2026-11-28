# R10 brief: pre-live audit of the whole pipeline

You are a reviewer. Do not edit any file and do not run state-changing git. Never read `workspace/`,
`.env`, `.env.*` (except `.env.example`) or `config.yaml` (except `config.example.yaml`). Never call the
network. You may run `pnpm test`, `node --test <file>`, `./node_modules/.bin/tsc --noEmit -p .` and the CLI
against temp workspaces you create (`init-workspace --workspace <tmp>/ws --demo`).

Context: the maintainer is about to send the first real marketing campaign from this repository (Brevo,
`send-campaign`). Real data sits only in the git-ignored workspace. Read `AGENTS.md`, `docs/design/phase-1.md`
(decisions), `docs/design/sending.md`, `docs/consent-policy.md`, `docs/masking.md`, `docs/schema.md`, and the
code under `scripts/` and `providers/`. Earlier reviews: `docs/agent-team/briefs/R8-result.md`,
`R9-result.md` (sending). Another agent is adding `send init` / `send preview` in this checkout meanwhile;
ignore those uncommitted files.

## Look for, ranked by harm

1. Mail to the wrong people: anything letting a suppressed, denied, typo-suspect, excluded or orphaned
   address into `v_sendable_strict`, `v_not_blocked` or a campaign audience; a merge that can drop a
   suppression or a denial; consent resolution that can turn `unknown` into permission.
2. Personal data leaving its boundary: full addresses or names in stdout, `--json`, reports, plan files,
   error messages, `query` output, the masked database copy, or anything git could commit (`.gitignore`,
   symlink and path checks, the staged-email scan).
3. Data loss: anything that deletes or overwrites rows, backups or workspace files without the documented
   confirmation; migration safety on an existing database (0001–0004).
4. Docs that contradict the code a human or agent will follow before the first send (skills' SKILL.md,
   README, design docs): list each contradiction with both locations.
5. Anything else that would surprise a maintainer on the first live run.

## Report

Findings, most severe first: file:line, what is wrong, a concrete failure scenario, a suggested fix; mark each
defect (confident) or risk. Then a short list of doc contradictions. Then a one-line verdict. Under about
1200 words.
