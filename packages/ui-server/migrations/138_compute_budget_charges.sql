-- A missing or damaged reservation cannot release an admitted charge.
-- Keep the scope and amount from admission, and the first verified settlement,
-- independent of the mutable reservation. Unknown actual spend retains the hold.
CREATE TABLE compute_budget_charges (
  job_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  session_id TEXT,
  reserved_at INTEGER NOT NULL,
  day_start INTEGER GENERATED ALWAYS AS (reserved_at - reserved_at % 86400000) STORED,
  reserved_usd REAL,
  settled_at INTEGER,
  actual_usd REAL
);
INSERT INTO compute_budget_charges (job_id, turn_id, session_id, reserved_at, reserved_usd, settled_at, actual_usd)
SELECT job_id, turn_id, session_id, reserved_at, reserved_usd,
  CASE WHEN status = 'settled' THEN settled_at END,
  CASE WHEN status = 'settled' AND settled_at IS NOT NULL THEN actual_usd END
FROM compute_budget_reservations;
CREATE INDEX compute_budget_charges_turn ON compute_budget_charges(turn_id);
CREATE INDEX compute_budget_charges_session ON compute_budget_charges(session_id);
CREATE INDEX compute_budget_charges_day ON compute_budget_charges(day_start);

-- No later writer can move or shrink admission. Only a matching first
-- settlement can replace the amount used for totals.
CREATE TRIGGER compute_charge_write_once BEFORE UPDATE ON compute_budget_charges
WHEN NEW.job_id IS NOT OLD.job_id OR NEW.turn_id IS NOT OLD.turn_id
  OR NEW.session_id IS NOT OLD.session_id OR NEW.reserved_at IS NOT OLD.reserved_at
  OR NEW.reserved_usd IS NOT OLD.reserved_usd OR OLD.settled_at IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM compute_budget_reservations r WHERE r.job_id = NEW.job_id
      AND r.status = 'settled' AND r.settled_at = NEW.settled_at AND r.actual_usd IS NEW.actual_usd
  )
BEGIN
  SELECT RAISE(ABORT, 'Inconsistent compute budget charge');
END;

-- The charge can settle before the job, Activity or the hosting record.
-- Remember the outstanding work independently of the binding needed to
-- perform it. Losing or restoring the binding must not cancel that work.
CREATE TABLE compute_unfinished_jobs (job_id TEXT PRIMARY KEY);
INSERT INTO compute_unfinished_jobs SELECT job_id FROM compute_hosted_jobs WHERE settled_at IS NULL;
CREATE TRIGGER compute_track_job AFTER INSERT ON compute_hosted_jobs
WHEN NEW.settled_at IS NULL
BEGIN
  INSERT INTO compute_unfinished_jobs (job_id) VALUES (NEW.job_id) ON CONFLICT DO NOTHING;
END;

-- Boot, diagnostics and the owner read agree on what still needs recovery.
-- Only charges without any evidence of admission can be orphans.
CREATE INDEX compute_budget_charges_pending ON compute_budget_charges(job_id) WHERE settled_at IS NULL;
CREATE INDEX compute_budget_reservations_active ON compute_budget_reservations(job_id) WHERE status = 'active';
CREATE VIEW compute_pending_settlements AS
  SELECT job_id, 0 AS orphan, NULL AS reserved_usd
  FROM compute_hosted_jobs WHERE settled_at IS NULL
  UNION ALL
  SELECT job_id, 0, NULL FROM compute_unfinished_jobs u
  WHERE NOT EXISTS (SELECT 1 FROM compute_hosted_jobs WHERE job_id = u.job_id)
  UNION ALL
  SELECT job_id, 1, reserved_usd FROM compute_budget_charges c
  WHERE settled_at IS NULL AND NOT EXISTS (SELECT 1 FROM compute_hosted_jobs WHERE job_id = c.job_id)
    AND NOT EXISTS (SELECT 1 FROM compute_unfinished_jobs WHERE job_id = c.job_id)
  UNION ALL
  SELECT job_id, 1, reserved_usd FROM compute_budget_reservations r
  WHERE status = 'active' AND NOT EXISTS (SELECT 1 FROM compute_budget_charges WHERE job_id = r.job_id)
    AND NOT EXISTS (SELECT 1 FROM compute_hosted_jobs WHERE job_id = r.job_id)
    AND NOT EXISTS (SELECT 1 FROM compute_unfinished_jobs WHERE job_id = r.job_id);
