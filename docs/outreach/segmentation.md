# Outreach segmentation (分拣规则)

Assign blocked contacts to S0 first. Of the rest, assign S1 first, then S2, then S3. Hold any address whose origin or eligibility is uncertain. These segments apply to outreach campaigns. Essential account or service notices belong in the transactional workflow and should contain no promotional content.

| Segment | How to identify it | What can be sent and on what basis |
|---|---|---|
| **S0 · Never mail** | A suppression, `denied` from any source, an exclusion override, orphaned membership, or unresolved `typo_suspect` status. | No outreach, including consent requests. Suppressions and denials take precedence over tags and opt-in evidence. |
| **S1 · Opt-in** | In `v_sendable_strict` through a `granted` consent or membership in a source with `sources.counts_as_opt_in = 1`. Verify the underlying evidence. | Advertising and updates within the scope of the recorded opt-in, subject to applicable law and provider terms. |
| **S2 · Continuing relationship** | In `v_not_blocked`, with no S0 condition and outside S1. The maintainer defines and records which tags identify a current relationship, such as an active paid membership, repeat customer, or active product account. | Related advertising and updates only if the continuing business relationship qualifies under Japan’s Act, Article 3(1)(iii), and the provider permits it. A single consent request without a pitch is also an option when the legal basis and chosen path allow it. |
| **S3 · Registered once** | In `v_not_blocked`, with no S0 condition and outside S1 and S2. Examples include a single event registration (`event`), an enquiry (`other`), or an unused free sign-up (`product`). | At most one consent request without a pitch, only if the recipient gave the sender their address, the address-notification exception applies, and the provider permits it. Otherwise, leave the address out. Offer opt-in at a future point of contact. |

Japan’s guidance treats even a request for marketing consent as regulated email. The address-notification exception can apply to a request sent after someone submits their address online, provided subsequent advertising is sent only after they affirmatively consent. The one-request limit is this workflow’s rule. For the planned SES path, use S1 contacts with evidence they requested this mail. Keep S2 and S3 out of SES campaigns until affirmative opt-in is recorded. [Act](https://laws.e-gov.go.jp/law/414AC0100000026) · [Regulation](https://laws.e-gov.go.jp/law/414M60000008066/) · [MIC/CAA guidance, pp. 7, 14–17](https://www.caa.go.jp/policies/policy/consumer_transaction/specifed_email/pdf/110831kouhyou_2.pdf) · [SES production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html) (read 2026-11-28).

## Select and verify the audience

Use `node scripts/export-list.ts` with `--dry-run` to check the proposed export filters. Set the campaign list with `send init <id> --list …` or `list` in `campaign.md`. Set campaign `tags` and `exclude_tags` in that file. The tag names below are examples only.

| Segment | `export-list` options | `send` options |
|---|---|---|
| S1 | `--list strict`, optionally `--tag <scope-tag>`. Include source-level opt-ins by leaving `--consent` unset. | `--list strict`, with campaign `tags` for any narrower scope. |
| S2 | `--list not_blocked --tag <reviewed-s2-tag>`. A tag such as `paid-any` can supply candidates for review. | Local audience review only. Record affirmative opt-in and reclassify to S1 before including the contact in a SES campaign. |
| S3 | `--list not_blocked --tag <reviewed-s3-tag>`, optionally `--kind event` for an event-specific export. A tag such as `event-only` can supply candidates for review. | Local audience review only. Record affirmative opt-in and reclassify to S1 before including the contact in a SES campaign. |
| S0 | Leave `--include-typo-suspects` off. The views and merge exclusions handle the other blocks. | Both list choices exclude S0. |

For S2 and S3, record the tag rules and supporting facts locally. Check strict-list overlap using `query --preset sendable --list strict --tag <reviewed-tag>` and require zero overlap. A source kind is collection context. A tag or `--consent unknown` alone cannot establish a relationship or rule out a source-level opt-in. If the send needs export-only filters, express the reviewed audience as a tag first. Give each loose-list campaign a `reason` true for every recipient and follow the strict-first and other sending gates. [Sending design](../design/sending.md) · [Consent policy](../consent-policy.md).

## Record changes

- A verified “yes” click moves an eligible address to S1 after the maintainer records a `granted` override keyed by normalized email and source in `workspace/overrides/consents.yaml`. Keep the timestamp, requested scope, and evidence reference in the local record, then merge. Require evidence of a deliberate affirmative action.
- No answer means stop. Record the request and outcome locally so later campaigns cannot ask again. A new, independent opt-in can qualify the contact for S1.
- An unsubscribe moves the address to S0. Reconcile provider opt-outs into `suppressions` or record a manual opt-out in `workspace/overrides/suppressions.yaml`, then merge changes to the overrides.
- Reassess S2 when the relationship ends. Recheck S0 cases only when the underlying eligibility changes under the [consent policy](../consent-policy.md).
