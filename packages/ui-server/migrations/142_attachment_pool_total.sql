-- What the attachment pool charges for originals, kept in the transaction of
-- every write that adds, removes or resizes one, so an upload's admission
-- does not add up a table that grows with every sent file (#6886).
-- A migration that rebuilds attachment_files must create the triggers again.
CREATE TABLE attachment_pool (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL,
  -- The last repair of a wrong or missing total, and by how much it was off.
  corrected_at INTEGER,
  corrected_bytes INTEGER
);
INSERT INTO attachment_pool (id, bytes) SELECT 1, COALESCE(SUM(bytes), 0) FROM attachment_files;

CREATE TRIGGER attachment_pool_add AFTER INSERT ON attachment_files
BEGIN
  UPDATE attachment_pool SET bytes = bytes + NEW.bytes;
END;
CREATE TRIGGER attachment_pool_remove AFTER DELETE ON attachment_files
BEGIN
  UPDATE attachment_pool SET bytes = bytes - OLD.bytes;
END;
CREATE TRIGGER attachment_pool_resize AFTER UPDATE OF bytes ON attachment_files
BEGIN
  UPDATE attachment_pool SET bytes = bytes + NEW.bytes - OLD.bytes;
END;
