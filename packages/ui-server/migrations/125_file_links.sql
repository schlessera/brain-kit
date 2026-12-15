-- Owner-published HTML snapshots. The management id is never a public credential.
CREATE TABLE file_links (
  id TEXT PRIMARY KEY NOT NULL,
  token TEXT UNIQUE NOT NULL,
  brain TEXT NOT NULL,
  origin TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

-- Keep memory per public reader bounded even for a slow client.
CREATE TABLE file_link_parts (
  link_id TEXT NOT NULL REFERENCES file_links(id) ON DELETE CASCADE,
  part INTEGER NOT NULL CHECK (part >= 0),
  bytes BLOB NOT NULL CHECK (length(bytes) > 0),
  PRIMARY KEY (link_id, part)
) STRICT;

-- Check completeness on lookup and in the owner's list without loading the
-- BLOBs into memory. Part numbers are unique, nonnegative and start at zero.
CREATE VIEW file_link_status AS
SELECT file_links.*, (
  SELECT coalesce(sum(length(bytes)), 0) = file_links.size
     AND count(*) = coalesce(max(part), -1) + 1
  FROM file_link_parts WHERE link_id = file_links.id
) AS complete
FROM file_links;
