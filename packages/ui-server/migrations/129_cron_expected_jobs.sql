-- The jobs the container crontab was last emitted with (#5714): written by
-- `brain-ui-cron crontab` at container start, the whole set replaced each
-- time. The server compares each job's schedule with its `cron_runs` history
-- to notice a job that silently stopped running.
--   job_name    the wrapper's job name, as `cron_runs.job_name` records it;
--               two crontab lines may carry one name, so it is not a key
--   schedule    the five-field schedule the crontab line carries
--   time_zone   the zone cron evaluates it in: the emitting process's own
--   emitted_at  when the crontab was emitted
CREATE TABLE cron_expected_jobs (
  job_name TEXT NOT NULL,
  schedule TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  emitted_at INTEGER NOT NULL
);
CREATE INDEX idx_cron_expected_jobs_name ON cron_expected_jobs(job_name);
