-- Why a trust rule needs review (#5976): a domain rule whose stored domain the
-- Public Suffix List this host ships now calls a public suffix matches nothing.
-- That state is computed from the stored domain and the shipped list and is
-- never read back to decide a match. This table only records its cause where
-- the owner can see it: one row per rule, domain and list version while the
-- rule still needs review, first seen at `detected_at`. A row is deleted when
-- its rule no longer needs review, so the table never outgrows the policy.
CREATE TABLE trust_rule_reviews (
  brain_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  domain TEXT NOT NULL,
  saved_list_version TEXT NOT NULL,
  list_version TEXT NOT NULL,
  detected_at INTEGER NOT NULL,
  PRIMARY KEY (brain_id, rule_id, domain, list_version)
);
