# TODO

Planned work that is not scheduled yet. In-flight work is on the team board
([docs/agent-team/progress.md](agent-team/progress.md)).

## Providers

- **Listmonk live import** (`export --provider listmonk --apply`, `pullSuppressions`). Today Listmonk is a
  local dry-run CSV only (`providers/listmonk/`). Deferred 2026-11-28: the maintainer may not run Listmonk;
  sending goes through a sending provider first (see "Sending" below). Keep the dry-run export working.

## Sending

- Build and exercise the SES Tokyo delivery path locally with synthetic fixtures and a mocked SES adapter.
- Add a self-managed unsubscribe Worker for the visible footer link and RFC 8058 one-click POST.
  Persist opt-outs durably, reconcile them into SQLite, and verify that retries are harmless and the
  next batch excludes the recipient. A GET from a link scanner must leave the subscription intact.
- Reconcile SES hard bounces and complaints into local suppressions. Exercise delayed and duplicate
  events and block subsequent batches when suppression sync fails. See the [platform audit](outreach/platform-selection.md).
- Quiet-hours scheduling through the provider (today `send` refuses during quiet hours).

## Data quality

- Paid mailbox verification before a first send to a never-mailed list (requirements §13).

## Local UI

- `apps/`: local management UI (requirements, later phase).
