-- A host marker or Activity write may itself be failing. Keep the first
-- cause separately, keyed to the job whose positive settlement ends retries.
CREATE TABLE compute_settlement_failures (
  job_id TEXT PRIMARY KEY,
  site TEXT NOT NULL CHECK (site IN ('budget', 'activity', 'host', 'publication', 'observation', 'visit')),
  failed_at INTEGER NOT NULL
);
