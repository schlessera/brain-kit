import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ATTACHMENT_DIR,
  ATTACHMENT_GRACE_MS,
  ATTACHMENT_UNBOUND_TTL_MS,
} from "@schlessera/brain-ui-sdk/protocol";

import type { Logger } from "@opentelemetry/api-logs";
import { reconcileAttachments, sweepAttachments } from "../src/attachments/sweep";
import { mapBounded, photoNumbers, verifyOriginals } from "../src/attachments/verify";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { createDraftStore } from "../src/drafts/store";
import {
  addPhoto,
  addSheet,
  digestOf,
  jpeg,
  openSet,
  sheetJpeg,
} from "./helpers/photo-set-fixture";
import { seedServingDb } from "./helpers/serving-seed.js";

// A photo set's files (#6581): restart, cleanup, boot reconciliation and the
// check before a send, against a real directory. Odysseus fixtures only.

const DRAFT = "draft-ithaca";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup() {
  const home = mkdtempSync(join(tmpdir(), "brain-photo-set-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const brain = join(home, "brain");
  mkdirSync(brain);
  const clock = { now: 10_000_000 };
  /** Open the host's database, as each start of the server does. */
  const start = () => {
    const db = createUiDb(join(home, "ui.db"));
    cleanups.push(() => db.close());
    return { db, store: createDraftStore(db, { now: () => clock.now }) };
  };
  const first = start();
  const owner = seedServingDb(first.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Odysseus phone",
      ttlSeconds: 365 * 24 * 3600,
    }),
  ).id;
  const dir = (id: string) => join(brain, ATTACHMENT_DIR, id);
  /** A set of the draft holding photos `numbers`, with their files. */
  const setOf = (...numbers: number[]) => {
    const { fileId } = openSet(first.store, owner).file;
    for (const number of numbers) addPhoto(first.store, owner, fileId, number, { brain });
    return fileId;
  };
  const charged = () =>
    (first.db.query("SELECT SUM(bytes) AS n FROM attachment_files").get() as { n: number }).n;
  return { brain, clock, start, owner, dir, setOf, charged, ...first };
}

const save = (
  { store, owner }: Pick<ReturnType<typeof setup>, "store" | "owner">,
  ifMatch: number,
  fileIds: string[],
) =>
  store.save(owner, DRAFT, {
    ifMatch,
    idempotencyKey: `save-${ifMatch}`,
    sessionId: null,
    text: "The hull",
    attachmentIds: [],
    fileIds,
  });

test("an unfinished set survives a restart and the one-hour cleanup", async () => {
  const { brain, clock, start, owner, dir, setOf, db } = setup();
  const id = setOf(1, 2, 3);
  db.close();
  const after = start();
  expect(await reconcileAttachments(brain, after.store, "second")).toEqual({
    adopted: [],
    missing: [],
  });
  clock.now += ATTACHMENT_UNBOUND_TTL_MS * 2;
  expect(await sweepAttachments(brain, after.store)).toEqual([]);
  expect(after.store.get(owner, DRAFT).files).toMatchObject([
    { fileId: id, photoSet: { state: "open", count: 3, lastNumber: 3 } },
  ]);
  expect(readdirSync(dir(id)).sort()).toEqual(["photo-001.jpg", "photo-002.jpg", "photo-003.jpg"]);
  expect(addPhoto(after.store, owner, id, 4, { brain }).file.photoSet!.count).toBe(4);
});

test("a set that never held a photo expires after an hour, and boot doesn't call it missing", async () => {
  const { brain, clock, store, owner, db } = setup();
  const { fileId } = openSet(store, owner).file;
  expect(await reconcileAttachments(brain, store, "second")).toEqual({ adopted: [], missing: [] });
  clock.now += ATTACHMENT_UNBOUND_TTL_MS + 1;
  expect(await sweepAttachments(brain, store)).toEqual([fileId]);
  expect(db.query("SELECT COUNT(*) AS n FROM photo_sets").get()).toEqual({ n: 0 });
});

test("a set taken out of its draft is removed whole after seven days", async () => {
  const context = setup();
  const { brain, clock, store, dir, setOf, db, charged } = context;
  const id = setOf(1, 2);
  save(context, 1, []);
  clock.now += ATTACHMENT_GRACE_MS;
  expect(await sweepAttachments(brain, store)).toEqual([]);
  expect(existsSync(join(dir(id), "photo-002.jpg"))).toBe(true);
  clock.now += 1;
  expect(await sweepAttachments(brain, store)).toEqual([id]);
  expect(existsSync(dir(id))).toBe(false);
  expect(charged()).toBeNull();
  expect(db.query("SELECT COUNT(*) AS n FROM photo_set_photos").get()).toEqual({ n: 0 });
});

test("a set whose directory is gone is recorded missing and stays charged", async () => {
  const { brain, store, dir, setOf, charged } = setup();
  const id = setOf(1);
  const before = charged();
  rmSync(dir(id), { recursive: true });
  expect(await reconcileAttachments(brain, store, "second")).toEqual({
    adopted: [],
    missing: [id],
  });
  expect(charged()).toBe(before);
});

test("a set's directory without a record is adopted with every photo, charged, for seven days", async () => {
  const { brain, clock, store, dir, charged } = setup();
  const id = "0d155e05-0000-4000-8000-000000000001";
  mkdirSync(dir(id), { recursive: true });
  writeFileSync(join(dir(id), "photo-001.jpg"), jpeg("bow"));
  writeFileSync(join(dir(id), "photo-004.jpg"), jpeg("stern"));
  expect(await reconcileAttachments(brain, store, "second")).toEqual({
    adopted: [id],
    missing: [],
  });
  expect(store.photoSet(id)!.file.photoSet).toEqual({
    state: "finished",
    count: 2,
    bytes: jpeg("bow").length + jpeg("stern").length,
    lastNumber: 4,
  });
  expect(store.photos(id)).toMatchObject([
    { number: 1, sha256: digestOf(jpeg("bow")), width: 1200, height: 1600 },
    { number: 4, sha256: digestOf(jpeg("stern")), width: 1200, height: 1600 },
  ]);
  expect(charged()).toBe(jpeg("bow").length + jpeg("stern").length);
  clock.now += ATTACHMENT_GRACE_MS + 1;
  expect(await sweepAttachments(brain, store)).toEqual([id]);
  expect(existsSync(dir(id))).toBe(false);
});

test("a directory that holds more than a set's photos is left in place", async () => {
  const { brain, store, dir } = setup();
  const id = "0d155e05-0000-4000-8000-000000000002";
  mkdirSync(dir(id), { recursive: true });
  writeFileSync(join(dir(id), "photo-001.jpg"), jpeg("bow"));
  writeFileSync(join(dir(id), "notes.txt"), "The mast is cracked");
  expect((await reconcileAttachments(brain, store, "second")).adopted).toEqual([]);
  expect(readdirSync(dir(id)).sort()).toEqual(["notes.txt", "photo-001.jpg"]);
});

test("a photo published without its record leaves the set, charged and readable on its own", async () => {
  const { brain, store, owner, dir, setOf, charged } = setup();
  const id = setOf(1);
  const before = charged();
  writeFileSync(join(dir(id), "photo-002.jpg"), jpeg("never recorded"));
  const { adopted } = await reconcileAttachments(brain, store, "second");
  expect(adopted).toHaveLength(1);
  expect(readdirSync(dir(id))).toEqual(["photo-001.jpg"]);
  expect(readFileSync(join(dir(adopted[0]!), "photo-002.jpg"))).toEqual(
    Buffer.from(jpeg("never recorded")),
  );
  expect(charged()).toBe(before + jpeg("never recorded").length);
  // The number is still free for the upload that is asked for again.
  expect(addPhoto(store, owner, id, 2, { brain }).photo.number).toBe(2);
});

test("boot removes the file a deletion left behind and keeps the rest", async () => {
  const { brain, store, owner, dir, setOf } = setup();
  const id = setOf(1, 2);
  store.deletePhoto(owner, id, 1);
  expect(readdirSync(dir(id)).sort()).toEqual(["photo-001.jpg", "photo-002.jpg"]);
  expect(await reconcileAttachments(brain, store, "second")).toEqual({ adopted: [], missing: [] });
  expect(readdirSync(dir(id))).toEqual(["photo-002.jpg"]);
});

test("a set that boot can't reconcile is left as it is, and the next one still is", async () => {
  const { brain, store, owner, dir, setOf } = setup();
  const broken = setOf(1, 2);
  const other = openSet(store, owner, "draft-crew").file.fileId;
  for (const number of [1, 2]) addPhoto(store, owner, other, number, { brain });
  for (const id of [broken, other]) store.deletePhoto(owner, id, 1);
  const photos = (id: string) => {
    if (id === broken) throw new Error("this set's photos can't be read");
    return store.photos(id);
  };
  await reconcileAttachments(brain, { ...store, photos }, "second");
  expect(readdirSync(dir(broken)).sort()).toEqual(["photo-001.jpg", "photo-002.jpg"]);
  expect(readdirSync(dir(other))).toEqual(["photo-002.jpg"]);
});

test("the periodic sweep removes a deleted photo's file, one set at a time, and touches no other (#6619)", async () => {
  const { brain, store, owner, dir, setOf } = setup();
  const broken = setOf(1, 2);
  const other = openSet(store, owner, "draft-crew").file.fileId;
  for (const number of [1, 2]) addPhoto(store, owner, other, number, { brain });
  for (const id of [broken, other]) store.deletePhoto(owner, id, 1);
  // Photo 3 is arriving: its file is there and its record is not yet.
  writeFileSync(join(dir(other), "photo-003.jpg"), jpeg("photo 3"));
  // A directory that is a link is not one the host cleans.
  renameSync(dir(broken), `${dir(broken)}-moved`);
  symlinkSync(`${dir(broken)}-moved`, dir(broken));
  const warned: unknown[] = [];
  const log = { emit: (record: unknown) => warned.push(record) } as unknown as Logger;
  expect(await sweepAttachments(brain, store, log)).toEqual([]);
  expect(readdirSync(dir(other)).sort(), "SWEEP_REMOVES_DELETED_PHOTO").toEqual([
    "photo-002.jpg",
    "photo-003.jpg",
  ]);
  expect(warned, "SWEEP_NAMES_FAILED_SET").toEqual([
    expect.objectContaining({
      severityText: "WARN",
      attributes: expect.objectContaining({ "attachment.id": broken }),
    }),
  ]);
  // Once the set's directory can be cleaned, the next sweep does, without a restart.
  rmSync(dir(broken));
  renameSync(`${dir(broken)}-moved`, dir(broken));
  expect(readdirSync(dir(broken)).sort()).toEqual(["photo-001.jpg", "photo-002.jpg"]);
  await sweepAttachments(brain, store, log);
  expect(readdirSync(dir(broken))).toEqual(["photo-002.jpg"]);
  expect(warned.length).toBe(1);
});

test("the check before a send names each missing or changed photo by number", async () => {
  const { brain, store, dir, setOf } = setup();
  const id = setOf(1, 2, 3, 4);
  rmSync(join(dir(id), "photo-002.jpg"));
  writeFileSync(join(dir(id), "photo-003.jpg"), jpeg("photo X"));
  const rows = [...store.attachments([id]).values()];
  expect(await verifyOriginals(join(brain, ATTACHMENT_DIR), store, rows)).toEqual([
    { ok: false, reason: "missing", photos: [2, 3] },
  ]);
});

test("a deleted photo is not part of the check before a send", async () => {
  const { brain, store, owner, dir, setOf } = setup();
  const id = setOf(1, 2);
  store.deletePhoto(owner, id, 1);
  rmSync(join(dir(id), "photo-001.jpg"));
  const rows = [...store.attachments([id]).values()];
  expect(await verifyOriginals(join(brain, ATTACHMENT_DIR), store, rows)).toEqual([{ ok: true }]);
});

test("bounded work keeps its order and never runs more than its limit at once", async () => {
  let running = 0;
  let most = 0;
  const results = await mapBounded([5, 1, 4, 2, 3, 6], 4, async (item) => {
    most = Math.max(most, ++running);
    for (let turn = 0; turn < item; turn++) await Promise.resolve();
    running--;
    return item * 10;
  });
  expect(results).toEqual([50, 10, 40, 20, 30, 60]);
  expect(most).toBe(4);
});

for (const [numbers, text] of [
  [[7], "photo 7"],
  [[7, 9], "photos 7 and 9"],
  [[7, 9, 12], "photos 7, 9 and 12"],
  [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "photos 1, 2, 3, 4, 5, 6, 7, 8, 9 and 10"],
  [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], "photos 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more"],
] as const)
  test(`${numbers.length} broken photos read "${text}"`, () => {
    expect(photoNumbers(numbers)).toBe(text);
  });

// Contact sheets (#6584).

const FIVE = [1, 2, 3, 4, 5];

test("boot keeps recorded contact sheets and removes a sheet file without a record", async () => {
  const { brain, store, owner, dir, setOf } = setup();
  const id = setOf(...FIVE);
  addSheet(store, owner, id, 1, [1, 2, 3], { brain });
  addSheet(store, owner, id, 2, [4, 5], { brain });
  // The host stopped after the photo and its sheet left the record, before their files went.
  store.deletePhoto(owner, id, 5);
  expect(readdirSync(dir(id))).toContain("sheet-002.jpg");
  expect(await reconcileAttachments(brain, store, "second")).toEqual({ adopted: [], missing: [] });
  expect(readdirSync(dir(id)).sort()).toEqual([
    "photo-001.jpg",
    "photo-002.jpg",
    "photo-003.jpg",
    "photo-004.jpg",
    "sheet-001.jpg",
  ]);
});

test("a set's directory without a record is adopted with its photos, and its contact sheets go", async () => {
  const { brain, store, dir } = setup();
  const id = "0d155e05-0000-4000-8000-000000000003";
  mkdirSync(dir(id), { recursive: true });
  for (const number of FIVE) writeFileSync(join(dir(id), `photo-00${number}.jpg`), jpeg("deck"));
  writeFileSync(join(dir(id), "sheet-001.jpg"), sheetJpeg(FIVE));
  expect((await reconcileAttachments(brain, store, "second")).adopted).toEqual([id]);
  const { count, bytes, sheets } = store.photoSet(id)!.file.photoSet!;
  expect({ count, bytes, sheets }).toEqual({
    count: 5,
    bytes: 5 * jpeg("deck").length,
    sheets: undefined,
  });
  expect(readdirSync(dir(id))).not.toContain("sheet-001.jpg");
});

test("contact sheets without a photo are no set, and stay where they are", async () => {
  const { brain, store, dir } = setup();
  const id = "0d155e05-0000-4000-8000-000000000004";
  mkdirSync(dir(id), { recursive: true });
  for (const number of [1, 2])
    writeFileSync(join(dir(id), `sheet-00${number}.jpg`), sheetJpeg([number]));
  expect((await reconcileAttachments(brain, store, "second")).adopted).toEqual([]);
  expect(readdirSync(dir(id)).sort()).toEqual(["sheet-001.jpg", "sheet-002.jpg"]);
});

test("the check before a send finds a broken contact sheet, and names the photos first", async () => {
  const { brain, store, owner, dir, setOf } = setup();
  const id = setOf(...FIVE);
  addSheet(store, owner, id, 1, FIVE, { brain });
  const check = () =>
    verifyOriginals(join(brain, ATTACHMENT_DIR), store, [...store.attachments([id]).values()]);
  expect(await check()).toEqual([{ ok: true }]);
  writeFileSync(join(dir(id), "sheet-001.jpg"), sheetJpeg([1, 2, 3, 4, 6]));
  expect(await check()).toEqual([{ ok: false, reason: "changed", photos: [] }]);
  rmSync(join(dir(id), "photo-004.jpg"));
  expect(await check()).toEqual([{ ok: false, reason: "missing", photos: [4] }]);
});

test("a set that is removed takes the record of its contact sheets with it", async () => {
  const context = setup();
  const { brain, clock, store, owner, setOf, db } = context;
  const id = setOf(...FIVE);
  addSheet(store, owner, id, 1, FIVE, { brain });
  save(context, 1, []);
  clock.now += ATTACHMENT_GRACE_MS + 1;
  expect(await sweepAttachments(brain, store)).toEqual([id]);
  expect(db.query("SELECT COUNT(*) AS n FROM photo_set_sheets").get()).toEqual({ n: 0 });
});
