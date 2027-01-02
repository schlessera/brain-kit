-- An Activity list shows its reader the newest turns or runs of a few
-- principals. Whose a row is, and when it started, are in different tables,
-- so no index can lead to a reader's rows, and a page walked past every newer
-- row of everyone else (#6944). These two tables hold, for each lifecycle and
-- each run rollup, only what such a page seeks by: ids, a principal kind and
-- a time. They are derived: the triggers below write the same values the
-- INSERT ... SELECT statements read, a page is still filtered by the records
-- themselves, and nothing else may read them.
-- `principal_id` is NULL for a row nobody is named for. `position` follows the
-- order the rows were first recorded in, which is how a page orders ties.
-- A migration that rebuilds one of the three tables read here must create its
-- triggers again.
CREATE TABLE activity_lifecycle_audience (
  position INTEGER PRIMARY KEY,
  turn_id TEXT NOT NULL UNIQUE,
  principal_id TEXT,
  -- What the turn's rollup kept of that principal's kind.
  kept_kind TEXT,
  session_id TEXT,
  accepted_at INTEGER NOT NULL
);
INSERT INTO activity_lifecycle_audience (turn_id, principal_id, kept_kind, session_id, accepted_at)
  SELECT l.turn_id, k.principal_id, r.principal_kind, l.session_id, l.accepted_at
  FROM activity_turn_lifecycles l
  LEFT JOIN activity_turn_clients k ON k.turn_id = l.turn_id
  LEFT JOIN activity_run_rollups r ON r.run_id = l.turn_id AND r.principal_id = k.principal_id
  ORDER BY l.rowid;
CREATE INDEX activity_lifecycle_audience_recent
  ON activity_lifecycle_audience(principal_id, kept_kind, accepted_at DESC, turn_id);
CREATE INDEX activity_lifecycle_audience_session
  ON activity_lifecycle_audience(session_id, principal_id, kept_kind, accepted_at DESC);

CREATE TABLE activity_rollup_audience (
  position INTEGER PRIMARY KEY,
  run_id TEXT NOT NULL UNIQUE,
  -- The rollup's own principal, else its turn's.
  principal_id TEXT,
  kept_kind TEXT,
  session_id TEXT,
  job_name TEXT,
  started_at INTEGER NOT NULL
);
INSERT INTO activity_rollup_audience (run_id, principal_id, kept_kind, session_id, job_name, started_at)
  SELECT r.run_id, COALESCE(r.principal_id, k.principal_id), r.principal_kind, r.session_id, r.job_name, r.started_at
  FROM activity_run_rollups r LEFT JOIN activity_turn_clients k ON k.turn_id = r.run_id
  ORDER BY r.rowid;
CREATE INDEX activity_rollup_audience_recent
  ON activity_rollup_audience(principal_id, kept_kind, started_at DESC);
CREATE INDEX activity_rollup_audience_session
  ON activity_rollup_audience(session_id, principal_id, kept_kind, started_at DESC)
  WHERE session_id IS NOT NULL;
CREATE INDEX activity_rollup_audience_job
  ON activity_rollup_audience(job_name, principal_id, kept_kind, started_at DESC)
  WHERE job_name IS NOT NULL;

CREATE TRIGGER activity_lifecycle_audience_add AFTER INSERT ON activity_turn_lifecycles
BEGIN
  INSERT INTO activity_lifecycle_audience (turn_id, principal_id, kept_kind, session_id, accepted_at)
    SELECT NEW.turn_id, k.principal_id, r.principal_kind, NEW.session_id, NEW.accepted_at
    FROM (SELECT 1) LEFT JOIN activity_turn_clients k ON k.turn_id = NEW.turn_id
    LEFT JOIN activity_run_rollups r ON r.run_id = NEW.turn_id AND r.principal_id = k.principal_id;
END;
CREATE TRIGGER activity_lifecycle_audience_move
AFTER UPDATE OF turn_id, session_id, accepted_at ON activity_turn_lifecycles
WHEN NEW.turn_id IS NOT OLD.turn_id OR NEW.session_id IS NOT OLD.session_id OR NEW.accepted_at IS NOT OLD.accepted_at
BEGIN
  UPDATE activity_lifecycle_audience SET (turn_id, principal_id, kept_kind, session_id, accepted_at) = (
    SELECT NEW.turn_id, k.principal_id, r.principal_kind, NEW.session_id, NEW.accepted_at
    FROM (SELECT 1) LEFT JOIN activity_turn_clients k ON k.turn_id = NEW.turn_id
    LEFT JOIN activity_run_rollups r ON r.run_id = NEW.turn_id AND r.principal_id = k.principal_id
  ) WHERE turn_id = OLD.turn_id;
END;
CREATE TRIGGER activity_lifecycle_audience_remove AFTER DELETE ON activity_turn_lifecycles
BEGIN
  DELETE FROM activity_lifecycle_audience WHERE turn_id = OLD.turn_id;
END;

CREATE TRIGGER activity_rollup_audience_add AFTER INSERT ON activity_run_rollups
BEGIN
  INSERT INTO activity_rollup_audience (run_id, principal_id, kept_kind, session_id, job_name, started_at)
    VALUES (NEW.run_id,
      COALESCE(NEW.principal_id, (SELECT principal_id FROM activity_turn_clients WHERE turn_id = NEW.run_id)),
      NEW.principal_kind, NEW.session_id, NEW.job_name, NEW.started_at);
  UPDATE activity_lifecycle_audience SET kept_kind = NEW.principal_kind
    WHERE turn_id = NEW.run_id AND principal_id = NEW.principal_id;
END;
CREATE TRIGGER activity_rollup_audience_move
AFTER UPDATE OF run_id, principal_id, principal_kind, session_id, job_name, started_at ON activity_run_rollups
BEGIN
  UPDATE activity_rollup_audience SET run_id = NEW.run_id,
      principal_id = COALESCE(NEW.principal_id, (SELECT principal_id FROM activity_turn_clients WHERE turn_id = NEW.run_id)),
      kept_kind = NEW.principal_kind, session_id = NEW.session_id, job_name = NEW.job_name,
      started_at = NEW.started_at
    WHERE run_id = OLD.run_id;
  UPDATE activity_lifecycle_audience SET kept_kind =
      (SELECT principal_kind FROM activity_run_rollups
       WHERE run_id = activity_lifecycle_audience.turn_id AND principal_id = activity_lifecycle_audience.principal_id)
    WHERE turn_id IN (OLD.run_id, NEW.run_id);
END;
CREATE TRIGGER activity_rollup_audience_remove AFTER DELETE ON activity_run_rollups
BEGIN
  DELETE FROM activity_rollup_audience WHERE run_id = OLD.run_id;
  UPDATE activity_lifecycle_audience SET kept_kind = NULL WHERE turn_id = OLD.run_id;
END;

CREATE TRIGGER activity_client_audience_add AFTER INSERT ON activity_turn_clients
BEGIN
  UPDATE activity_lifecycle_audience SET principal_id = NEW.principal_id, kept_kind =
      (SELECT principal_kind FROM activity_run_rollups WHERE run_id = NEW.turn_id AND principal_id = NEW.principal_id)
    WHERE turn_id = NEW.turn_id;
  UPDATE activity_rollup_audience SET principal_id = COALESCE(
      (SELECT principal_id FROM activity_run_rollups WHERE run_id = NEW.turn_id), NEW.principal_id)
    WHERE run_id = NEW.turn_id;
END;
CREATE TRIGGER activity_client_audience_move AFTER UPDATE OF turn_id, principal_id ON activity_turn_clients
BEGIN
  UPDATE activity_lifecycle_audience SET (principal_id, kept_kind) = (
      SELECT k.principal_id, r.principal_kind FROM (SELECT 1)
      LEFT JOIN activity_turn_clients k ON k.turn_id = activity_lifecycle_audience.turn_id
      LEFT JOIN activity_run_rollups r ON r.run_id = k.turn_id AND r.principal_id = k.principal_id)
    WHERE turn_id IN (OLD.turn_id, NEW.turn_id);
  UPDATE activity_rollup_audience SET principal_id = COALESCE(
      (SELECT principal_id FROM activity_run_rollups WHERE run_id = activity_rollup_audience.run_id),
      (SELECT principal_id FROM activity_turn_clients WHERE turn_id = activity_rollup_audience.run_id))
    WHERE run_id IN (OLD.turn_id, NEW.turn_id);
END;
CREATE TRIGGER activity_client_audience_remove AFTER DELETE ON activity_turn_clients
BEGIN
  UPDATE activity_lifecycle_audience SET principal_id = NULL, kept_kind = NULL WHERE turn_id = OLD.turn_id;
  UPDATE activity_rollup_audience SET principal_id =
      (SELECT principal_id FROM activity_run_rollups WHERE run_id = OLD.turn_id)
    WHERE run_id = OLD.turn_id;
END;
