-- The Word document reader (#5702, docs/decisions/docx-reader.md) adds the
-- `document` kind and the `docx` reader. SQLite cannot change a CHECK in place,
-- so attachment_files is rebuilt exactly as 077 and 122 made it, with only the
-- two values added to its checks. Every row is kept as it was: an original
-- stored as `archive` before the reader existed stays `archive` with no reader.
-- Its one index is made again. No trigger, view or foreign key names the table.
CREATE TABLE attachment_files_next (
  file_id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  stored_name TEXT NOT NULL,
  incoming_name TEXT,
  media_type TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pdf', 'text', 'track', 'image', 'document', 'archive', 'binary')),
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
