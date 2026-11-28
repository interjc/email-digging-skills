# Brevo sender

The `sender` export uses Brevo marketing campaigns. Each test or batch imports into
a list reserved exclusively for that delivery. Keep delivery lists free of manual
edits and other automations. Brevo handles unsubscribe links, unsubscribe headers and
its account blocklist. Set `BREVO_API_KEY` in the repository's ignored `.env`.

In the ignored `config.yaml`, `providers.brevo.daily_cap` defaults to 300,
`name_attribute` to `FIRSTNAME`, and `list_prefix` to `edp`. Set
`providers.brevo.folder_id` to the numeric ID of the folder that should hold delivery
lists. The adapter can infer the folder if all existing lists are in a single folder.
Use a distinct prefix for each workspace that shares a Brevo account.
The plan splits default warm-up steps at the daily cap. It counts never-mailed
contacts with unknown activity and requires `accept_unverified` to include them.

Only an address and, for personalized content, the configured name attribute go into
the contact import. Imports use `updateExistingContacts: true` so existing contacts
join the delivery list. A batch with an empty imported list or a test missing any
recipient fails before campaign creation. The campaign API takes HTML. The optional plain text file is
validated and included in the content hash. The HTML must include any required reason
line. Cleanup deletes the delivery lists and keeps the campaigns for statistics.

Before requesting a send, the adapter checks the saved draft's sender and targeting,
then fetches the list members again and compares their count and fingerprint against
the verified import. A failed check puts the delivery into `needs_human`.

An operator can use `send resolve` after checking a failed or uncertain delivery in
the dashboard. The adapter checks for a draft or absent campaign before a
`not-sent` resolution. A campaign can complete once every batch has been reconciled
with a positive provider sent count and `send status` runs at least 48 hours after
the final send request.

## Offline verification

The adapter is tested against mocked responses. The following details are **not yet
checked against a live account**.

- Whether re-import can clear a blocklist flag and how
  `updateExistingContacts: true` handles existing contacts and shared name attributes.
  Requests leave blocklist fields unset and verify list membership before sending.
- Campaign status names and transitions after `sendNow`, including the meaning of
  a draft after an unanswered or rejected request, and the presence and shape of
  `campaignStats` when global totals are empty.
- The saved campaign's sender and targeting fields used for pre-send verification.
- The contact-list quota estimate of about 300 and the reported limits or
  existing-contact behavior of Brevo's `sendTest`. This adapter uses a regular
  campaign targeting configured test aliases.
- Whether `/smtp/blockedContacts` includes campaign complaints, the reason codes
  returned for campaign blocks, and the retention window of a pull with no start date.
  Pulls use tomorrow's UTC date as the end of the window.
- Live account, sender, domain, report CSV and background process response shapes.
  Recipient report downloads use HTTPS without the Brevo key, from expected Brevo
  or cloud storage hosts.
- Whether `scheduledAt` activates a send when creating a campaign or how it interacts
  with `sendNow`. During configured quiet hours, preflight reports the end time and
  delivery waits for a fresh confirmed command after the window.
