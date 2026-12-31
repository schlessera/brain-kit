import { afterEach, describe, expect, test } from "bun:test";

import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addRef, draftReferencedBytes, insertAttachment } from "../src/attachments/store";
import { reconcileAttachments } from "../src/attachments/sweep";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { openSqliteWriter } from "../src/db/write-worker";
import { createDraftStore, DraftAuthError, DraftError } from "../src/drafts/store";
import { createDraftWrites } from "../src/drafts/writes";
import { addPhoto, addSheet, openSet } from "./helpers/photo-set-fixture";
import { seedServingDb } from "./helpers/serving-seed.js";

// The byte totals attachment admission reads. No file is written. Odysseus
// fixtures only.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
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

const pool = (db: Database) =>
  db.query("SELECT bytes, corrected_at, corrected_bytes FROM attachment_pool").all() as Array<{
    bytes: number;
    corrected_at: number | null;
    corrected_bytes: number | null;
  }>;
const summed = (db: Database) =>
  (db.query("SELECT COALESCE(SUM(bytes), 0) AS n FROM attachment_files").get() as { n: number }).n;

function setup(attachmentPoolBytes?: number) {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const clock = { now: 10_000_000 };
  const store = createDraftStore(db, {
    now: () => clock.now,
    ...(attachmentPoolBytes ? { attachmentPoolBytes } : {}),
  });
  const owner = seedServingDb(db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Odysseus phone",
      ttlSeconds: 365 * 24 * 3600,
    }),
  ).id;
  const upload = (name: string, bytes: number) => {
    const { reservationId } = store.reserveAttachment(owner, "draft-ithaca", {
      bytes,
      instanceId: "test",
    });
    store.commitAttachment(owner, "draft-ithaca", {
      reservationId,
      idempotencyKey: name,
      fingerprint: name,
      file: original(crypto.randomUUID(), bytes),
    });
  };
  const boot = async () => {
    const brain = mkdtempSync(join(tmpdir(), "brain-pool-"));
    cleanups.push(() => rmSync(brain, { recursive: true, force: true }));
    const logged: Array<{ body?: unknown; attributes?: unknown }> = [];
    await reconcileAttachments(brain, store, "test", {
      emit: (record: { body?: unknown; attributes?: unknown }) => void logged.push(record),
    } as never);
    return logged.filter(({ body }) => /stored total/.test(String(body)));
  };
  return { db, store, owner, clock, upload, boot };
}

test("the migration seeds the pool's total from the originals already stored (#6886)", () => {
  const dir = mkdtempSync(join(tmpdir(), "brain-pool-migration-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "ui.db");
  let db = createUiDb(path);
  // Back to the schema before it: the total did not exist when these were stored.
  for (const name of ["add", "remove", "resize"]) db.run(`DROP TRIGGER attachment_pool_${name}`);
  db.run("DROP TABLE attachment_pool");
  db.run("DELETE FROM _migrations WHERE filename = '142_attachment_pool_total.sql'");
  insertAttachment(db, "draft-ithaca", original("log", 4096), "odysseus", 1);
  insertAttachment(db, "draft-ithaca", original("chart", 300), "odysseus", 1);
  db.run("UPDATE attachment_files SET state = 'missing' WHERE file_id = 'chart'");
  db.close();
  db = createUiDb(path);
  cleanups.push(() => db.close());
  expect(pool(db), "SEEDED_TOTAL").toEqual([
    { bytes: 4396, corrected_at: null, corrected_bytes: null },
  ]);
  insertAttachment(db, "draft-ithaca", original("raft", 4), "odysseus", 1);
  expect(pool(db)[0]!.bytes).toBe(4400);
});

test("every write that adds, resizes or removes an original keeps the pool's total equal to the sum (#6886)", () => {
  const { db, store, owner, clock, upload } = setup();
  const totals: Array<[string, number, number]> = [];
  const step = (name: string, run: () => void) => {
    run();
    totals.push([name, pool(db)[0]!.bytes, summed(db)]);
  };
  let set = "";
  const orphan = crypto.randomUUID();
  step("upload", () => upload("log", 500));
  step("second upload", () => upload("chart", 70));
  step("empty set", () => (set = openSet(store, owner).file.fileId));
  step("photo", () => addPhoto(store, owner, set, 1, { bytes: 9000 }));
  step("second photo", () => addPhoto(store, owner, set, 2, { bytes: 1000 }));
  step("contact sheet", () => addSheet(store, owner, set, 1, [1, 2], { bytes: 20 }));
  step("photo deleted", () => void store.deletePhoto(owner, set, 1));
  step("adopted", () => store.adoptOrphan(original(orphan, 3)));
  step("missing", () => store.markMissing([orphan]));
  clock.now += 365 * 24 * 3600 * 1000;
  step("sweep", () => store.sweepForget(store.sweepMark().map(({ fileId }) => fileId)));
  expect(
    totals.map(([name, total]) => [name, total]),
    "TOTAL_FOLLOWS_EVERY_WRITE",
  ).toEqual(totals.map(([name, , sum]) => [name, sum]));
  // The writes did move it, both ways.
  expect(totals[0]![1]).toBe(500);
  expect(totals[4]![1]).toBe(10_570);
  expect(totals.at(-1)![1]).toBeLessThan(10_000);
});

test("a refused write leaves the pool's total as it was (#6886)", () => {
  const { db, upload } = setup();
  upload("log", 500);
  expect(() =>
    db.transaction(() => {
      insertAttachment(db, "draft-ithaca", original("chart", 70), "odysseus", 1);
      throw new Error("the raft sank");
    })(),
  ).toThrow("the raft sank");
  expect(pool(db)[0]!.bytes).toBe(500);
});

test("boot corrects a drifted total and records it; a right one records nothing (#6886)", async () => {
  const { db, clock, upload, boot } = setup();
  upload("log", 500);
  expect(await boot(), "RIGHT_TOTAL_IS_SILENT").toEqual([]);
  expect(pool(db)).toEqual([{ bytes: 500, corrected_at: null, corrected_bytes: null }]);
  db.run("UPDATE attachment_pool SET bytes = 620");
  clock.now += 5;
  expect(await boot(), "CORRECTION_LOGGED").toMatchObject([
    {
      severityText: "WARN",
      attributes: {
        "attachment_pool.missing": false,
        "attachment_pool.stored_bytes": 620,
        "attachment_pool.actual_bytes": 500,
      },
    },
  ]);
  const corrected = [{ bytes: 500, corrected_at: 10_000_005, corrected_bytes: -120 }];
  expect(pool(db), "CORRECTION_STORED").toEqual(corrected);
  clock.now += 5;
  expect(await boot()).toEqual([]);
  // The last correction stays on record.
  expect(pool(db)).toEqual(corrected);
});

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const legacyImage = (key: string, bytes: number) => {
  const image = new Uint8Array(bytes);
  image.set(PNG);
  return { idempotencyKey: key, mime: "image/png" as const, name: "oar.png", bytes: image };
};
const lose = (db: Database) => db.run("DELETE FROM attachment_pool");

test("a lost total is repaired by the refused upload that finds it, and every charge still counts (#6886)", () => {
  const { db, store, owner, clock, upload } = setup(1000);
  const reserve = (bytes: number) =>
    store.reserveAttachment(owner, "draft-ithaca", { bytes, instanceId: "test" });
  upload("log", 500);
  reserve(300);
  store.upload(owner, "draft-pylos", legacyImage("oar", 100));
  lose(db);
  clock.now += 5;
  expect(() => reserve(101), "LOST_TOTAL_KEEPS_THE_LIMIT").toThrow("space is full");
  const repaired = [{ bytes: 500, corrected_at: 10_000_005, corrected_bytes: 500 }];
  expect(pool(db), "REPAIR_OUTLIVES_THE_REFUSAL").toEqual(repaired);
  clock.now += 5;
  expect(() => reserve(101)).toThrow("space is full");
  reserve(100);
  expect(() => reserve(1)).toThrow("space is full");
  expect(pool(db), "REPAIRED_ONCE").toEqual(repaired);
});

test("every write that reads the charge repairs a lost total and happens once (#6886)", () => {
  const { db, store, owner } = setup();
  const seen: Array<[string, number, number]> = [];
  const step = <T>(name: string, run: () => T): T => {
    lose(db);
    const result = run();
    const [row] = pool(db);
    seen.push([name, row?.bytes ?? -1, summed(db)]);
    return result;
  };
  const { reservationId } = step("reserve", () =>
    store.reserveAttachment(owner, "draft-ithaca", { bytes: 40, instanceId: "test" }),
  );
  step("commit", () =>
    store.commitAttachment(owner, "draft-ithaca", {
      reservationId,
      idempotencyKey: "log",
      fingerprint: "log",
      file: original(crypto.randomUUID(), 50),
    }),
  );
  step("legacy image", () => store.upload(owner, "draft-pylos", legacyImage("oar", 10)));
  const set = step("empty set", () => openSet(store, owner).file.fileId);
  const photo = { number: 1, idempotencyKey: "photo-1", bytes: 900 };
  const reserved = step("reserve photo", () =>
    store.reservePhoto(owner, set, { ...photo, instanceId: "test" }),
  );
  step("photo", () =>
    store.commitPhoto(owner, set, {
      ...photo,
      reservationId: (reserved as { reservationId: string }).reservationId,
      sha256: "0".repeat(64),
      width: 1200,
      height: 1600,
      capturedAt: 1,
    }),
  );
  step("contact sheet", () => addSheet(store, owner, set, 1, [1], { bytes: 20 }));
  step("photo deleted", () => store.deletePhoto(owner, set, 1));
  expect(
    seen.map(([name, total]) => [name, total]),
    "EACH_WRITE_LEAVES_THE_SUM",
  ).toEqual(seen.map(([name, , sum]) => [name, sum]));
  expect(seen[1]![1]).toBe(50);
  expect(seen[5]![1]).toBe(950);
});

test("a write that runs again after a repair asks for its login again (#6886)", () => {
  const { db, store, owner } = setup();
  lose(db);
  db.run(
    "CREATE TRIGGER while_repairing AFTER INSERT ON attachment_pool BEGIN UPDATE principals SET revoked_at = 1; END",
  );
  expect(
    () => store.reserveAttachment(owner, "draft-ithaca", { bytes: 40, instanceId: "test" }),
    "RETRY_IS_AUTHORIZED_AGAIN",
  ).toThrow(DraftAuthError);
  expect(db.query("SELECT COUNT(*) AS n FROM attachment_reservations").get()).toEqual({ n: 0 });
  expect(pool(db)).toHaveLength(1);
});

test("boot restores a lost total too, and finds nothing left to correct after a write did (#6886)", async () => {
  const { db, upload, boot } = setup();
  upload("log", 500);
  lose(db);
  expect(await boot(), "BOOT_RESTORES").toMatchObject([
    { attributes: { "attachment_pool.missing": true, "attachment_pool.actual_bytes": 500 } },
  ]);
  expect(pool(db)[0]!.bytes).toBe(500);
  lose(db);
  upload("chart", 70);
  expect(await boot()).toEqual([]);
  expect(pool(db)[0]!.bytes).toBe(570);
});

/** The app's own draft writes over a database file, committing on the write worker or inline, and what they log. */
async function writing(inline: boolean, emit?: () => never) {
  const dir = mkdtempSync(join(tmpdir(), "brain-pool-writes-"));
  const db = createUiDb(join(dir, "ui.db"));
  const owner = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus phone",
    ttlSeconds: 3600,
  }).id;
  const writer = openSqliteWriter(db, { inline });
  expect(writer.offloop).toBe(!inline);
  const logged: unknown[] = [];
  const log = { emit: emit ?? ((record: unknown) => void logged.push(record)) } as never;
  const drafts = createDraftWrites(db, { attachmentPoolBytes: 1000 }, writer, log);
  cleanups.push(async () => {
    await writer.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  insertAttachment(db, "draft-ithaca", original("log", 500), owner, 1);
  const reserve = async (bytes: number) =>
    drafts.reserveAttachment(owner, "draft-ithaca", { bytes, instanceId: "test" });
  const refusal = (bytes: number) =>
    reserve(bytes).then(
      () => new Error("nothing was refused"),
      (error: Error) => error,
    );
  return { dir, db, drafts, log, logged, reserve, refusal };
}
const reported = (callSite: string, stored: number | null, actual: number) => ({
  severityText: "WARN",
  body: "the attachment pool's stored total was wrong and was corrected",
  // Every attribute there is: sizes, and no name, id or path.
  attributes: {
    "attachment_pool.missing": stored === null,
    "attachment_pool.stored_bytes": stored ?? 0,
    "attachment_pool.actual_bytes": actual,
    "attachment_pool.call_site": callSite,
  },
});

describe.each([
  ["on the write worker", false],
  ["inline", true],
])("draft writes %s report a repaired total (#6886)", (_name, inline) => {
  test("once, whether the write that found it is refused or answered", async () => {
    const { dir, db, drafts, log, logged, reserve, refusal } = await writing(inline);
    const full = await refusal(501);
    expect(full).toBeInstanceOf(DraftError);
    expect(logged, "ROUTINE_REFUSAL_IS_SILENT").toEqual([]);
    lose(db);
    const refused = await refusal(501);
    expect(logged, "REFUSED_WRITE_REPORTS_ITS_REPAIR").toEqual([reported("write", null, 500)]);
    // The refusal is the one a stored total gives, and carries nothing of the report.
    expect(refused).toBeInstanceOf(DraftError);
    expect({ ...refused }, "REFUSAL_UNCHANGED").toEqual({ ...full });
    expect(await refusal(501)).toBeInstanceOf(DraftError);
    lose(db);
    expect(await reserve(100), "ANSWER_UNCHANGED").toEqual({ reservationId: expect.any(String) });
    expect(logged, "ANSWERED_WRITE_REPORTS_ITS_REPAIR").toEqual([
      reported("write", null, 500),
      reported("write", null, 500),
    ]);
    await reserve(1);
    await reconcileAttachments(dir, drafts, "test", log);
    expect(logged, "NOTHING_LEFT_TO_REPORT").toHaveLength(2);
  });

  test("once, when several writes find it missing together", async () => {
    const { db, logged, reserve } = await writing(inline);
    lose(db);
    await Promise.all([reserve(1), reserve(2), reserve(3)]);
    expect(logged, "ONE_REPAIR_ONE_REPORT").toEqual([reported("write", null, 500)]);
  });

  test("also when the login ended meanwhile, and not when the repair itself failed", async () => {
    const { db, logged, refusal } = await writing(inline);
    db.run(
      "CREATE TRIGGER no_repair BEFORE INSERT ON attachment_pool BEGIN SELECT RAISE(ABORT, 'the raft sank'); END",
    );
    lose(db);
    expect((await refusal(1)).message).toContain("the raft sank");
    expect(logged, "UNCOMMITTED_REPAIR_IS_NOT_REPORTED").toEqual([]);
    db.run("DROP TRIGGER no_repair");
    db.run(
      "CREATE TRIGGER while_repairing AFTER INSERT ON attachment_pool BEGIN UPDATE principals SET revoked_at = 1; END",
    );
    expect(await refusal(1)).toBeInstanceOf(DraftAuthError);
    expect(logged, "REVOKED_WRITE_REPORTS_ITS_REPAIR").toEqual([reported("write", null, 500)]);
  });

  test("and answer as before when the log fails", async () => {
    const { dir, db, drafts, log, reserve, refusal } = await writing(inline, () => {
      throw new Error("the log sank");
    });
    lose(db);
    expect(await refusal(501), "FAILED_LOG_KEEPS_THE_REFUSAL").toBeInstanceOf(DraftError);
    lose(db);
    expect(await reserve(1), "FAILED_LOG_KEEPS_THE_ANSWER").toEqual({
      reservationId: expect.any(String),
    });
    lose(db);
    await reconcileAttachments(dir, drafts, "test", log);
    expect(pool(db)[0]!.bytes, "FAILED_LOG_KEEPS_THE_BOOT_REPAIR").toBe(500);
  });
});

test("boot reports a drifted total through the app's writes once, as startup (#6886)", async () => {
  const { dir, db, drafts, log, logged } = await writing(false);
  db.run("UPDATE attachment_pool SET bytes = 620");
  await reconcileAttachments(dir, drafts, "test", log);
  await reconcileAttachments(dir, drafts, "test", log);
  expect(logged, "BOOT_REPORTS_ONCE").toEqual([reported("startup", 620, 500)]);
});
