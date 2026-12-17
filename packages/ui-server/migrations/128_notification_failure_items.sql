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
--   push_run_id      the run the queued push opens, fixed at its push point
--   push_title       the title the queued push shows, fixed at its push point
--   push_body        the words the queued push says, fixed at its push point
--   acknowledged_through  the start of the job's latest run when the owner
--                    dismissed the item: that run and earlier ones raise no push
ALTER TABLE notification_intents ADD COLUMN first_failed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN failures INTEGER;
ALTER TABLE notification_intents ADD COLUMN last_failed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN signature TEXT;
ALTER TABLE notification_intents ADD COLUMN last_error TEXT;
ALTER TABLE notification_intents ADD COLUMN last_pushed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN last_changed_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN push_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notification_intents ADD COLUMN resolved_at INTEGER;
ALTER TABLE notification_intents ADD COLUMN push_run_id TEXT;
ALTER TABLE notification_intents ADD COLUMN push_title TEXT;
ALTER TABLE notification_intents ADD COLUMN push_body TEXT;
ALTER TABLE notification_intents ADD COLUMN acknowledged_through INTEGER;

-- A failing job's streak is counted on every failing run, under the write
-- lock, over an outage that may hold thousands of runs: by index alone.
CREATE INDEX idx_cron_runs_job_status ON cron_runs(job_name, status, started_at);

-- Rows written before items existed stay plain intents. A job's first item
-- takes over from them when the job next fails (see the notifier).
