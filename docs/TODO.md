# TODO

Planned work that is not scheduled yet. In-flight work is on the team board
([docs/agent-team/progress.md](agent-team/progress.md)).

## Providers

- **Listmonk live import** (`export --provider listmonk --apply`, `pullSuppressions`). Today Listmonk is a
  local dry-run CSV only (`providers/listmonk/`). Deferred 2026-11-28: the maintainer may not run Listmonk;
  sending goes through a sending provider first (see "Sending" below). Keep the dry-run export working.
- Amazon SES or other sending providers, once the sending interface (D39) is settled with Brevo.

## Sending

- Sending through a provider API, Brevo first (D39, design under review in
  [briefs/R8-review-sending.md](agent-team/briefs/R8-review-sending.md)): `send-campaign` skill and
  `scripts/send.ts`, campaign records, suppression pull-back.

## Data quality

- Paid mailbox verification before a first send to a never-mailed list (requirements §13).

## Local UI

- `apps/`: local management UI (requirements, later phase).
