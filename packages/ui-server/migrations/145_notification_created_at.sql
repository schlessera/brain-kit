-- Raising a notification asks how many were created in the last hour, for the
-- global rate cap (#6945). This lets it seek to the hour instead of reading
-- every notification ever kept.
CREATE INDEX idx_notification_intents_created ON notification_intents(created_at);
