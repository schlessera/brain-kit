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
