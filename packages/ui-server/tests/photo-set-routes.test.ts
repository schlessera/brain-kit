import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import {
  draftSchema,
  photoSetPhotoResponseSchema,
  photoSetPhotosResponseSchema,
  photoSetResponseSchema,
  photoSetSheetResponseSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import { ATTACHMENT_DIR, ATTACHMENT_POOL_DEFAULT_BYTES } from "@schlessera/brain-ui-sdk/protocol";

import * as files from "../src/attachments/files";
import * as routes from "../src/attachments/routes";
import { createPrincipal } from "../src/db/principals";
import type { AwaitableDraftStore } from "../src/drafts/store";
import { httpContractApp } from "./helpers/http-contract-app";
import { CAPTURED_AT, digestOf, jpeg, sheetJpeg } from "./helpers/photo-set-fixture";
import { seedServingDb } from "./helpers/serving-seed.js";

// The photo-set routes through a real composition root (#6581). Each claim
// about a photo reads the file the agent would open. Odysseus fixtures only.

const SECRET = "photo-set-routes-fixture-secret-0123456789";
const DRAFT = "draft-ithaca";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function boot() {
  const t = await httpContractApp({
    env: {
      AUTH_MODE: "password",
      BRAIN_UI_PASSWORD_HASH: "unused-fixture-hash",
      COOKIE_SECRET: SECRET,
      BRAIN_UI_ALLOW_LOOPBACK_ORIGIN: "1",
    },
  });
  cleanups.push(() => t.close());
  const { id } = seedServingDb(t.app.db, (seeding) =>
    createPrincipal(seeding, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 3600 }),
  );
  const as = async (principalId: string) => {
    const signed = await generateSignedCookie("brain_ui_session", principalId, SECRET);
    const cookie = signed.split(";")[0]!;
    return (path: string, init: RequestInit = {}) =>
      t.fetch(`/api${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string>),
          cookie,
          origin: "http://localhost",
          host: "localhost",
        },
      });
  };
  const call = await as(id);
  /** A call from Mentor, whose account did not upload the sets. */
  const mentor = await as(
    seedServingDb(t.app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "delegated",
        label: "Mentor",
        createdBy: id,
        ttlSeconds: 3600,
      }),
    ).id,
  );
  const create = (sessionId: unknown = null, draft = DRAFT) =>
    call(`/drafts/${draft}/photo-set`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
  const put = (
    setId: string,
    number: number | string,
    body: BodyInit = jpeg(`photo ${number}`),
    { key = `photo-${number}`, query = "" } = {},
  ) =>
    call(`/attachments/${setId}/photos/${number}${query}`, {
      method: "PUT",
      headers: { "idempotency-key": key, "content-type": "image/jpeg" },
      body,
    });
  const putSheet = (
    setId: string,
    number: number,
    photos: readonly number[] | string,
    body: BodyInit = sheetJpeg(photos as number[]),
  ) => call(`/attachments/${setId}/sheets/${number}?photos=${photos}`, { method: "PUT", body });
  /** A set of `draft` that holds photos `numbers`. */
  const setIn = async (draft: string, ...numbers: number[]) => {
    const { file } = photoSetResponseSchema.parse(await (await create(null, draft)).json());
    for (const number of numbers) expect((await put(file.fileId, number)).status).toBe(201);
    return file.fileId;
  };
  const setOf = (...numbers: number[]) => setIn(DRAFT, ...numbers);
  const dir = (setId: string) => join(t.brainPath, ATTACHMENT_DIR, setId);
  return { t, call, mentor, create, put, putSheet, setIn, setOf, dir };
}

const refusal = async (response: Response): Promise<Record<string, unknown>> => {
  const { message: _message, ...body } = (await response.json()) as Record<string, unknown>;
  return { status: response.status, ...body };
};

test("a photo is stored read-only under its number, with the size its header states", async () => {
  const { create, put, dir } = await boot();
  const created = await create();
  expect(created.status).toBe(201);
  const { file, draft, space } = photoSetResponseSchema.parse(await created.json());
  expect({ kind: file.kind, path: file.path, draft, bound: space!.bound }).toEqual({
    kind: "photo-set",
    path: `.brain-ui/attachments/${file.fileId}`,
    draft: null,
    bound: "photoSet",
  });
  const body = jpeg("bow");
  const stored = await put(file.fileId, 1, body, { query: `?capturedAt=${CAPTURED_AT}` });
  expect(stored.status).toBe(201);
  expect(photoSetPhotoResponseSchema.parse(await stored.json())).toMatchObject({
    photo: {
      number: 1,
      name: "photo-001.jpg",
      bytes: body.length,
      sha256: digestOf(body),
      width: 1200,
      height: 1600,
      capturedAt: CAPTURED_AT,
    },
    file: { photoSet: { state: "open", count: 1, bytes: body.length, lastNumber: 1 } },
    draft: { draftId: DRAFT, revision: 1 },
    space: { bytes: 150_000_000 - body.length, bound: "photoSet" },
  });
  const path = join(dir(file.fileId), "photo-001.jpg");
  expect(readFileSync(path)).toEqual(Buffer.from(body));
  expect(statSync(path).mode & 0o777).toBe(0o444);
});

test("a repeated upload stores one photo and answers as the first did", async () => {
  const { t, put, setOf, dir } = await boot();
  const id = await setOf();
  const first = (await (await put(id, 1)).json()) as { photo: unknown };
  const again = await put(id, 1);
  expect(again.status).toBe(200);
  expect(((await again.json()) as { photo: unknown }).photo).toEqual(first.photo);
  expect(readdirSync(dir(id))).toEqual(["photo-001.jpg"]);
  expect(t.app.db.query("SELECT COUNT(*) AS n FROM attachment_reservations").get()).toEqual({
    n: 0,
  });
});

test("two uploads of one photo at the same time store it once", async () => {
  const { put, setOf, dir } = await boot();
  const id = await setOf();
  const statuses = (await Promise.all([put(id, 1), put(id, 1)])).map((r) => r.status);
  expect(statuses.sort()).toEqual([200, 201]);
  expect(readFileSync(join(dir(id), "photo-001.jpg"))).toEqual(Buffer.from(jpeg("photo 1")));
});

test("a repeated key with other bytes is refused and the stored photo stays", async () => {
  const { put, setOf, dir } = await boot();
  const id = await setOf(1);
  expect(await refusal(await put(id, 1, jpeg("photo X")))).toEqual({
    status: 409,
    error: "ATTACHMENT_KEY_REUSED",
  });
  expect(readFileSync(join(dir(id), "photo-001.jpg"))).toEqual(Buffer.from(jpeg("photo 1")));
});

test("a lost answer is resolved by listing the set", async () => {
  const { call, setOf } = await boot();
  const id = await setOf(1, 2, 3);
  await call(`/attachments/${id}/photos/2`, { method: "DELETE" });
  const listed = photoSetPhotosResponseSchema.parse(
    await (await call(`/attachments/${id}/photos`)).json(),
  );
  expect(listed.photos.map((photo) => [photo.number, photo.sha256])).toEqual([
    [1, digestOf(jpeg("photo 1"))],
    [3, digestOf(jpeg("photo 3"))],
  ]);
  expect(listed.deleted).toEqual([2]);
  expect(listed.draft).toEqual({ draftId: DRAFT, revision: 1 });
});

test("deleting a photo removes its file, and the last one the directory", async () => {
  const { call, setOf, dir } = await boot();
  const id = await setOf(1, 2);
  const remove = (number: number) =>
    call(`/attachments/${id}/photos/${number}`, { method: "DELETE" });
  expect((await remove(1)).status).toBe(200);
  expect(readdirSync(dir(id))).toEqual(["photo-002.jpg"]);
  expect((await remove(1)).status).toBe(200);
  expect((await remove(2)).status).toBe(200);
  expect(existsSync(dir(id))).toBe(false);
});

test("finish closes the set to photos and reopen takes them again", async () => {
  const { call, put, setOf } = await boot();
  const id = await setOf(1);
  const change = async (action: string) =>
    photoSetResponseSchema.parse(
      await (await call(`/attachments/${id}/${action}`, { method: "POST" })).json(),
    );
  expect(await change("finish")).toMatchObject({
    file: { photoSet: { state: "finished" } },
    draft: { revision: 1 },
    space: null,
  });
  expect(await refusal(await put(id, 2))).toEqual({
    status: 409,
    error: "PHOTO_SET_CLOSED",
    reason: "finished",
  });
  expect(await change("reopen")).toMatchObject({
    file: { photoSet: { state: "open" } },
    draft: { revision: 2 },
  });
  expect((await put(id, 2)).status).toBe(201);
});

test("a refused photo leaves no file, no partial and no reservation", async () => {
  const { t, put, setOf, dir } = await boot();
  const id = await setOf(1);
  expect(await refusal(await put(id, 1, jpeg("another"), { key: "another" }))).toEqual({
    status: 409,
    error: "PHOTO_NUMBER_TAKEN",
    lastNumber: 1,
  });
  expect(await refusal(await put(id, 2, "not a photo"))).toEqual({
    status: 400,
    error: "ATTACHMENT_INVALID",
  });
  expect(readdirSync(dir(id))).toEqual(["photo-001.jpg"]);
  expect(readdirSync(join(t.brainPath, ATTACHMENT_DIR))).toEqual([id]);
  expect(t.app.db.query("SELECT COUNT(*) AS n FROM attachment_reservations").get()).toEqual({
    n: 0,
  });
});

test("malformed requests are refused before anything is stored", async () => {
  const { create, put, setOf } = await boot();
  const id = await setOf();
  const invalid = { status: 400, error: "ATTACHMENT_INVALID" };
  for (const response of [
    await create(7),
    await create("voyage\n1"),
    await put(id, 0),
    await put(id, 10_000),
    await put(id, "01"),
    await put(id, 1, jpeg("bow"), { query: "?capturedAt=noon" }),
    await put(id, 1, jpeg("bow"), { key: "a key" }),
    await put(id, 1, new Uint8Array()),
  ])
    expect(await refusal(response)).toEqual(invalid);
});

test("a photo reads back as an image, and an altered one is not served", async () => {
  const { call, setOf, dir } = await boot();
  const id = await setOf(1, 2);
  const read = await call(`/attachments/${id}/photos/1`);
  expect(read.status).toBe(200);
  expect(Object.fromEntries(read.headers)).toMatchObject({
    "content-type": "image/jpeg",
    "content-disposition": "inline; filename*=UTF-8''photo-001.jpg",
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  });
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(jpeg("photo 1"));
  const path = join(dir(id), "photo-002.jpg");
  chmodSync(path, 0o644);
  writeFileSync(path, jpeg("photo X"));
  expect(await refusal(await call(`/attachments/${id}/photos/2`))).toEqual({
    status: 409,
    error: "ATTACHMENT_CHANGED",
  });
  expect(await refusal(await call(`/attachments/${id}/photos/3`))).toEqual({
    status: 404,
    error: "PHOTO_NOT_FOUND",
    number: 3,
  });
});

test("the set itself has no bytes to download", async () => {
  const { call, setOf } = await boot();
  const id = await setOf(1);
  expect(await refusal(await call(`/attachments/${id}`))).toEqual({
    status: 404,
    error: "ATTACHMENT_NOT_FOUND",
  });
});

test("a reloaded draft lists its unfinished set", async () => {
  const { call, setOf } = await boot();
  const id = await setOf(1, 2);
  const draft = draftSchema.parse(await (await call(`/drafts/${DRAFT}`)).json());
  expect(draft.files).toMatchObject([
    { fileId: id, photoSet: { state: "open", count: 2, lastNumber: 2 } },
  ]);
});

// Contact sheets (#6584).

const FIVE = [1, 2, 3, 4, 5];

test("a contact sheet is stored with its set and reads back as it was", async () => {
  const { call, putSheet, setOf, dir } = await boot();
  const id = await setOf(...FIVE);
  const body = sheetJpeg(FIVE);
  const stored = await putSheet(id, 1, FIVE);
  expect(stored.status).toBe(201);
  const sheet = {
    number: 1,
    name: "sheet-001.jpg",
    bytes: body.length,
    sha256: digestOf(body),
    width: 1568,
    height: 1568,
    photos: FIVE,
  };
  expect(photoSetSheetResponseSchema.parse(await stored.json())).toMatchObject({
    sheet,
    file: { photoSet: { state: "open", sheets: { count: 1, photosPerSheet: 5 } } },
  });
  const path = join(dir(id), "sheet-001.jpg");
  expect(readFileSync(path)).toEqual(Buffer.from(body));
  expect(statSync(path).mode & 0o777).toBe(0o444);
  const listed = await (await call(`/attachments/${id}/photos`)).json();
  expect(photoSetPhotosResponseSchema.parse(listed).sheets).toEqual([sheet]);
  const read = await call(`/attachments/${id}/sheets/1`);
  expect(read.headers.get("content-type")).toBe("image/jpeg");
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(body);
  expect(await refusal(await call(`/attachments/${id}/sheets/2`))).toEqual({
    status: 404,
    error: "PHOTO_SHEET_NOT_FOUND",
    number: 2,
  });
});

test("deleting a photo and finishing again leaves no contact sheet that shows it", async () => {
  const { call, putSheet, setOf, dir } = await boot();
  const id = await setOf(...FIVE, 6);
  await putSheet(id, 1, [1, 2, 3]);
  await putSheet(id, 2, [4, 5, 6]);
  const post = (action: string) => call(`/attachments/${id}/${action}`, { method: "POST" });
  await post("finish");
  await post("reopen");
  const sheetFiles = () => readdirSync(dir(id)).filter((name) => name.startsWith("sheet"));
  expect(sheetFiles().sort()).toEqual(["sheet-001.jpg", "sheet-002.jpg"]);
  await call(`/attachments/${id}/photos/2`, { method: "DELETE" });
  expect(sheetFiles()).toEqual(["sheet-002.jpg"]);
  // Finished before new sheets came: none is left that shows only some of the photos.
  expect(await (await post("finish")).json()).not.toHaveProperty("file.photoSet.sheets");
  expect(sheetFiles()).toEqual([]);

  await post("reopen");
  await putSheet(id, 1, [1, 3, 4]);
  await putSheet(id, 2, [5, 6]);
  expect(await (await post("finish")).json()).toMatchObject({
    file: { photoSet: { sheets: { count: 2, photosPerSheet: 3 } } },
  });
  expect(readFileSync(join(dir(id), "sheet-001.jpg"))).toEqual(Buffer.from(sheetJpeg([1, 3, 4])));
});

test("a new grid removes the files of the contact sheets it replaces", async () => {
  const { putSheet, setOf, dir } = await boot();
  const id = await setOf(...FIVE);
  await putSheet(id, 1, [1, 2]);
  await putSheet(id, 2, [3, 4]);
  await putSheet(id, 3, [5]);
  await putSheet(id, 1, [1, 2, 3]);
  await putSheet(id, 2, [4, 5]);
  expect(
    readdirSync(dir(id))
      .filter((name) => name.startsWith("sheet"))
      .sort(),
  ).toEqual(["sheet-001.jpg", "sheet-002.jpg"]);
});

test("reopening drops a contact sheet whose file was altered, so finishing again takes a new one", async () => {
  const { call, putSheet, setOf, dir } = await boot();
  const id = await setOf(...FIVE);
  await putSheet(id, 1, FIVE);
  await call(`/attachments/${id}/finish`, { method: "POST" });
  const path = join(dir(id), "sheet-001.jpg");
  chmodSync(path, 0o644);
  writeFileSync(path, sheetJpeg([1, 2, 3, 4, 6]));
  expect(await refusal(await call(`/attachments/${id}/sheets/1`))).toMatchObject({
    error: "ATTACHMENT_CHANGED",
  });
  const reopened = await call(`/attachments/${id}/reopen`, { method: "POST" });
  expect(await reopened.json()).not.toHaveProperty("file.photoSet.sheets");
  expect(existsSync(path)).toBe(false);
});

test("no contact sheet is read to reopen a set for another account, or one that doesn't reopen", async () => {
  const { t, call, mentor, putSheet, setOf } = await boot();
  const id = await setOf(...FIVE);
  await putSheet(id, 1, FIVE);
  await call(`/attachments/${id}/finish`, { method: "POST" });
  const read = spyOn(files, "verifyAttachmentFile");
  cleanups.push(() => read.mockRestore());
  const reopen = (caller: typeof call) => caller(`/attachments/${id}/reopen`, { method: "POST" });
  expect(await refusal(await reopen(mentor))).toEqual({
    status: 404,
    error: "ATTACHMENT_NOT_FOUND",
  });
  expect(read).toHaveBeenCalledTimes(0);
  // Its owner's reopening reads the one sheet, and repeating it on the open set reads none.
  expect((await reopen(call)).status).toBe(200);
  expect(read).toHaveBeenCalledTimes(1);
  expect((await reopen(call)).status).toBe(200);
  expect(read).toHaveBeenCalledTimes(1);
  // A sent set does not reopen for its owner either.
  await call(`/attachments/${id}/finish`, { method: "POST" });
  seedServingDb(t.app.db, (db) =>
    db
      .query(
        "INSERT INTO attachment_refs (file_id, owner, owner_id, created_at) VALUES (?, 'message', 'sent', 0)",
      )
      .run(id),
  );
  expect(await refusal(await reopen(call))).toEqual({
    status: 409,
    error: "PHOTO_SET_CLOSED",
    reason: "sent",
  });
  expect(read).toHaveBeenCalledTimes(1);
});

test("a contact sheet that is no sheet is refused, and leaves nothing behind", async () => {
  const { t, putSheet, setOf, dir } = await boot();
  const id = await setOf(...FIVE);
  const invalid = { status: 400, error: "ATTACHMENT_INVALID" };
  for (const response of [
    await putSheet(id, 1, FIVE, jpeg("wide", 1569, 100)),
    await putSheet(id, 1, FIVE, "not a picture"),
    await putSheet(id, 1, "", sheetJpeg(FIVE)),
    await putSheet(id, 1, "2,1", sheetJpeg(FIVE)),
    await putSheet(id, 1, "1,1", sheetJpeg(FIVE)),
    await putSheet(id, 1, "one", sheetJpeg(FIVE)),
    await putSheet(id, 0, FIVE),
  ])
    expect(await refusal(response)).toEqual(invalid);
  expect(await refusal(await putSheet(id, 1, FIVE, new Uint8Array(2_000_001)))).toEqual({
    status: 413,
    error: "ATTACHMENT_TOO_LARGE",
    limit: 2_000_000,
    bound: "file",
  });
  expect(await refusal(await putSheet(id, 1, [1, 9]))).toEqual({
    status: 409,
    error: "PHOTO_SHEET_STALE",
    number: 9,
  });
  expect(readdirSync(dir(id))).toHaveLength(5);
  expect(readdirSync(join(t.brainPath, ATTACHMENT_DIR))).toEqual([id]);
});

test("of two sets' contact sheets that arrive together, the one without room leaves no record and no file", async () => {
  // Both are found to have room before either is recorded.
  const both = Promise.withResolvers<void>();
  let admitted = 0;
  const mount = routes.createAttachmentRoutes;
  const router = spyOn(routes, "createAttachmentRoutes").mockImplementation((deps) =>
    mount({
      ...deps,
      store: {
        ...deps.store,
        async replaceSheet(...args) {
          await deps.store.replaceSheet(...args);
          if (++admitted === 2) both.resolve();
          await both.promise;
        },
      },
    }),
  );
  cleanups.push(() => router.mockRestore());
  const { t, call, putSheet, setIn, dir } = await boot();
  const sets = [await setIn(DRAFT, ...FIVE), await setIn("draft-ogygia", ...FIVE)];
  // Another upload holds what the pool has left, but for one sheet and a byte.
  const room = sheetJpeg(FIVE).length + 1;
  seedServingDb(t.app.db, (db) =>
    db
      .query(
        `INSERT INTO attachment_reservations (reservation_id, bytes, instance_id, draft_id, created_at)
         SELECT 'penelope', ? - SUM(bytes), 'test', 'draft-loom', 0 FROM attachment_files`,
      )
      .run(ATTACHMENT_POOL_DEFAULT_BYTES - room),
  );
  const answers = await Promise.all(sets.map((id) => putSheet(id, 1, FIVE)));
  expect(answers.map((answer) => answer.status).sort()).toEqual([201, 507]);
  const refused = answers.findIndex((answer) => answer.status === 507);
  expect(await refusal(answers[refused]!)).toMatchObject({ error: "ATTACHMENT_CAPACITY" });
  const listed = await (await call(`/attachments/${sets[refused]}/photos`)).json();
  expect(listed).toMatchObject({ sheets: [], file: { photoSet: { state: "open", count: 5 } } });
  expect(readdirSync(dir(sets[refused]!)).filter((name) => name.startsWith("sheet"))).toEqual([]);
  expect(readdirSync(dir(sets[1 - refused]!))).toContain("sheet-001.jpg");
});

test("reading a set whose pool total is lost repairs it once and answers as before (#6886)", async () => {
  const { t, call, setOf } = await boot();
  const setId = await setOf(1, 2);
  const read = async () => {
    const response = await call(`/attachments/${setId}/photos`);
    return { status: response.status, body: await response.json() };
  };
  const before = await read();
  expect(before.status).toBe(200);
  const total = () =>
    t.app.db.query("SELECT bytes, corrected_at, corrected_bytes FROM attachment_pool").get() as {
      bytes: number;
      corrected_at: number | null;
      corrected_bytes: number | null;
    } | null;
  const { bytes } = total()!;
  seedServingDb(t.app.db, (seeding) => seeding.run("DELETE FROM attachment_pool"));
  // Two reads that find it missing together: the second repair finds nothing left to correct.
  expect(await Promise.all([read(), read()]), "READ_ANSWERS_AS_BEFORE").toEqual([before, before]);
  const repaired = total();
  expect(repaired, "CORRECTION_RECORDED_ONCE").toEqual({
    bytes,
    corrected_at: expect.any(Number),
    corrected_bytes: bytes,
  });
  expect(await read()).toEqual(before);
  expect(total(), "READ_REPAIRS_ONCE").toEqual(repaired);
});

// The write worker's repair commits each change with it, so it lands exactly while the read waits.
test.each([
  ["the set left its draft", "DELETE FROM attachment_refs", 404],
  ["the set is being deleted", "UPDATE attachment_files SET state = 'deleting'", 404],
  ["the login was revoked", "UPDATE principals SET revoked_at = 1", 401],
])(
  "a read that waited for a lost total's repair is refused when meanwhile %s (#6886)",
  async (_name, change, status) => {
    const { t, call, setOf } = await boot();
    const setId = await setOf(1);
    const read = async () => {
      const response = await call(`/attachments/${setId}/photos`);
      return { status: response.status, body: await response.json() };
    };
    expect((await read()).status).toBe(200);
    seedServingDb(t.app.db, (seeding) => {
      seeding.run("DELETE FROM attachment_pool");
      seeding.run(
        `CREATE TRIGGER while_waiting AFTER INSERT ON attachment_pool BEGIN ${change}; END`,
      );
    });
    const waited = await read();
    expect(waited.status, "WAITED_READ_IS_ASKED_AGAIN").toBe(status);
    expect(waited, "REFUSED_AS_THE_NEXT_READ_IS").toEqual(await read());
    expect(t.app.db.query("SELECT COUNT(*) AS n FROM attachment_pool").get()).toEqual({ n: 1 });
  },
);

/** Boots with photos stored and the pool's total lost; `reports` is what the app logged about it. */
async function bootWithLostTotal(whileRepairing?: string) {
  const booted = await boot();
  const { t, setOf } = booted;
  const setId = await setOf(1, 2);
  const reports = () =>
    t.observability.logs.records().filter(({ body }) => /stored total/.test(body));
  expect(reports()).toEqual([]);
  const { bytes } = t.app.db.query("SELECT bytes FROM attachment_pool").get() as { bytes: number };
  seedServingDb(t.app.db, (seeding) => {
    seeding.run("DELETE FROM attachment_pool");
    if (whileRepairing)
      seeding.run(
        `CREATE TRIGGER while_waiting AFTER INSERT ON attachment_pool BEGIN ${whileRepairing}; END`,
      );
  });
  const report = (callSite: "read" | "write") => ({
    scope: "attachments",
    severity: "WARN",
    attributes: {
      "attachment_pool.missing": true,
      "attachment_pool.stored_bytes": 0,
      "attachment_pool.actual_bytes": bytes,
      "attachment_pool.call_site": callSite,
    },
  });
  return { ...booted, setId, reports, report };
}

/** Holds the repairs that reads ask for until `ready` settles; `asked` counts them. Each then runs as it would have. */
function holdRepairs(drafts: AwaitableDraftStore, ready: (asked: number) => Promise<void>) {
  const correct = drafts.correctPoolTotal;
  let asked = 0;
  const spy = spyOn(drafts, "correctPoolTotal").mockImplementation(async () => {
    await ready(++asked);
    return correct();
  });
  cleanups.push(() => spy.mockRestore());
  return () => asked;
}

test("reads that find the pool total lost together report its repair once, and later reads nothing (#6886)", async () => {
  const { t, call, setId, reports, report } = await bootWithLostTotal();
  const both = Promise.withResolvers<void>();
  const asked = holdRepairs(t.app.wsHost.drafts!, (n) => {
    if (n === 2) both.resolve();
    return both.promise;
  });
  const read = async () => (await call(`/attachments/${setId}/photos`)).status;
  expect(await Promise.all([read(), read()])).toEqual([200, 200]);
  expect(asked(), "BOTH_READS_FOUND_IT_MISSING").toBe(2);
  expect(reports(), "READ_REPORTS_ITS_REPAIR").toEqual([expect.objectContaining(report("read"))]);
  expect(await read()).toBe(200);
  expect(reports(), "ROUTINE_READ_IS_SILENT").toHaveLength(1);
});

test("a read refused after its repair still reports it (#6886)", async () => {
  const { call, setId, reports, report } = await bootWithLostTotal(
    "UPDATE principals SET revoked_at = 1",
  );
  expect((await call(`/attachments/${setId}/photos`)).status).toBe(401);
  expect(reports(), "REFUSED_READ_REPORTS_ITS_REPAIR").toEqual([
    expect.objectContaining(report("read")),
  ]);
});

test("an upload that finds the pool total lost reports its repair once (#6886)", async () => {
  const { put, setId, reports, report } = await bootWithLostTotal();
  expect((await put(setId, 3)).status).toBe(201);
  expect(reports(), "UPLOAD_REPORTS_ITS_REPAIR").toEqual([
    expect.objectContaining(report("write")),
  ]);
  expect((await put(setId, 4)).status).toBe(201);
  expect(reports(), "ROUTINE_UPLOAD_IS_SILENT").toHaveLength(1);
});

test("a read whose repair an upload made first leaves the report to the upload (#6886)", async () => {
  const { t, call, put, setId, reports, report } = await bootWithLostTotal();
  const found = Promise.withResolvers<void>();
  const uploaded = Promise.withResolvers<void>();
  holdRepairs(t.app.wsHost.drafts!, () => {
    found.resolve();
    return uploaded.promise;
  });
  const read = call(`/attachments/${setId}/photos`);
  await found.promise;
  expect((await put(setId, 3)).status).toBe(201);
  uploaded.resolve();
  expect((await read).status).toBe(200);
  expect(reports(), "ONE_REPAIR_ONE_REPORT").toEqual([expect.objectContaining(report("write"))]);
});
