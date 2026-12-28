import { afterEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { generateSignedCookie } from "hono/cookie";
import {
  draftSchema,
  photoSetPhotoResponseSchema,
  photoSetPhotosResponseSchema,
  photoSetResponseSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import { ATTACHMENT_DIR } from "@schlessera/brain-ui-sdk/protocol";

import { createPrincipal } from "../src/db/principals";
import { httpContractApp } from "./helpers/http-contract-app";
import { CAPTURED_AT, digestOf, jpeg } from "./helpers/photo-set-fixture";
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
  const cookie = (await generateSignedCookie("brain_ui_session", id, SECRET)).split(";")[0]!;
  const call = (path: string, init: RequestInit = {}) =>
    t.fetch(`/api${path}`, {
      ...init,
      headers: {
        ...(init.headers as Record<string, string>),
        cookie,
        origin: "http://localhost",
        host: "localhost",
      },
    });
  const create = (sessionId: unknown = null) =>
    call(`/drafts/${DRAFT}/photo-set`, {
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
  /** A set that holds photos `numbers`. */
  const setOf = async (...numbers: number[]) => {
    const { file } = photoSetResponseSchema.parse(await (await create()).json());
    for (const number of numbers) expect((await put(file.fileId, number)).status).toBe(201);
    return file.fileId;
  };
  const dir = (setId: string) => join(t.brainPath, ATTACHMENT_DIR, setId);
  return { t, call, create, put, setOf, dir };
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
