# R11 brief: which sending platform fits (web research)

You are a researcher. Do not edit repository files and do not run state-changing git. Never read `workspace/`,
`.env`, `.env.*` or `config.yaml`. Use web search and official provider pages (terms, acceptable use policy, API
docs, pricing). Cite a URL for every claim about terms or price, with the date you read it. Mark anything you
could not confirm as unconfirmed.

## Situation

A small business based in Japan keeps its mailing list locally (SQLite; ~3,600 contacts; event registrants,
course members and product users; consent is mixed: some opt-in, many "registered once"). Local scripts decide
exactly who gets each mail (suppressions, denials, batches). Mails are restrained contact emails (updates,
"keep in touch?" re-permission, occasional offers), a few thousand per month at most. Budget: free or low cost.
The sender domains already have SPF/DKIM/DMARC on Cloudflare DNS.

The maintainer wants: send through an API where each request names its recipients, with no list or contact
management on the provider side. Brevo was the first choice, but its marketing-campaign API needs contacts and
lists stored in Brevo, and (to be checked) its transactional API may not allow marketing content.

## Questions

1. Brevo: does its terms / AUP allow marketing or bulk non-transactional content over the transactional API
   (`/v3/smtp/email`) or SMTP relay? Quote the relevant rule.
2. Compare platforms that allow marketing / bulk contact mail sent per-recipient via API, without storing lists:
   at least Amazon SES, Postmark (broadcast streams), Resend, SendGrid (Twilio), Mailgun, Mailjet, SparkPost,
   Cloudflare Email Service, ZeptoMail, and any Japan-focused option (e.g. Blastmail, Benchmark, SendGrid via
   Structured Data). For each: is marketing allowed on the API path; do they require uploading contacts or lists;
   unsubscribe handling (built-in one-click `List-Unsubscribe` per RFC 8058, suppression list via API or webhook);
   bounce/complaint feedback via API/webhook; free tier and price for ~5,000 mails/month; daily limits; account
   approval friction (e.g. SES sandbox exit); policy on lists without explicit opt-in (re-permission mail to
   "registered once" contacts); data region; Japanese support.
3. Self-hosting: Listmonk (and alternatives such as Mautic, Keila) on a small server, sending through SES or
   another relay. What it takes to run (hosting, backups, bounce handling), and what it adds over sending
   directly from local scripts through an API.
4. Gmail/Yahoo bulk sender rules (2024+) and Japan's 特定電子メール法 requirements that the chosen path must
   satisfy (sender identity, unsubscribe method, one-click unsubscribe threshold).

## Report

A comparison table, then a ranked recommendation of the top 2–3 options for this situation with the reason, the
monthly cost, what our local scripts would need to add (e.g. own unsubscribe endpoint or mailto handling,
webhook or polling for bounces), and the main risk. Then a one-paragraph answer to "must we self-host?". Under
about 1500 words.
