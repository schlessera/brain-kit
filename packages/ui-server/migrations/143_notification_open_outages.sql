-- The notifier's tick and its schedule check read the failure and missed
-- items whose outage is still open (#6942). An acknowledged item stays open
-- until its job recovers, so 141's index over unacknowledged intents cannot
-- answer them; a resolved item leaves this one.
CREATE INDEX idx_notification_intents_open_outage
  ON notification_intents(tag)
  WHERE kind = 'failure' AND first_failed_at IS NOT NULL AND resolved_at IS NULL;
