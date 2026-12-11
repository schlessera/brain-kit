-- A draft save's or draft undo's reservation of its draft (#5604 item 72): taken
-- in one immediate transaction with its last send-lock check, and held until its
-- request to Google settles. A send card does not take the draft's lock while a
-- reservation is live, so no card opens between that check and the request. It
-- keeps the brain and Gmail's draft id, no account and no content, and names the
-- host that took it: it lapses at `expires_at`, or once that host's lease lapses.
CREATE TABLE google_draft_mutations (
  reservation_id TEXT PRIMARY KEY,
  brain_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  host_epoch TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at)
);
CREATE INDEX google_draft_mutations_draft ON google_draft_mutations(brain_id, draft_id);

-- Each host's latest policy observation (#5604 item 72), one row per host epoch,
-- apart from the chat-owned safety collections: deleting a chat never erases the
-- policy hash a host compares its next turn's with. Seeded with the last hash
-- each host's surviving collections recorded, as 119's trigger read it.
CREATE TABLE google_policy_observations (
  host_epoch TEXT PRIMARY KEY,
  policy_hash TEXT NOT NULL
);
INSERT INTO google_policy_observations(host_epoch, policy_hash)
  SELECT c.host_epoch, c.policy_hash FROM safety_collections c
  WHERE c.host_epoch IS NOT NULL AND c.policy_hash IS NOT NULL
    AND c.rowid=(SELECT MAX(d.rowid) FROM safety_collections d
      WHERE d.host_epoch=c.host_epoch AND d.policy_hash IS NOT NULL);

-- 119's comparison, against the host's row instead of its surviving collections:
-- a difference voids every allowance whose hash differs. A host's first
-- observation (no row yet) compares with every other host's row instead: the
-- hash is the policy file's bytes', so every release hashes one policy the
-- same, and another host's different last hash is a change (#5604 item 72).
-- With no other row, or every other on its hash, it voids nothing. A
-- collection that names no host keeps 112's comparison. Missing evidence still
-- affects only its chat. Each known hash a host's collection records then
-- becomes that host's row.
DROP TRIGGER google_allowances_policy_change;
CREATE TRIGGER google_allowances_policy_change AFTER UPDATE OF policy_hash ON safety_collections
BEGIN
  DELETE FROM google_session_allowances WHERE (NEW.policy_hash IS NOT NULL AND policy_hash<>NEW.policy_hash
      AND (NEW.host_epoch IS NULL OR COALESCE((SELECT o.policy_hash FROM google_policy_observations o
        WHERE o.host_epoch=NEW.host_epoch),(SELECT o.policy_hash FROM google_policy_observations o
        WHERE o.host_epoch<>NEW.host_epoch AND o.policy_hash<>NEW.policy_hash LIMIT 1),
        NEW.policy_hash)<>NEW.policy_hash))
    OR (NEW.policy_hash IS NULL AND session_id=NEW.session_id);
  DELETE FROM google_policy_observations WHERE NEW.policy_hash IS NOT NULL AND host_epoch=NEW.host_epoch;
  INSERT INTO google_policy_observations(host_epoch, policy_hash)
    SELECT NEW.host_epoch, NEW.policy_hash WHERE NEW.host_epoch IS NOT NULL AND NEW.policy_hash IS NOT NULL;
END;
