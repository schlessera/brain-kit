-- Owner-published HTML snapshots. The management id is never a public credential.
CREATE TABLE file_links (
  id TEXT PRIMARY KEY NOT NULL,
  token TEXT UNIQUE NOT NULL,
  brain TEXT NOT NULL,
  origin TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  checksum_failed_at INTEGER
) STRICT;

-- Keep memory per public reader bounded even for a slow client.
CREATE TABLE file_link_parts (
  link_id TEXT NOT NULL REFERENCES file_links(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK (part >= 0),
  bytes BLOB NOT NULL CHECK (length(bytes) > 0),
  sha256 TEXT CHECK (length(sha256) = 64),
  PRIMARY KEY (link_id, part)
) STRICT;

-- Published parts are write-once. A later modification invalidates the
-- part, including a replacement that would pass the length check.
CREATE TRIGGER file_link_part_changed AFTER UPDATE OF bytes, part, link_id ON file_link_parts
BEGIN
  UPDATE file_link_parts SET sha256 = NULL WHERE link_id = NEW.link_id AND part = NEW.part;
END;

-- Check completeness on lookup and in the owner's list without loading the
-- BLOBs into memory. Part numbers are unique, nonnegative and start at zero.
CREATE VIEW file_link_status AS
SELECT file_links.*, checksum_failed_at IS NULL AND (
  SELECT coalesce(sum(length(bytes)), 0) = file_links.size
     AND count(*) = count(sha256)
     AND count(*) = coalesce(max(part), -1) + 1
  FROM file_link_parts WHERE link_id = file_links.id
) AS complete
FROM file_links;
