-- A read grant is unique per host (#5604 item 62): the same grant on another
-- running host is that host's own row, with its own id, policy and generation,
-- and a host's grant never replaces another's. A stopped host's grant still
-- goes as item 30 rules: a host's own check deletes another host's rows only
-- once that host's lease lapsed, or when it never had one. SQLite cannot change
-- a UNIQUE key in place, so the table is rebuilt exactly as 107 and 117 made
-- it, with only the host added to the key; every row is kept as it was, and its
-- one index is made again. No trigger or view names the table.
CREATE TABLE google_read_grants_next (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  brain_id TEXT NOT NULL,
  account_identity TEXT NOT NULL,
  operation TEXT NOT NULL,
  host_epoch TEXT NOT NULL,
  policy_hash TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  answered_count INTEGER NOT NULL DEFAULT 0 CHECK (answered_count BETWEEN 0 AND 100),
  policy_generation INTEGER NOT NULL DEFAULT 0,
  UNIQUE (session_id, principal_id, brain_id, account_identity, operation, host_epoch)
);
INSERT INTO google_read_grants_next (id, session_id, principal_id, brain_id, account_identity, operation, host_epoch,
    policy_hash, granted_at, expires_at, answered_count, policy_generation)
  SELECT id, session_id, principal_id, brain_id, account_identity, operation, host_epoch,
    policy_hash, granted_at, expires_at, answered_count, policy_generation FROM google_read_grants;
DROP TABLE google_read_grants;
ALTER TABLE google_read_grants_next RENAME TO google_read_grants;
CREATE INDEX google_read_grants_brain ON google_read_grants(brain_id);
