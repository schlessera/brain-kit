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
  part INTEGER NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (link_id, part)
) STRICT, WITHOUT ROWID;
