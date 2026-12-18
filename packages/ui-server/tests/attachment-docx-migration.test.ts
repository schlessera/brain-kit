import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createUiDb } from "../src/db/client";

// Migration 132 (#5702) widens attachment_files' kind and reader checks for the
// Word reader. It rebuilds the table, so every earlier row must survive as it was.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const insert = (kind: string, reader: string, fileId: string) =>
  `INSERT INTO attachment_files (file_id, draft_id, sha256, bytes, stored_name, incoming_name, media_type, kind, reader,
     track_rejected, track_json, state, created_at, created_by, ever_referenced, unreferenced_since, created_by_account)
   VALUES ('${fileId}', 'draft-ithaca', '${"c".repeat(64)}', 4096, 'ledger.zip', 'Ledger.zip', 'application/zip',
     '${kind}', '${reader}', 0, NULL, 'stored', 42, 'principal-penelope', 1, 77, 'owner')`;

test("the rebuild keeps every row as it was and admits the document kind and docx reader", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-docx-migration-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  let db = createUiDb(path);
  db.run(insert("archive", "none", "legacy-archive"));
  const before = db.query("SELECT * FROM attachment_files").all();
  // Re-run 132 over the existing rows.
  db.run("DELETE FROM _migrations WHERE filename = '132_attachment_docx_reader.sql'");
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
  db.run(insert("document", "docx", "ledger-docx"));
  expect(
    db.query("SELECT kind, reader FROM attachment_files WHERE file_id = 'ledger-docx'").get(),
    "MIGRATION_DOCX_ADMITTED",
  ).toEqual({ kind: "document", reader: "docx" });
  expect(() => db.run(insert("spreadsheet", "none", "sheet"))).toThrow(/CHECK constraint/);
  expect(() => db.run(insert("document", "xlsx", "sheet"))).toThrow(/CHECK constraint/);
});
