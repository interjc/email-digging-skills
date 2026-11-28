# Providers

Add `providers/<name>/index.ts` with a default export implementing `Provider` from
[`scripts/lib/types.ts`](../scripts/lib/types.ts). Its `name` must match the directory.
`export --provider <name>` discovers it without a change to core code.

- Declare only the adapter's environment key names in `envKeys`. Document them in the
  adapter README and ask the maintainer to add them to `.env.example`; real values
  belong only in the git-ignored `.env`.
- Implement the dry run first. `pushContacts` gets the selected list and returns a
  `PushPlan`; `pullSuppressions` returns a `PullResult` once implemented. Use the
  database's consent views and key operations by normalized email, not by name.
- Keep provider logs and plan notes masked. Only a local export under `output/exports/`
  may contain full values. Do not make provider writes or send mail in a dry run.
- The Phase 1 export command records each attempted push in `sync_log`; do not write
  duplicate audit entries in the adapter. `--apply` is intentionally unavailable.

## Campaign sending

A provider can also export a named `sender` implementing
[`Sender`](../scripts/lib/types.ts). The sending CLI owns recipient selection,
approval gates, journaling and suppression storage. The adapter declares its
environment keys, performs provider preflight, advances the delivery journal,
reports results, pulls account blocks and cleans up reconciled delivery lists.
The core stores its own delivery metadata under the reserved `_local` journal key.

Use [Brevo](brevo/README.md) for campaign sending and Listmonk for local CSV exports.
A provider can implement either capability independently. See the
[sending design](../docs/design/sending.md) for which calls require approval.
