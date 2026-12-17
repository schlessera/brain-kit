-- One durable failure item per failing scheduled job, updated in place on
-- every failing run (#5699). A push point marks the row pending again; the
-- columns below carry what the escalating cadence needs to decide one.
--   first_failed_at  start of the streak's first failing run
--   failures         the streak's failure count
--   last_failed_at   start of the latest failing run merged into the item
--   signature        normalised first line of the redacted error tail
--   last_error       the redacted error tail, at most 500 characters
--   last_pushed_at   start of the run that last marked it for delivery
--   last_changed_at  start of the run that last pushed "failing differently"
--   push_count       how many times it was marked for delivery
--   resolved_at      when a success ended the streak
ALTER TABLE notification_intents ADD COLUMN first_failed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN failures INTEGER;
ALTER TABLE notification_intents ADD COLUMN last_failed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN signature TEXT;
ALTER TABLE notification_intents ADD COLUMN last_error TEXT;
ALTER TABLE notification_intents ADD COLUMN last_pushed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN last_changed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN push_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notification_intents ADD COLUMN resolved_at INTEGER;

-- Rows written before items existed: an acknowledged or superseded failure
-- is settled history, and a live one becomes its job's open item, so the
-- first failure after the upgrade updates it instead of paging afresh.
UPDATE notification_intents SET resolved_at = updated_at
  WHERE kind = 'failure' AND acknowledged = 1;
UPDATE notification_intents
  SET first_failed_at = created_at, failures = 1, last_failed_at = created_at,
      last_pushed_at = CASE WHEN status = 'suppressed' THEN NULL ELSE created_at END,
      push_count = CASE WHEN status = 'suppressed' THEN 0 ELSE 1 END
  WHERE kind = 'failure';
