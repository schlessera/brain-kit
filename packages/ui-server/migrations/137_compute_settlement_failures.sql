-- A host marker or Activity write may itself be failing. Keep each outage's
-- first cause separately, keyed to its job. A proven recovery resolves the
-- open cause and keeps the row; settlement ends the job's retries.
CREATE TABLE compute_settlement_failures (
  job_id TEXT NOT NULL,
  site TEXT NOT NULL CHECK (site IN ('budget', 'activity', 'host', 'publication', 'observation', 'visit')),
  failed_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE UNIQUE INDEX compute_settlement_failures_open
  ON compute_settlement_failures(job_id) WHERE resolved_at IS NULL;
