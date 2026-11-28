# R12 result: community practice for reactivation mail (grok, 2026-11-28)

Sanitized. Sources: r/emailmarketing, r/coldemail, r/SaaS, HN, Indie Hackers, X, note, MIC/CAA guidance. Cold outreach
to strangers and mail to people who already know the sender are judged differently; dormant own contacts are the second kind.

Recommendations:
1. One plain-text "still want mail from us?" from a real person, recalling how they joined, then stop; at most two
   mails; skip people who left angry; no pitch, no tracking pixels in the first mail (spam reports follow pitches and bursts).
   [r/emailmarketing 2025-06](https://www.reddit.com/r/Emailmarketing/comments/1leayyo/) ·
   [r/emailmarketing 2025-08](https://www.reddit.com/r/Emailmarketing/comments/1mqonvf/) ·
   [r/SaaS 2026-11](https://www.reddit.com/r/SaaS/comments/1xyws4t/)
   Pace from one warmed mailbox: ~10–40/day; 50+ burns new domains. Bulk goes on a separate (sub)domain so complaints do not hit everyday mail.
   [r/coldemail 2026-01](https://www.reddit.com/r/coldemail/comments/1qdq7vl/) · [r/coldemail 2026-02](https://www.reddit.com/r/coldemail/comments/1rci2kq/)
2. Only people who say yes go into a list tool. Japanese SMB tools: Benchmark, WiLL Mail, Cuenote, 楽楽メール / 配配メール; they
   expect opt-in imports. Blastmail had a breach in Oct–Nov 2026 (service paused). The sender, not the vendor, is liable for
   consent records, a working unsubscribe and the sender display. [note 2026-11](https://note.com/stellacreation/n/n83ee0cb75689) ·
   [Blastmail notice](https://info.blastmail.jp/information_20261021.html)
3. Own scripts sending a cleaned list: Listmonk + SES or Resend Broadcasts, not a transactional API. SES production access
   can be refused; complaint rates near 0.1% risk suspension. [SES cold-email reading](https://puzzleinbox.com/blog/amazon-ses-cold-email-allowed-policy-2026)
4. Reach people in the product or on LINE where possible; one specific "you stopped here" note beats a sequence.
   Cold sequencers (Instantly, Smartlead, lemlist) are the wrong tool here; warm-up pools drew bans and a new blocklist
   (Validity Heatwave, 2026-09).

What not to do (reported consequences): rotating domains or accounts to escape blocks (same-day bans, lasting
blocklists, months to repair a primary domain); hiding the sender; buying lists or treating "we have the address" as
consent; fake From or fake "Re:" (Google guidelines; a display breach under 特定電子メール法).

Japan: advertising mail is opt-in. Exceptions cited: prior consent, an address handed over in writing (e.g. a business
card), an ongoing trading relationship, a published business address. One purchase is not automatically ongoing; a
registration with no purchase is a case-by-case no; an enquiry is neither consent nor a relationship; a continuing paid
member may qualify. Defensible first slice: opt-ins plus real continuing ties (repeat or paid courses, active product
accounts). One-time event registrants: leave out, or ask once without a pitch and mail only the yes. Mail-order sellers
also face 特定商取引法 12条の3/12条の4. [shopi-lab 2026-10](https://shopi-lab.com/d2c/articles/tokutei-email-law/) ·
[topcourt-law 2025-11](https://topcourt-law.com/corporate-legal/consent-electronic-mail-act) ·
[Act text](https://www.shugiin.go.jp/internet/itdb_housei.nsf/html/housei/15420020417026.htm)
