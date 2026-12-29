-- What the host web tools stored for one conversation (#2766), so a result a
-- chat was given stays readable after its executor ends, within finite bounds.
-- The host's handle is the only name a model ever holds; `upstream_id` is the
-- executor's own and grants nothing. No credential is stored: `revision` is a
-- keyed digest of the web configuration and credentials the result was made under.
--
-- Objects hold the immutable stored bytes. A trigger removes one with the last
-- row that refers to it, so rows may share an object.
CREATE TABLE web_result_objects (
  id INTEGER PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  data TEXT NOT NULL
);

-- state  kept     the object holds the result
--        live     issued, but only the executor that made it holds the result
--        evicted  dropped to keep a quota
--        expired  past expires_at and cleaned
-- Rows without an object are what lets a later read say why it is gone.
CREATE TABLE web_results (
  principal_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  handle TEXT NOT NULL,
  upstream_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('kept', 'live', 'evicted', 'expired')),
  object_id INTEGER REFERENCES web_result_objects(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (principal_id, session_id, handle),
  CHECK ((state = 'kept') = (object_id IS NOT NULL))
);
CREATE INDEX web_results_object ON web_results (object_id);
CREATE INDEX web_results_session ON web_results (session_id);
CREATE INDEX web_results_expiry ON web_results (expires_at);

CREATE TRIGGER web_results_release_deleted AFTER DELETE ON web_results
WHEN OLD.object_id IS NOT NULL
BEGIN
  DELETE FROM web_result_objects
  WHERE id = OLD.object_id
    AND NOT EXISTS (SELECT 1 FROM web_results WHERE object_id = OLD.object_id);
END;
CREATE TRIGGER web_results_release_dropped AFTER UPDATE OF object_id ON web_results
WHEN OLD.object_id IS NOT NULL AND NEW.object_id IS NOT OLD.object_id
BEGIN
  DELETE FROM web_result_objects
  WHERE id = OLD.object_id
    AND NOT EXISTS (SELECT 1 FROM web_results WHERE object_id = OLD.object_id);
END;
