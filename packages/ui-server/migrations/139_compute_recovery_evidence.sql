-- What kind of failure a cause was, never its text. Rows written before this
-- migration have none and read as unknown.
ALTER TABLE compute_settlement_failures ADD COLUMN error_class TEXT;
ALTER TABLE compute_settlement_failures ADD COLUMN error_code TEXT;

-- The owner accepted that a job's durable record is permanently lost (#3347).
-- Kept apart from the job so local settlement can retry after a restart
-- without asking again. It authorizes no provider call and proves no cleanup.
CREATE TABLE compute_accepted_losses (
  job_id TEXT PRIMARY KEY,
  accepted_at INTEGER NOT NULL
);
