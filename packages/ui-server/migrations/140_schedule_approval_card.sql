-- An operator can approve a schedule on the host's own card in a chat (#916),
-- so an approval's channel is `http` (the approval route) or `card`. SQLite
-- cannot change a CHECK in place, so schedule_approvals is rebuilt exactly as
-- 030 made it, with only that value added; every approval so far came over
-- HTTP and is kept as it was. schedule_tasks references the table: its rows
-- have no parent between the drop and the copy back, so the constraint is
-- checked when this migration's transaction commits.
PRAGMA defer_foreign_keys = ON;
CREATE TABLE schedule_approvals_kept AS SELECT * FROM schedule_approvals;
DROP TABLE schedule_approvals;
CREATE TABLE schedule_approvals (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL UNIQUE REFERENCES schedule_proposals(id),
  approver_principal_id TEXT NOT NULL,
  approver_kind TEXT NOT NULL CHECK (approver_kind IN ('owner', 'ambient')),
  channel TEXT NOT NULL CHECK (channel IN ('http', 'card')),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
  nonce TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  consumed_at INTEGER
);
INSERT INTO schedule_approvals (id, proposal_id, approver_principal_id, approver_kind, channel, fingerprint,
    nonce, approved_at, consumed_at)
  SELECT id, proposal_id, approver_principal_id, approver_kind, channel, fingerprint,
    nonce, approved_at, consumed_at FROM schedule_approvals_kept;
DROP TABLE schedule_approvals_kept;
CREATE TRIGGER schedule_approvals_immutable BEFORE UPDATE ON schedule_approvals
WHEN NEW.id != OLD.id OR NEW.proposal_id != OLD.proposal_id
  OR NEW.approver_principal_id != OLD.approver_principal_id OR NEW.approver_kind != OLD.approver_kind
  OR NEW.channel != OLD.channel OR NEW.fingerprint != OLD.fingerprint OR NEW.nonce != OLD.nonce
  OR NEW.approved_at != OLD.approved_at OR OLD.consumed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Schedule approvals are immutable'); END;
