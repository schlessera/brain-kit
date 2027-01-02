-- The Activity inbox polls unacknowledged intents by when each was last
-- raised, newest first (#6883). Acknowledged ones stay for a retention
-- window, so the index leaves them out.
CREATE INDEX idx_notification_intents_inbox
  ON notification_intents(MAX(created_at, COALESCE(last_pushed_at, 0))) WHERE acknowledged = 0;
