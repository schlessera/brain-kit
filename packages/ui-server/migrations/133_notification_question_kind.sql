-- A question nobody answered within its grace window raises a notification
-- intent of its own kind (#6495, docs/decisions/question-waiting-push.md).
-- `session_id` names the chat that asked, which the push opens; only that kind
-- carries one. SQLite cannot change a CHECK in place, so notification_intents
-- is rebuilt exactly as 007, 009 and 128 left it, with only the `question`
-- kind and the column added. Every row is kept as it was, and the
-- AUTOINCREMENT counter carries over, so an id dismissed and pruned before the
-- upgrade is never handed out again. Its three indexes (007, 100) are made
-- again. No trigger, view or foreign key names the table.
CREATE TABLE notification_intents_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  span_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('failure', 'completion', 'stuck', 'question')),
  tag TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'send_failed', 'suppressed')),
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  send_attempts INTEGER NOT NULL DEFAULT 0,
  first_failed_at INTEGER,
  failures INTEGER,
  last_failed_at INTEGER,
  signature TEXT,
  last_error TEXT,
  last_pushed_at INTEGER,
  last_changed_at INTEGER,
  push_count INTEGER NOT NULL DEFAULT 0,
  resolved_at INTEGER,
  push_run_id TEXT,
  push_title TEXT,
  push_body TEXT,
  acknowledged_through INTEGER,
  session_id TEXT,
  CHECK ((kind = 'question') = (session_id IS NOT NULL))
);
INSERT INTO notification_intents_next (id, run_id, span_id, kind, tag, title, body, status,
    acknowledged, created_at, updated_at, send_attempts, first_failed_at, failures, last_failed_at,
    signature, last_error, last_pushed_at, last_changed_at, push_count, resolved_at, push_run_id,
    push_title, push_body, acknowledged_through)
  SELECT id, run_id, span_id, kind, tag, title, body, status,
    acknowledged, created_at, updated_at, send_attempts, first_failed_at, failures, last_failed_at,
    signature, last_error, last_pushed_at, last_changed_at, push_count, resolved_at, push_run_id,
    push_title, push_body, acknowledged_through FROM notification_intents;
DELETE FROM sqlite_sequence WHERE name = 'notification_intents_next';
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'notification_intents_next', seq FROM sqlite_sequence WHERE name = 'notification_intents';
DROP TABLE notification_intents;
ALTER TABLE notification_intents_next RENAME TO notification_intents;
CREATE INDEX idx_notification_intents_status ON notification_intents(status, created_at);
CREATE INDEX idx_notification_intents_tag ON notification_intents(tag, created_at DESC);
CREATE INDEX idx_notification_intents_run ON notification_intents(run_id, kind);
