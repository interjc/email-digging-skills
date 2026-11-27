-- D39: sending through a provider (Brevo first). Campaign content lives in workspace/campaigns/<id>/;
-- these tables record plans, tests, batches and per-recipient outcomes so a run resumes without sending
-- twice. Nothing here is rebuilt by clean-and-merge.

CREATE TABLE campaigns (
  id             TEXT PRIMARY KEY,          -- workspace/campaigns/<id>
  provider       TEXT NOT NULL,
  list           TEXT NOT NULL CHECK (list IN ('strict', 'not_blocked')),
  status         TEXT NOT NULL CHECK (status IN ('planned', 'sending', 'halted', 'completed', 'cancelled')),
  halt_reason    TEXT,                      -- masked; set when a threshold or a human stops it
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

-- Every `send plan` writes one row; `send run` names the plan it executes.
CREATE TABLE campaign_plans (
  id             TEXT PRIMARY KEY,          -- plan id (hash of the fields below)
  campaign_id    TEXT NOT NULL REFERENCES campaigns (id),
  content_hash   TEXT NOT NULL,
  audience_hash  TEXT NOT NULL,             -- sorted normalized addresses of the remaining audience
  audience_count INTEGER NOT NULL,
  batches        TEXT NOT NULL,             -- JSON array of planned batch sizes
  plan_file      TEXT NOT NULL,             -- output/campaigns/<id>/plan-<ts>.json
  created_at     TEXT NOT NULL
);
CREATE INDEX campaign_plans_campaign ON campaign_plans (campaign_id);

-- `send test` deliveries; `send run` needs one for the same content hash.
CREATE TABLE campaign_tests (
  id             INTEGER PRIMARY KEY,
  campaign_id    TEXT NOT NULL REFERENCES campaigns (id),
  content_hash   TEXT NOT NULL,
  state          TEXT NOT NULL,             -- DeliveryState
  provider_state TEXT NOT NULL DEFAULT '{}',
  provider_ref   TEXT,
  recipients     INTEGER NOT NULL,
  note           TEXT,
  reconciled_at  TEXT,                      -- `send status` read the provider status after `submitted`
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX campaign_tests_campaign ON campaign_tests (campaign_id, content_hash);

-- One row per batch; the journal of the adapter's state machine (written before the next external step).
CREATE TABLE campaign_batches (
  campaign_id    TEXT NOT NULL REFERENCES campaigns (id),
  batch_no       INTEGER NOT NULL,          -- 1, 2, …
  plan_id        TEXT NOT NULL REFERENCES campaign_plans (id),
  content_hash   TEXT NOT NULL,
  planned_count  INTEGER NOT NULL,
  accepted_count INTEGER,
  state          TEXT NOT NULL CHECK (state IN ('pending', 'list_created', 'import_submitted', 'import_verified',
                   'campaign_created', 'send_requested', 'submitted', 'needs_human', 'failed')),
  provider_state TEXT NOT NULL DEFAULT '{}', -- JSON, opaque to core
  provider_ref   TEXT,
  note           TEXT,
  requested_at   TEXT,                      -- when the send request went out
  reconciled_at  TEXT,                      -- last results pull for this batch
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (campaign_id, batch_no)
);

-- One row per address per campaign. The primary key is what makes a resume never send twice.
CREATE TABLE campaign_recipients (
  campaign_id    TEXT NOT NULL REFERENCES campaigns (id),
  email          TEXT NOT NULL,             -- normalized
  contact_id     INTEGER,
  batch_no       INTEGER NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('queued', 'submitted', 'skipped', 'hard_bounced', 'soft_bounced',
                   'unsubscribed', 'complained', 'failed')),
  note           TEXT,                      -- masked reason code
  updated_at     TEXT NOT NULL,
  PRIMARY KEY (campaign_id, email)
);
CREATE INDEX campaign_recipients_email ON campaign_recipients (email);
CREATE INDEX campaign_recipients_batch ON campaign_recipients (campaign_id, batch_no);
