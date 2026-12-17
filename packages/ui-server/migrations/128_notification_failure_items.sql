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

-- Rows written before items existed. A scheduled job's failure (its run's
-- rollup is a cron run) becomes that job's item, covering every run up to its
-- last update, so a replayed cursor never raises a run it already coalesced;
-- its notice, unless suppressed, was its last push, and its count is the
-- job's failed runs in `cron_runs` since its last success before it (none
-- recorded there: one). Other failures (sessions, compute jobs) stay plain
-- intents.
UPDATE notification_intents
  SET first_failed_at = created_at, last_failed_at = updated_at,
      last_pushed_at = CASE WHEN status = 'suppressed' THEN NULL ELSE created_at END,
      push_count = CASE WHEN status = 'suppressed' THEN 0 ELSE 1 END,
      failures = MAX(1, (SELECT COUNT(*) FROM cron_runs AS c
        WHERE c.job_name = substr(notification_intents.tag, 9) AND c.status != 'success'
          AND c.started_at <= notification_intents.created_at
          AND c.started_at > COALESCE((SELECT MAX(started_at) FROM cron_runs
            WHERE job_name = c.job_name AND status = 'success'
              AND started_at <= notification_intents.created_at), -1)))
  WHERE kind = 'failure'
    AND run_id IN (SELECT run_id FROM activity_run_rollups WHERE origin = 'cron');
-- An acknowledged failure is settled history when it was superseded by a
-- newer intent of its tag, when its job succeeded since, or when it is no
-- job's item. The newest acknowledged item of a job still failing stays its
-- open item, acknowledged.
UPDATE notification_intents SET resolved_at = updated_at
  WHERE kind = 'failure' AND acknowledged = 1
    AND (first_failed_at IS NULL
      OR EXISTS (SELECT 1 FROM notification_intents AS newer
        WHERE newer.tag = notification_intents.tag AND newer.id > notification_intents.id)
      OR EXISTS (SELECT 1 FROM cron_runs
        WHERE job_name = substr(notification_intents.tag, 9) AND status = 'success'
          AND started_at > notification_intents.created_at)
      OR EXISTS (SELECT 1 FROM activity_run_rollups
        WHERE job_name = substr(notification_intents.tag, 9) AND origin = 'cron'
          AND outcome = 'success' AND started_at > notification_intents.created_at));
