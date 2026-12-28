-- Contact sheets of a photo set (#6584): pictures that show many of the set's
-- photos at once, each with its number. One row per sheet, stored at
-- `sheet-<number>.jpg` in the set's directory. `photos` is the JSON list of the
-- numbers it shows. A sheet has a row only while every photo it shows is stored,
-- and a finished set has either sheets that show all its photos or none.
CREATE TABLE photo_set_sheets (
  file_id TEXT NOT NULL,
  number INTEGER NOT NULL CHECK (number > 0),
  photos TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  sha256 TEXT NOT NULL,
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (file_id, number)
);
