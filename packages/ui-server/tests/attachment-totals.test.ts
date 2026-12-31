import { afterEach, expect, test } from "bun:test";

import { addRef, draftReferencedBytes, insertAttachment } from "../src/attachments/store";
import { createUiDb } from "../src/db/client";

// The byte totals attachment admission reads. No file is written. Odysseus
// fixtures only.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

const original = (fileId: string, bytes: number) => ({
  fileId,
  sha256: "0".repeat(64),
  bytes,
  storedName: `${fileId}.txt`,
  incomingName: null,
  mediaType: "text/plain",
  kind: "text" as const,
  reader: "text" as const,
  trackRejected: false,
  track: null,
});

test("draft bytes count a file once however many drafts and snapshots hold it, and no sent-only file (#6885)", () => {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const add = (fileId: string, bytes: number) =>
    insertAttachment(db, "draft-ithaca", original(fileId, bytes), "odysseus", 1);
  add("shared", 1);
  add("outgoing-only", 10);
  add("sent-only", 100);
  add("unbound", 1000);
  expect(draftReferencedBytes(db)).toBe(0);
  addRef(db, "shared", "draft", "draft-ithaca", 1);
  addRef(db, "shared", "draft", "draft-pylos", 1);
  addRef(db, "shared", "outgoing", "snap-1", 1);
  addRef(db, "shared", "message", "turn-1", 1);
  addRef(db, "outgoing-only", "outgoing", "snap-1", 1);
  addRef(db, "sent-only", "message", "turn-1", 1);
  expect(draftReferencedBytes(db), "EACH_DRAFT_FILE_ONCE").toBe(11);
});
