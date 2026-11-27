-- 0003_tags.sql: contact tags (D37). Rebuilt on every merge like consents: rows of the merged sources
-- and every derived row (origin '*') are deleted and recomputed; rows of a source whose directory is gone
-- stay (D23). Tag names come from the rules a human wrote (meta.md `tags:`, overrides/tags.yaml), never
-- from cell values directly, so they hold no personal data.
CREATE TABLE contact_tags (
  contact_id INTEGER NOT NULL REFERENCES contacts(id),
  tag        TEXT NOT NULL,
  origin     TEXT NOT NULL,   -- source name, or '*' for a derived tag
  rule       TEXT NOT NULL,   -- where the rule is written, e.g. 'meta.md tags[2]' or 'tags.yaml[1]'
  PRIMARY KEY (contact_id, tag, origin)
);
CREATE INDEX contact_tags_tag ON contact_tags (tag);

-- One row per contact: its distinct tags as a sorted JSON array (contacts without tags are absent).
CREATE VIEW v_contact_tags AS
SELECT contact_id, json_group_array(tag) AS tags
FROM (SELECT DISTINCT contact_id, tag FROM contact_tags ORDER BY contact_id, tag)
GROUP BY contact_id;
