-- A policy change any host saw voids the read grants issued before it,
-- brain-wide (#5604 item 47), as 113's triggers void allowances. Each host
-- compares the policy it sees with the one it last saw itself, never with
-- another host's hash, so two versions that hash one policy differently void
-- nothing. A host's own check still deletes only its own rows (item 30).

-- The policy each running host last saw for a brain, by its host epoch (115).
CREATE TABLE google_read_policy_views (
  host_epoch TEXT NOT NULL,
  brain_id TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (host_epoch, brain_id)
);

-- The brain-wide record: how many policy changes any host has seen, and when
-- and on which host the last one was seen.
CREATE TABLE google_read_policy_changes (
  brain_id TEXT NOT NULL PRIMARY KEY,
  generation INTEGER NOT NULL CHECK (generation > 0),
  changed_at INTEGER NOT NULL,
  host_epoch TEXT NOT NULL
);

-- The count a grant was issued under: 0 before any host saw a change. A grant
-- whose count is behind the brain's never serves again.
ALTER TABLE google_read_grants ADD COLUMN policy_generation INTEGER NOT NULL DEFAULT 0;
