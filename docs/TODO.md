# TODO

Planned work that is not scheduled yet. In-flight work is on the team board
([docs/agent-team/progress.md](agent-team/progress.md)).

## Providers

- **Listmonk live import** (`export --provider listmonk --apply`, `pullSuppressions`). Today Listmonk is a
  local dry-run CSV only (`providers/listmonk/`). Deferred 2026-11-28: the maintainer may not run Listmonk;
  sending goes through a sending provider first (see "Sending" below). Keep the dry-run export working.

## Sending

- First live Brevo send: verify the items in `providers/brevo/README.md` ("not yet checked against a live
  account") on a test campaign, then record the results there.
- Quiet-hours scheduling through the provider (today `send` refuses during quiet hours).
- Amazon SES or another `Sender` once Brevo has run live.

## Data quality

- Paid mailbox verification before a first send to a never-mailed list (requirements §13).

## Local UI

- `apps/`: local management UI (requirements, later phase).
