-- A turn's safety collection names the host that began it (#5604 item 65), and
-- the allowance policy trigger compares a collection's policy hash only with the
-- last one the same host recorded, never with another host's: two versions that
-- hash one policy differently void nothing, while a change any host sees still
-- voids every allowance whose hash differs, as 112 did. A host's first
-- collection is no change. A collection that names no host (one recorded before
-- this migration, or by an older binary during its deploy) keeps 112's
-- comparison: fail closed.
ALTER TABLE safety_collections ADD COLUMN host_epoch TEXT;
CREATE INDEX safety_collections_host ON safety_collections(host_epoch);

DROP TRIGGER google_allowances_policy_change;
-- Missing evidence still affects only its chat.
CREATE TRIGGER google_allowances_policy_change AFTER UPDATE OF policy_hash ON safety_collections
BEGIN
  DELETE FROM google_session_allowances WHERE (NEW.policy_hash IS NOT NULL AND policy_hash<>NEW.policy_hash
      AND (NEW.host_epoch IS NULL OR COALESCE((SELECT c.policy_hash FROM safety_collections c
        WHERE c.host_epoch=NEW.host_epoch AND c.id<>NEW.id AND c.policy_hash IS NOT NULL
        ORDER BY c.rowid DESC LIMIT 1),NEW.policy_hash)<>NEW.policy_hash))
    OR (NEW.policy_hash IS NULL AND session_id=NEW.session_id);
END;
