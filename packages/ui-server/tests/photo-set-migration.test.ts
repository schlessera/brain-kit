import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client";

// Migration 135 (#6581) admits the photo-set kind. It rebuilds attachment_files
// again, so every earlier row must survive as it was.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const insert = (kind: string, bytes: number, fileId: string) =>
  `INSERT INTO attachment_files (file_id, draft_id, sha256, bytes, stored_name, incoming_name, media_type, kind, reader,
     track_rejected, track_json, state, created_at, created_by, ever_referenced, unreferenced_since, created_by_account)
   VALUES ('${fileId}', 'draft-ithaca', '${"c".repeat(64)}', ${bytes}, 'route.gpx', 'Route.gpx', 'application/gpx+xml',
     '${kind}', 'none', 1, '{"name":"route.gpx"}', 'stored', 42, 'principal-penelope', 1, 77, 'owner')`;

test("the rebuild keeps every row as it was and admits a photo set, even one without a photo", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-photo-set-migration-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  let db = createUiDb(path);
  db.run(insert("track", 4096, "legacy-track"));
  const before = db.query("SELECT * FROM attachment_files").all();
  // Re-run 135 over the existing rows.
  db.run("DROP TABLE photo_sets");
  db.run("DROP TABLE photo_set_photos");
  db.run("DELETE FROM _migrations WHERE filename = '135_photo_sets.sql'");
  db.close();
  db = createUiDb(path);
  cleanups.push(() => db.close());
  expect(db.query("SELECT * FROM attachment_files").all(), "MIGRATION_ROWS_KEPT").toEqual(before);
  expect(
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attachment_files' AND sql IS NOT NULL",
      )
      .all(),
  ).toEqual([{ name: "attachment_files_draft" }]);
  db.run(insert("photo-set", 0, "empty-set"));
  expect(() => db.run(insert("track", 0, "empty-track"))).toThrow(/CHECK constraint/);
  expect(() => db.run(insert("album", 4096, "album"))).toThrow(/CHECK constraint/);
});
