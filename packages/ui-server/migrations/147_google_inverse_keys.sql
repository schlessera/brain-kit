-- Before a Calendar change or its undo, the host looks through the journal of
-- every chat for evidence about that one event. What identifies an event sits
-- inside each record's JSON, up to once per occurrence of a key, where no index
-- reaches, so each request read and parsed all of a brain's records (#6947).
-- `google_inverse_keys` lists, for each inverse, the values that can match:
-- event or draft ids, and the digests of a target or a snapshot. No title, text, guest
-- or snapshot is copied. The view is the one definition of those values, and
-- the triggers keep the table equal to it. A key only leads to a record; what
-- the record proves is still decided from the record itself.
-- Key '' stands for a value too odd to list: its record is read every time.
-- A migration that rebuilds `google_inverses` must drop the view first, and
-- create it and the triggers again.
CREATE VIEW google_inverse_key_values AS
  WITH held AS (
    SELECT i.session_id, i.inverse_id, i.brain_id, p.type, p.value
    FROM google_inverses i,
      json_each(CASE WHEN json_valid(i.precondition_json) THEN i.precondition_json ELSE '{}' END) p
    WHERE p.key IN ('target', 'returnedTarget', 'unsettledTarget', 'snapshot')
    UNION ALL
    SELECT i.session_id, i.inverse_id, i.brain_id, f.type, f.value
    FROM google_inverses i,
      json_each(CASE WHEN json_valid(i.inverse_json) THEN i.inverse_json ELSE '{}' END) f
    WHERE f.key = 'eventId'
    UNION ALL
    SELECT i.session_id, i.inverse_id, i.brain_id, f.type, f.value
    FROM google_inverses i,
      json_each(CASE WHEN json_valid(i.inverse_json) THEN i.inverse_json ELSE '{}' END) o,
      json_each(CASE WHEN o.type = 'object' THEN o.value ELSE '{}' END) f
    WHERE (o.key = 'result' AND f.key IN ('id', 'fingerprint'))
      OR (o.key = 'undo' AND f.key IN ('calendarEventId', 'calendarTarget', 'calendarFingerprint'))
  )
  SELECT DISTINCT session_id, inverse_id, brain_id,
    CASE WHEN type = 'text' AND length(CAST(value AS BLOB)) <= 8192 THEN value ELSE '' END AS key
  FROM held WHERE typeof(value) = 'text';

-- An ordinary table: resuming an interrupted restore compares every table by rowid.
CREATE TABLE google_inverse_keys (
  session_id TEXT NOT NULL,
  inverse_id TEXT NOT NULL,
  brain_id TEXT NOT NULL,
  key TEXT NOT NULL
);
INSERT INTO google_inverse_keys (session_id, inverse_id, brain_id, key)
  SELECT session_id, inverse_id, brain_id, key FROM google_inverse_key_values;
CREATE INDEX google_inverse_keys_value
  ON google_inverse_keys(brain_id, key, session_id, inverse_id);
CREATE INDEX google_inverse_keys_record ON google_inverse_keys(session_id, inverse_id);

CREATE TRIGGER google_inverse_keys_add AFTER INSERT ON google_inverses
BEGIN
  INSERT INTO google_inverse_keys (session_id, inverse_id, brain_id, key)
    SELECT session_id, inverse_id, brain_id, key FROM google_inverse_key_values
    WHERE session_id = NEW.session_id AND inverse_id = NEW.inverse_id;
END;
CREATE TRIGGER google_inverse_keys_move
AFTER UPDATE OF session_id, inverse_id, brain_id, inverse_json, precondition_json ON google_inverses
BEGIN
  DELETE FROM google_inverse_keys WHERE session_id = OLD.session_id AND inverse_id = OLD.inverse_id;
  INSERT INTO google_inverse_keys (session_id, inverse_id, brain_id, key)
    SELECT session_id, inverse_id, brain_id, key FROM google_inverse_key_values
    WHERE session_id = NEW.session_id AND inverse_id = NEW.inverse_id;
END;
CREATE TRIGGER google_inverse_keys_remove AFTER DELETE ON google_inverses
BEGIN
  DELETE FROM google_inverse_keys WHERE session_id = OLD.session_id AND inverse_id = OLD.inverse_id;
END;
