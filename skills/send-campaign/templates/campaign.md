---
provider: brevo
list: [[LIST]]
tags: []             # Include contacts with any of these tags. Empty means all eligible contacts.
exclude_tags: []     # Exclude contacts with any of these tags.
subject: "[Write the email subject]"
preheader: null      # Optional inbox summary on one line.
sender: [[SENDER]]   # Use an alias from sending.senders in config.yaml.
reply_to: null       # Optional reply address.
reason: null         # Required for not_blocked. Explain why each recipient gets this email.
batches: []          # Empty uses the default batch sizes.
accept_unverified: false
---
