-- Photo sets (#6581, docs/decisions/photo-capture.md): many photos stored as
-- one attachment. The set is one attachment_files row of the `photo-set` kind,
-- so references, pool accounting, handoff and cleanup treat it as one original.
--
-- SQLite cannot change a CHECK in place, so attachment_files is rebuilt exactly
-- as 132 made it, with the kind added and `bytes` allowed to be 0 for a set that
-- holds no photo. For a set, `bytes` is what its photos take together and
-- `sha256` the digest of their numbers and digests. Every row is kept as it was.
-- Its one index is made again. No trigger, view or foreign key names the table.
CREATE TABLE attachment_files_next (
  file_id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0 OR (kind = 'photo-set' AND bytes = 0)),
  stored_name TEXT NOT NULL,
  incoming_name TEXT,
  media_type TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pdf', 'text', 'track', 'image', 'document', 'archive', 'photo-set', 'binary')),
  reader TEXT NOT NULL CHECK (reader IN ('pdf', 'text', 'track', 'image', 'docx', 'none')),
  track_rejected INTEGER NOT NULL DEFAULT 0 CHECK (track_rejected IN (0, 1)),
  track_json TEXT,
  state TEXT NOT NULL DEFAULT 'stored' CHECK (state IN ('stored', 'deleting', 'missing')),
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  ever_referenced INTEGER NOT NULL DEFAULT 0 CHECK (ever_referenced IN (0, 1)),
  unreferenced_since INTEGER,
  created_by_account TEXT
);
INSERT INTO attachment_files_next (file_id, draft_id, sha256, bytes, stored_name, incoming_name, media_type,
    kind, reader, track_rejected, track_json, state, created_at, created_by, ever_referenced,
    unreferenced_since, created_by_account)
  SELECT file_id, draft_id, sha256, bytes, stored_name, incoming_name, media_type,
    kind, reader, track_rejected, track_json, state, created_at, created_by, ever_referenced,
    unreferenced_since, created_by_account FROM attachment_files;
DROP TABLE attachment_files;
ALTER TABLE attachment_files_next RENAME TO attachment_files;
CREATE INDEX attachment_files_draft ON attachment_files(draft_id);

-- What only a set has.
-- `session_id` is the session of the draft its first photo creates, when none is stored yet.
CREATE TABLE photo_sets (
  file_id TEXT PRIMARY KEY,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'finished')),
  session_id TEXT
);

-- One row per photo ever stored in a set, at `photo-<number>.jpg` in the set's
-- directory. A deleted photo keeps its row, so neither its number nor its
-- upload key stores another photo.
CREATE TABLE photo_set_photos (
  file_id TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number > 0),
  idempotency_key TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  sha256 TEXT NOT NULL,
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  captured_at INTEGER,
  deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (file_id, number),
  UNIQUE (file_id, idempotency_key)
);
