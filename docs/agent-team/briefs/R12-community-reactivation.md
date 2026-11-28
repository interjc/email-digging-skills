# R12 brief: what the community recommends for cold mail and old-user reactivation (social / community research)

You are a researcher. Do not edit any file and do not run state-changing git. Never read `workspace/`, `.env*` or
`config.yaml`. Search X (Twitter), Reddit (r/coldemail, r/emailmarketing, r/sales, r/SaaS, r/Entrepreneur),
Hacker News, Indie Hackers, and Japanese / Chinese communities (Qiita, Zenn, note, V2EX, 即刻, 小红书 if reachable).
Prefer 2025–2026 posts. Cite a link and a date for each claim; say how many independent people said it.

## Situation

A small business in Japan has ~3,600 old contacts (event registrants, course members, product users; many only
"registered once", some opted in). It wants to send restrained contact mail: a "keep in touch?" re-permission
mail, then occasional updates. Recipients are chosen by local scripts. Mainstream marketing platforms (e.g. Brevo
campaigns) want the list uploaded and expect explicit opt-in; their transactional APIs may forbid marketing.

## Questions

1. Which services or tools do practitioners actually use for (a) cold outreach and (b) reactivating dormant users,
   and why: e.g. Amazon SES, Postmark broadcast, Resend, Mailgun, Instantly / Smartlead / lemlist (sending from own
   Google Workspace or Microsoft 365 mailboxes), Customer.io, Loops, Plunk, Listmonk + SES, plain Gmail/Workspace
   with mail merge (YAMM, GMass)? What volume each suits, cost, and reported account bans or deliverability issues.
2. Indirect routes people use when a list is not clean opt-in, and how the community judges them. Separate clearly:
   - Accepted practice: re-permission campaigns, sending a few hundred per day from a real mailbox, a separate
     sending subdomain to protect the main domain, warm-up, list verification before sending, plain-text personal
     mails, reaching people through another channel (product notice, in-app, LINE, social) to re-opt-in.
   - Practices that break provider terms or anti-spam law (domain or account rotation to escape blocks, hiding
     identity, buying lists, spoofing): list them only as "what not to do" with the reported consequences. Do not
     give instructions for them.
3. Japan specifics: how Japanese practitioners handle 特定電子メール法 for old customers (business-relationship and
   notified-address exceptions), and which services Japanese SMBs use for this (e.g. Blastmail, Benchmark, Cuenote,
   WiLL Mail, SendGrid via Structured Data).

## Report

Top recommendations for this situation (2–4), each with: service or route, why the community likes it, cost at
~3,600 recipients, main risk, and links. Then the "what not to do" list. Then Japan notes. Under about 1200 words.
