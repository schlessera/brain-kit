import type { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";

import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { createDraftStore, type DraftStoreOptions } from "../src/drafts/store";
import { addPhoto, addSheet, digestOf, openSet, refused } from "./helpers/photo-set-fixture";
import { seedServingDb } from "./helpers/serving-seed.js";

// What a photo set accepts and refuses (#6581), at the store: limits with
// their real sizes, the closed set, keys and numbers, and the draft's
// revision. No file is written. Odysseus fixtures only.

const DRAFT = "draft-ithaca";
const MB = 1_000_000;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0).reverse()) c();
});

function setup(options: DraftStoreOptions = {}) {
  const db = createUiDb(":memory:");
  cleanups.push(() => db.close());
  const store = createDraftStore(db, { now: () => 10_000_000, ...options });
  const owner = seedServingDb(db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Odysseus phone",
      ttlSeconds: 365 * 24 * 3600,
    }),
  ).id;
  const save = (ifMatch: number, fields: Record<string, unknown>) =>
    store.save(owner, DRAFT, {
      ifMatch,
      idempotencyKey: `save-${ifMatch}-${JSON.stringify(fields).length}`,
      sessionId: null,
      text: "",
      attachmentIds: [],
      ...fields,
    });
  /** Another attachment of the draft: a record alone, of `bytes`. */
  const upload = (name: string, bytes = 1) => {
    const fileId = crypto.randomUUID();
    const { reservationId } = store.reserveAttachment(owner, DRAFT, { bytes, instanceId: "test" });
    store.commitAttachment(owner, DRAFT, {
      reservationId,
      idempotencyKey: name,
      fingerprint: name,
      file: {
        fileId,
        sha256: "0".repeat(64),
        bytes,
        storedName: name,
        incomingName: null,
        mediaType: "text/plain",
        kind: "text",
        reader: "text",
        trackRejected: false,
        track: null,
      },
    });
    return fileId;
  };
  return { db, store, owner, save, upload };
}

const snapshot = (fileIds: string[], state = "held") => ({
  snapshotId: "snap-1",
  requestId: "request-1",
  text: "The hull",
  fileIds,
  state,
});
const charged = (db: Database) =>
  (db.query("SELECT SUM(bytes) AS n FROM attachment_files").get() as { n: number }).n;

test("the first photo creates its draft and binds the set to it", () => {
  const { store, owner } = setup();
  const set = openSet(store, owner, DRAFT, "voyage-1");
  expect(set.draft).toBeNull();
  const { draft } = addPhoto(store, owner, set.file.fileId, 1);
  expect(draft).toEqual({ draftId: DRAFT, revision: 1 });
  expect(store.get(owner, DRAFT)).toMatchObject({
    sessionId: "voyage-1",
    text: "",
    files: [{ fileId: set.file.fileId, photoSet: { state: "open", count: 1, lastNumber: 1 } }],
  });
});

test("the first photo joins a stored draft at its next revision and keeps its content", () => {
  const { store, owner, save, upload } = setup();
  const crew = upload("crew.txt");
  save(0, { text: "Check the hull", fileIds: [crew] });
  const { fileId } = openSet(store, owner).file;
  expect(addPhoto(store, owner, fileId, 1).draft).toEqual({ draftId: DRAFT, revision: 2 });
  const draft = store.get(owner, DRAFT);
  expect(draft.text).toBe("Check the hull");
  expect(draft.files!.map((file) => file.fileId)).toEqual([crew, fileId]);
});

test("adding, deleting and finishing leave the draft's revision; reopening moves it once", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  expect(addPhoto(store, owner, fileId, 2).draft!.revision).toBe(1);
  expect(store.deletePhoto(owner, fileId, 1).draft!.revision).toBe(1);
  expect(store.finishPhotoSet(owner, fileId).draft!.revision).toBe(1);
  expect(store.reopenPhotoSet(owner, fileId).draft!.revision).toBe(2);
  expect(store.reopenPhotoSet(owner, fileId).draft!.revision).toBe(2);
});

test("asking for the draft's set again returns the same one, before and after its first photo", () => {
  const { store, owner } = setup();
  const first = store.createPhotoSet(owner, DRAFT, { sessionId: null });
  const again = store.createPhotoSet(owner, DRAFT, { sessionId: "voyage-1" });
  addPhoto(store, owner, first.set.file.fileId, 1);
  const later = store.createPhotoSet(owner, DRAFT, { sessionId: null });
  expect([first.created, again.created, later.created]).toEqual([true, false, false]);
  expect(again.set.file.fileId).toBe(first.set.file.fileId);
  expect(later.set.file).toMatchObject({ fileId: first.set.file.fileId, photoSet: { count: 1 } });
  // The draft its first photo created belongs to the session of the last request.
  expect(store.get(owner, DRAFT).sessionId).toBe("voyage-1");
});

test("a photo's number is never used again after it is deleted", () => {
  const { db, store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  for (const number of [6, 7, 8]) addPhoto(store, owner, fileId, number, { bytes: 100 });
  const { file } = store.deletePhoto(owner, fileId, 7);
  expect(file.photoSet).toEqual({ state: "open", count: 2, bytes: 200, lastNumber: 8 });
  expect(charged(db)).toBe(200);
  expect(refused(() => addPhoto(store, owner, fileId, 7, { key: "another" }))).toEqual({
    status: 409,
    error: "PHOTO_NUMBER_TAKEN",
    lastNumber: 8,
  });
});

test("deleting a photo again succeeds, and a number never used is not found", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  addPhoto(store, owner, fileId, 2);
  const once = store.deletePhoto(owner, fileId, 1);
  expect(store.deletePhoto(owner, fileId, 1)).toEqual(once);
  expect(refused(() => store.deletePhoto(owner, fileId, 3))).toEqual({
    status: 404,
    error: "PHOTO_NOT_FOUND",
    number: 3,
  });
});

test("the same key answers with the photo it stored, even once the set is finished", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  const stored = addPhoto(store, owner, fileId, 1);
  store.finishPhotoSet(owner, fileId);
  const again = addPhoto(store, owner, fileId, 1);
  expect(again.photo).toEqual(stored.photo);
  expect(again.file.photoSet!.count).toBe(1);
});

test("a key used for another number is refused, and one whose photo was deleted says so", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  expect(refused(() => addPhoto(store, owner, fileId, 2, { key: "photo-1" }))).toEqual({
    status: 409,
    error: "ATTACHMENT_KEY_REUSED",
  });
  store.deletePhoto(owner, fileId, 1);
  expect(refused(() => addPhoto(store, owner, fileId, 1))).toEqual({
    status: 410,
    error: "PHOTO_DELETED",
    number: 1,
  });
});

test("two uploads that race for one number store one photo", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  const reserve = (idempotencyKey: string) =>
    store.reservePhoto(owner, fileId, {
      number: 1,
      idempotencyKey,
      bytes: 100,
      instanceId: "test",
    }) as { reservationId: string };
  const commit = (idempotencyKey: string, { reservationId }: { reservationId: string }) =>
    store.commitPhoto(owner, fileId, {
      reservationId,
      number: 1,
      idempotencyKey,
      bytes: 100,
      sha256: "1".repeat(64),
      width: 1200,
      height: 1600,
      capturedAt: null,
    });
  const [first, same, other] = [reserve("a"), reserve("a"), reserve("b")];
  expect(commit("a", first).replay).toBe(false);
  expect(commit("a", same).replay).toBe(true);
  expect(refused(() => commit("b", other))).toMatchObject({ error: "PHOTO_NUMBER_TAKEN" });
  expect(store.photos(fileId)).toHaveLength(1);
});

test("a set takes exactly 150,000,000 bytes, and the photo past them leaves the others stored", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  for (let number = 1; number <= 5; number++)
    addPhoto(store, owner, fileId, number, { bytes: 25 * MB });
  expect(addPhoto(store, owner, fileId, 6, { bytes: 25 * MB - 10 }).space).toEqual({
    bytes: 10,
    bound: "photoSet",
  });
  expect(refused(() => addPhoto(store, owner, fileId, 7, { bytes: 11 }))).toEqual({
    status: 413,
    error: "PHOTO_SET_FULL",
    limit: 150_000_000,
    bound: "photoSet",
  });
  const full = addPhoto(store, owner, fileId, 7, { bytes: 10 });
  expect(full.file.photoSet).toEqual({
    state: "open",
    count: 7,
    bytes: 150_000_000,
    lastNumber: 7,
  });
});

test("other attachments keep their 50,000,000 bytes beside a large set, and no more", () => {
  const { store, owner, save, upload } = setup();
  const { fileId } = openSet(store, owner).file;
  for (const number of [1, 2, 3]) addPhoto(store, owner, fileId, number, { bytes: 25 * MB });
  const charts = [upload("north.txt", 25 * MB), upload("south.txt", 25 * MB)];
  expect(save(1, { fileIds: [fileId, ...charts] }).revision).toBe(2);
  expect(refused(() => upload("one-byte-more.txt", 1))).toEqual({
    status: 413,
    error: "ATTACHMENT_TOO_LARGE",
    limit: 50_000_000,
    bound: "draftFiles",
  });
});

test("a set takes one of the ten places from its first photo", () => {
  const { store, owner, save, upload } = setup();
  const nine = Array.from({ length: 9 }, (_, i) => upload(`note-${i}.txt`));
  save(0, { fileIds: nine });
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  addPhoto(store, owner, fileId, 2);
  expect(refused(() => upload("eleventh.txt"))).toEqual({
    status: 413,
    error: "ATTACHMENT_TOO_LARGE",
    limit: 10,
    bound: "draftCount",
  });
});

test("a draft with ten attachments has no place for a set, asked for or already open", () => {
  const { store, owner, save, upload } = setup();
  const { fileId } = openSet(store, owner).file;
  const ten = Array.from({ length: 10 }, (_, i) => upload(`note-${i}.txt`));
  save(0, { fileIds: ten });
  const full = { status: 413, error: "ATTACHMENT_TOO_LARGE", limit: 10, bound: "draftCount" };
  expect(refused(() => addPhoto(store, owner, fileId, 1))).toEqual(full);
  expect(refused(() => openSet(store, owner))).toEqual(full);
  expect(store.photos(fileId)).toEqual([]);
});

test("a message takes one photo set", () => {
  const { store, owner, save } = setup();
  const first = openSet(store, owner).file.fileId;
  addPhoto(store, owner, first, 1);
  save(1, { text: "Without the set", fileIds: [] });
  const second = openSet(store, owner).file.fileId;
  addPhoto(store, owner, second, 1);
  expect(refused(() => save(3, { fileIds: [first, second] }))).toEqual({
    status: 400,
    error: "ATTACHMENT_INVALID",
  });
});

test("every byte of a set counts against the host's draft storage and its pool", () => {
  const drafts = setup({ limits: { maxTotalBytes: 1_000 } });
  const kept = openSet(drafts.store, drafts.owner).file.fileId;
  expect(addPhoto(drafts.store, drafts.owner, kept, 1, { bytes: 900 }).space).toEqual({
    bytes: 100,
    bound: "total",
  });
  expect(refused(() => addPhoto(drafts.store, drafts.owner, kept, 2, { bytes: 101 }))).toEqual({
    status: 507,
    error: "DRAFT_CAPACITY",
    limit: 1_000,
    bound: "total",
  });
  const pool = setup({ attachmentPoolBytes: 1_000 });
  const pooled = openSet(pool.store, pool.owner).file.fileId;
  expect(addPhoto(pool.store, pool.owner, pooled, 1, { bytes: 900 }).space).toEqual({
    bytes: 100,
    bound: "pool",
  });
  expect(refused(() => addPhoto(pool.store, pool.owner, pooled, 2, { bytes: 101 }))).toEqual({
    status: 507,
    error: "ATTACHMENT_CAPACITY",
    limit: 1_000,
    bound: "pool",
  });
});

test("a set without photos is not finished", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  store.deletePhoto(owner, fileId, 1);
  expect(refused(() => store.finishPhotoSet(owner, fileId))).toEqual({
    status: 409,
    error: "PHOTO_SET_EMPTY",
  });
});

test("a snapshot takes a finished set and refuses an open one", () => {
  const { store, owner, save } = setup();
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  const held = { snapshots: [snapshot([fileId])] };
  expect(refused(() => save(1, held))).toEqual({ status: 409, error: "PHOTO_SET_OPEN" });
  store.finishPhotoSet(owner, fileId);
  expect(save(1, held).revision).toBe(2);
});

for (const [reason, close] of [
  ["finished", () => {}],
  ["held", ({ save, fileId }) => save(1, { snapshots: [snapshot([fileId])] })],
  [
    "sent",
    ({ store, owner, save, fileId }) => {
      const { sha256 } = store.photoSet(fileId)!.file;
      save(1, { snapshots: [snapshot([fileId], "dispatched")] });
      store.accept({
        draftRef: { draftId: DRAFT, revision: 2 },
        sessionId: "voyage-1",
        resumed: false,
        requestId: "request-1",
        principalId: owner,
        fileIds: [fileId],
        photoSets: { [fileId]: sha256 },
      });
    },
  ],
  ["removed", ({ save }) => save(1, { text: "Without the set", fileIds: [] })],
] as const satisfies ReadonlyArray<
  readonly [string, (context: ReturnType<typeof setup> & { fileId: string }) => unknown]
>) {
  test(`a ${reason} set takes no photo and gives none up`, () => {
    const context = setup();
    const { store, owner } = context;
    const { fileId } = openSet(store, owner).file;
    addPhoto(store, owner, fileId, 1);
    store.finishPhotoSet(owner, fileId);
    close({ ...context, fileId });
    const closed = { status: 409, error: "PHOTO_SET_CLOSED", reason };
    expect(refused(() => addPhoto(store, owner, fileId, 2))).toEqual(closed);
    expect(refused(() => store.deletePhoto(owner, fileId, 1))).toEqual(closed);
    expect(store.photos(fileId).map((photo) => [photo.number, photo.deleted])).toEqual([[1, 0]]);
    if (reason !== "finished")
      expect(refused(() => store.reopenPhotoSet(owner, fileId))).toEqual(closed);
  });
}

test("a held set opens again once its message is taken back", () => {
  const { store, owner, save } = setup();
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  store.finishPhotoSet(owner, fileId);
  save(1, { snapshots: [snapshot([fileId])] });
  save(2, { snapshots: [snapshot([fileId], "returned")] });
  save(3, { fileIds: [fileId], snapshots: [] });
  expect(store.reopenPhotoSet(owner, fileId)).toMatchObject({
    file: { photoSet: { state: "open" } },
    draft: { revision: 5 },
  });
});

const taken: Array<[string, (h: ReturnType<typeof setup>, fileId: string) => void]> = [
  ["taken back", () => {}],
  [
    "taken back, changed and held again for the same request",
    ({ store, owner, save }, fileId) => {
      store.reopenPhotoSet(owner, fileId);
      addPhoto(store, owner, fileId, 2);
      store.finishPhotoSet(owner, fileId);
      save(5, { snapshots: [snapshot([fileId])] });
    },
  ],
  [
    "taken back and held for another request",
    ({ save }, fileId) =>
      save(4, { snapshots: [{ ...snapshot([fileId]), snapshotId: "snap-2", requestId: "other" }] }),
  ],
];
for (const [what, then] of taken)
  test(`a message is not accepted once its set was ${what}`, () => {
    const h = setup();
    const { store, owner, save, db } = h;
    const { fileId } = openSet(store, owner).file;
    addPhoto(store, owner, fileId, 1);
    const { sha256 } = store.finishPhotoSet(owner, fileId).file;
    save(1, { snapshots: [snapshot([fileId])] });
    save(2, { fileIds: [fileId], snapshots: [snapshot([fileId], "returned")] });
    save(3, { fileIds: [fileId], snapshots: [] });
    then(h, fileId);
    const before = store.get(owner, DRAFT);
    expect(
      store.accept({
        draftRef: { draftId: DRAFT, revision: 2 },
        sessionId: "voyage-1",
        resumed: false,
        requestId: "request-1",
        principalId: owner,
        fileIds: [fileId],
        photoSets: { [fileId]: sha256 },
      }),
    ).toBe("changed");
    expect(store.get(owner, DRAFT)).toEqual(before);
    expect(store.attachmentRef(fileId, "message", "voyage-1")).toBe(false);
    expect(db.query("SELECT * FROM session_draft_sends").all()).toEqual([]);
  });

test("a save from before a reopening conflicts", () => {
  const { store, owner, save } = setup();
  const { fileId } = openSet(store, owner).file;
  addPhoto(store, owner, fileId, 1);
  store.finishPhotoSet(owner, fileId);
  store.reopenPhotoSet(owner, fileId);
  expect(refused(() => save(1, { fileIds: [fileId] }))).toMatchObject({
    status: 409,
    error: "DRAFT_CONFLICT",
    current: { revision: 2 },
  });
});

test("an open set of a deleted draft is out of reach", () => {
  const { store, owner, save } = setup();
  const { fileId } = openSet(store, owner).file;
  save(0, { text: "Sail" });
  store.remove(owner, DRAFT, 1);
  expect(refused(() => addPhoto(store, owner, fileId, 1))).toMatchObject({
    status: 410,
    error: "DRAFT_DELETED",
  });
  expect(refused(() => openSet(store, owner))).toMatchObject({ status: 410 });
});

test("a photo whose chat is deleted during its upload is refused, and creates no draft for that chat", () => {
  const { db, store, owner } = setup();
  const { fileId } = openSet(store, owner, DRAFT, "voyage-1").file;
  const photo = { number: 1, idempotencyKey: "photo-1", bytes: 100 };
  const { reservationId } = store.reservePhoto(owner, fileId, {
    ...photo,
    instanceId: "test",
  }) as { reservationId: string };
  seedServingDb(db, (seeding) => {
    seeding.run(
      "INSERT INTO chat_lifecycles (id, kind, principal_id, generation, operation_id, retired_at) VALUES ('gone', 'session', ?, 2, 'delete-1', 1)",
      [owner],
    );
    seeding.run(
      "INSERT INTO chat_retired_identities (kind, id, lifecycle_id) VALUES ('session', 'voyage-1', 'gone')",
    );
  });
  expect(
    refused(() =>
      store.commitPhoto(owner, fileId, {
        ...photo,
        reservationId,
        sha256: "1".repeat(64),
        width: 1200,
        height: 1600,
        capturedAt: null,
      }),
    ),
  ).toEqual({ status: 410, error: "DRAFT_CHAT_RETIRED" });
  expect(store.list(owner).drafts).toEqual([]);
  expect(store.photos(fileId)).toEqual([]);
});

/** A set of photos `numbers` with contact sheets of `sheets`, still open. */
function setWithSheets(numbers: number[], ...sheets: number[][]) {
  const t = setup();
  const { fileId } = openSet(t.store, t.owner).file;
  for (const number of numbers) addPhoto(t.store, t.owner, fileId, number);
  sheets.forEach((photos, index) => addSheet(t.store, t.owner, fileId, index + 1, photos));
  const shown = () => t.store.sheets(fileId).map((sheet) => [sheet.number, ...sheet.photos]);
  const summary = () => t.store.photoSet(fileId)!.file.photoSet!;
  return { ...t, fileId, shown, summary };
}

test("a finished set keeps contact sheets that show every photo, and is charged for them", () => {
  const { db, store, owner, fileId, summary } = setWithSheets([1, 2, 3, 5, 6], [1, 2, 3], [5, 6]);
  const photos = store.photos(fileId).reduce((sum, photo) => sum + photo.bytes, 0);
  const sheets = store.sheets(fileId).reduce((sum, sheet) => sum + sheet.bytes, 0);
  store.finishPhotoSet(owner, fileId);
  expect(summary()).toMatchObject({
    count: 5,
    bytes: photos + sheets,
    sheets: { count: 2, photosPerSheet: 3 },
  });
  expect(sheets).toBeGreaterThan(0);
  expect(charged(db)).toBe(photos + sheets);
});

for (const [what, sheets] of [
  ["miss a photo", [[1, 2, 3], [4]]],
  [
    "are not in number order",
    [
      [4, 5],
      [1, 2, 3],
    ],
  ],
  ["hold more on the last than on the first", [[1], [2, 3, 4, 5]]],
  ["hold different numbers of photos", [[1, 2], [3], [4, 5]]],
] as const)
  test(`finishing drops contact sheets that ${what}`, () => {
    const { store, owner, fileId, shown, summary } = setWithSheets(
      [1, 2, 3, 4, 5],
      ...sheets.map((photos) => [...photos]),
    );
    expect(shown()).toHaveLength(sheets.length);
    store.finishPhotoSet(owner, fileId);
    expect(shown()).toEqual([]);
    expect(summary().sheets).toBeUndefined();
    expect(summary().bytes).toBe(store.photos(fileId).reduce((sum, photo) => sum + photo.bytes, 0));
  });

test("a set of four photos keeps no contact sheet", () => {
  const { store, owner, fileId, shown } = setWithSheets([1, 2, 3, 4], [1, 2, 3, 4]);
  store.finishPhotoSet(owner, fileId);
  expect(shown()).toEqual([]);
});

test("deleting a photo takes exactly the contact sheet that shows it out of the record", () => {
  const { store, owner, fileId, shown } = setWithSheets([1, 2, 3, 4, 5], [1, 2, 3], [4, 5]);
  store.deletePhoto(owner, fileId, 5);
  expect(shown()).toEqual([[1, 1, 2, 3]]);
});

test("a contact sheet replaces the one of its number and every one that shows one of its photos", () => {
  const { store, owner, fileId, shown } = setWithSheets(
    [1, 2, 3, 4, 5, 6, 7, 8],
    [1, 2],
    [3, 4],
    [5, 6],
    [7, 8],
  );
  addSheet(store, owner, fileId, 1, [1, 2, 3]);
  expect(shown()).toEqual([
    [1, 1, 2, 3],
    [3, 5, 6],
    [4, 7, 8],
  ]);
});

test("what a contact sheet replaces leaves the record before its own file is written", () => {
  const { store, owner, fileId, shown } = setWithSheets([1, 2, 3, 4, 5], [1, 2, 3], [4, 5]);
  store.replaceSheet(owner, fileId, { number: 1, photos: [1, 2, 3], bytes: 9 });
  expect(shown()).toEqual([[2, 4, 5]]);
});

test("a contact sheet with a photo the set doesn't have is refused", () => {
  const { store, owner, fileId, shown } = setWithSheets([1, 2, 3, 4, 5]);
  store.deletePhoto(owner, fileId, 4);
  for (const number of [4, 6])
    expect(refused(() => addSheet(store, owner, fileId, 1, [1, number]))).toEqual({
      status: 409,
      error: "PHOTO_SHEET_STALE",
      number,
    });
  expect(shown()).toEqual([]);
});

test("a finished set takes no contact sheet", () => {
  const { store, owner, fileId } = setWithSheets([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]);
  store.finishPhotoSet(owner, fileId);
  expect(refused(() => addSheet(store, owner, fileId, 1, [1, 2, 3, 4, 5]))).toMatchObject({
    error: "PHOTO_SET_CLOSED",
    reason: "finished",
  });
});

test("a set full of photos still takes its contact sheets, and the room for photos doesn't count them", () => {
  const { store, owner } = setup();
  const { fileId } = openSet(store, owner).file;
  for (let number = 1; number <= 6; number++)
    addPhoto(store, owner, fileId, number, { bytes: 25 * MB - 1 });
  const { file, space } = addSheet(store, owner, fileId, 1, [1, 2, 3, 4, 5, 6], { bytes: 2 * MB });
  expect(space).toEqual({ bytes: 6, bound: "photoSet" });
  expect(file.photoSet!.bytes).toBe(152 * MB - 6);
});

test("contact sheets count against the host's draft storage and its pool", () => {
  for (const [options, error] of [
    [{ limits: { maxTotalBytes: 6 * MB } }, "DRAFT_CAPACITY"],
    [{ attachmentPoolBytes: 6 * MB }, "ATTACHMENT_CAPACITY"],
  ] as const) {
    const { store, owner } = setup(options);
    const { fileId } = openSet(store, owner).file;
    for (let number = 1; number <= 5; number++)
      addPhoto(store, owner, fileId, number, { bytes: MB });
    expect(
      refused(() => addSheet(store, owner, fileId, 1, [1, 2, 3, 4, 5], { bytes: MB + 1 })),
    ).toMatchObject({ status: 507, error });
    addSheet(store, owner, fileId, 1, [1, 2, 3, 4, 5], { bytes: MB });
  }
});

for (const [what, options, error] of [
  ["draft storage", { limits: { maxTotalBytes: 11 * MB } }, "DRAFT_CAPACITY"],
  ["pool", { attachmentPoolBytes: 11 * MB }, "ATTACHMENT_CAPACITY"],
] as const)
  test(`contact sheets of two sets that arrive together never pass the host's ${what}`, () => {
    const { db, store, owner } = setup(options);
    const [first, second] = [DRAFT, "draft-ogygia"].map((draft) => {
      const { fileId } = openSet(store, owner, draft).file;
      for (let number = 1; number <= 5; number++)
        addPhoto(store, owner, fileId, number, { bytes: MB });
      return fileId;
    }) as [string, string];
    // Ten photos leave room for one sheet, and each set asks before the other's is recorded.
    const sheet = { number: 1, photos: [1, 2, 3, 4, 5], bytes: MB };
    for (const setId of [first, second]) store.replaceSheet(owner, setId, sheet);
    const commit = (setId: string) =>
      store.commitSheet(owner, setId, {
        ...sheet,
        sha256: digestOf(setId),
        width: 1568,
        height: 1568,
      });
    commit(first);
    expect(refused(() => commit(second))).toMatchObject({ status: 507, error });
    expect(store.sheets(second)).toEqual([]);
    expect(charged(db)).toBe(11 * MB);
  });

test("reopening keeps the contact sheets, without those whose file is broken", () => {
  const { store, owner, fileId, shown } = setWithSheets([1, 2, 3, 4, 5], [1, 2, 3], [4, 5]);
  store.finishPhotoSet(owner, fileId);
  store.reopenPhotoSet(owner, fileId);
  expect(shown()).toHaveLength(2);
  store.finishPhotoSet(owner, fileId);
  store.reopenPhotoSet(owner, fileId, [1]);
  expect(shown()).toEqual([[2, 4, 5]]);
});

test("a changed contact sheet changes the set's digest", () => {
  const { store, owner, fileId } = setWithSheets([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]);
  const digest = () => store.photoSet(fileId)!.file.sha256;
  const before = digest();
  addSheet(store, owner, fileId, 1, [1, 2, 3, 4]);
  expect(digest()).not.toBe(before);
});
