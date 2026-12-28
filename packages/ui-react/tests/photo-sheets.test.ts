/**
 * Which photo goes on which contact sheet, and what finishing a set asks of the
 * host (#6584). The pictures themselves: photo-sheets-runtime.test.ts.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { PhotoSetPhotosResponse, PhotoSetSheet } from "@schlessera/brain-ui-sdk/protocol";
import { until } from "../../../tests/helpers/until.js";
import { framesFor } from "../src/lib/image-frames.js";
import { finishPhotoSet, planSheets } from "../src/lib/photo-sheets.js";
import { digest, photoSet, rootWith, SET_ID } from "./fixtures/photo-set.js";

const upTo = (last: number) => Array.from({ length: last }, (_, i) => i + 1);

test.each([
  { photos: 0, sheets: 0, columns: undefined },
  { photos: 4, sheets: 0, columns: undefined },
  { photos: 5, sheets: 2, columns: 2 },
  { photos: 16, sheets: 4, columns: 2 },
  { photos: 17, sheets: 2, columns: 3 },
  { photos: 36, sheets: 4, columns: 3 },
  { photos: 37, sheets: 3, columns: 4 },
  { photos: 64, sheets: 4, columns: 4 },
  { photos: 65, sheets: 3, columns: 5 },
  { photos: 100, sheets: 4, columns: 5 },
  { photos: 101, sheets: 5, columns: 5 },
  { photos: 200, sheets: 8, columns: 5 },
])("$photos photos go on $sheets sheets", ({ photos, sheets, columns }) => {
  // Every third number was deleted: a sheet is filled by photos, not by numbers.
  const numbers = upTo(photos * 2)
    .filter((n) => n % 3)
    .slice(0, photos);
  const plan = planSheets(numbers);
  expect(plan.map((sheet) => sheet.number)).toEqual(upTo(sheets));
  expect(plan[0]?.columns).toBe(columns!);
  if (columns) expect(plan.flatMap((sheet) => sheet.photos)).toEqual(numbers);
  for (const sheet of plan.slice(0, -1)) expect(sheet.photos).toHaveLength(columns! ** 2);
});

/** What the page draws with, replaced: a sheet is the text of its numbers and photos. */
const originals = new Map<string, PropertyDescriptor | undefined>();
function replace(name: string, value: unknown) {
  if (!originals.has(name)) originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}
let canvasWorks = true;
beforeEach(() => {
  canvasWorks = true;
  replace("OffscreenCanvas", undefined);
  replace("createImageBitmap", async (photo: Blob) => ({
    width: 4,
    height: 3,
    text: await photo.text(),
    close() {},
  }));
  replace("document", {
    createElement: () => {
      const drawn: string[] = [];
      const context = {
        fillRect() {},
        measureText: () => ({ width: 1 }),
        drawImage: (image: { text: string }) => drawn.push(image.text),
        fillText: (text: string) => drawn.push(text),
      };
      return {
        getContext: () => (canvasWorks ? context : null),
        toBlob: (done: (blob: Blob) => void, type: string) =>
          done(new Blob([drawn.join(" ")], { type })),
      };
    },
  });
});
afterEach(() => {
  for (const [name, descriptor] of originals)
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  originals.clear();
});

/** What a sheet looks like on the replaced canvas when it is drawn from this page's copies. */
const picture = (numbers: number[]) => numbers.map((n) => `copy-${n} ${n}`).join(" ");
const jar = (number: number) => new Blob([`photo-${number}`]);
const COPIES = new Map(upTo(200).map((n) => [n, new Blob([`copy-${n}`])]));

/**
 * A host with an open set of photos 1 to `count`. It keeps the sheets it is sent, and answers a request
 * in `refuse` (`METHOD path`) with that status.
 */
function host(count: number, refuse: Record<string, number> = {}) {
  const requests: string[] = [];
  const sheets = new Map<number, PhotoSetSheet & { picture: string }>();
  let state: "open" | "finished" = "open";
  const file = () =>
    photoSet(count, {
      state,
      ...(sheets.size ? { sheets: { count: sheets.size, photosPerSheet: 4 } } : {}),
    });
  const root = rootWith(async (url, init) => {
    init?.signal?.throwIfAborted();
    const [path, query] = url.replace(`/api/attachments/${SET_ID}`, "").split("?photos=");
    const request = `${init?.method ?? "GET"} ${path}`;
    requests.push(request);
    if (refuse[request]) return Response.json({ error: "REFUSED" }, { status: refuse[request] });
    const answer = { file: file(), draft: null, space: null };
    const number = Number(path!.split("/")[2]);
    if (request === "GET /photos") {
      const photos = upTo(count).map((n) => ({
        number: n,
        name: `photo-${n}.jpg`,
        bytes: 1,
        sha256: digest(n),
        width: 4,
        height: 3,
        capturedAt: null,
      }));
      return Response.json({
        ...answer,
        photos,
        deleted: [],
        sheets: [...sheets.values()],
      } satisfies PhotoSetPhotosResponse);
    }
    if (request.startsWith("GET /photos/")) return new Response(jar(number));
    if (request.startsWith("GET /sheets/")) return new Response(sheets.get(number)!.picture);
    if (request.startsWith("PUT /sheets/")) {
      sheets.set(number, {
        number,
        name: `sheet-${number}.jpg`,
        bytes: 1,
        sha256: digest(number),
        width: 4,
        height: 4,
        photos: query!.split(",").map(Number),
        picture: await new Response(init!.body).text(),
      });
      return Response.json(answer, { status: 201 });
    }
    if (request === "POST /finish") {
      state = "finished";
      return Response.json({ ...answer, file: file() });
    }
    throw new Error(`unexpected ${request}`);
  });
  return {
    root,
    requests,
    refuse,
    sheets,
    open: () => (state = "open"),
    isOpen: () => state === "open",
  };
}

test("photos this page has copies of are drawn without a read, and the sheets go inline without one", async () => {
  const { root, requests, sheets } = host(6);
  const answer = await finishPhotoSet(root, SET_ID, { copies: COPIES });
  expect(requests).toEqual(["GET /photos", "PUT /sheets/1", "PUT /sheets/2", "POST /finish"]);
  expect([...sheets.values()].map((sheet) => [sheet.photos, sheet.picture])).toEqual([
    [[1, 2, 3, 4], picture([1, 2, 3, 4])],
    [[5, 6], picture([5, 6])],
  ]);
  if (!answer.ok) throw new Error("not finished");
  const files = [answer.value.file];
  await until(() => framesFor(root, files) !== null);
  const sent = framesFor(root, files)!.attachments;
  expect(sent.map(({ sheet, data }) => [sheet, atob(data)])).toEqual([
    [1, picture([1, 2, 3, 4])],
    [2, picture([5, 6])],
  ]);
  expect(requests, "nothing was read back").toHaveLength(4);
});

test("a set of four photos has no sheets, and is read from the host although the page has copies", async () => {
  const { root, requests } = host(4);
  expect((await finishPhotoSet(root, SET_ID, { copies: COPIES })).ok).toBe(true);
  await until(() => requests.length === 6, "the photos are read to be sent");
  expect(requests).toEqual([
    "GET /photos",
    "POST /finish",
    ...upTo(4).map((number) => `GET /photos/${number}`),
  ]);
});

test("finishing again after a failure draws only what is missing", async () => {
  const set = host(9, { "PUT /sheets/2": 503 });
  const refused = await finishPhotoSet(set.root, SET_ID, { copies: COPIES });
  expect(refused).toMatchObject({ ok: false, status: 503 });
  expect(set.isOpen()).toBe(true);
  set.requests.length = 0;
  delete set.refuse["PUT /sheets/2"];
  // This page did not take photo 6.
  const copies = new Map([...COPIES].filter(([number]) => number !== 6));
  expect((await finishPhotoSet(set.root, SET_ID, { copies })).ok).toBe(true);
  expect(set.requests).toEqual([
    "GET /photos",
    "GET /photos/6",
    "PUT /sheets/2",
    "PUT /sheets/3",
    "POST /finish",
    // Drawn by the first call, so this one reads it to send it.
    "GET /sheets/1",
  ]);
  expect(set.sheets.get(2)!.picture).toBe("copy-5 5 photo-6 6 copy-7 7 copy-8 8");
});

test("without room for its sheets, a set is still finished", async () => {
  const { root, requests, isOpen } = host(9, { "PUT /sheets/2": 507 });
  expect((await finishPhotoSet(root, SET_ID, { copies: COPIES })).ok).toBe(true);
  expect(requests.filter((request) => request.startsWith("PUT"))).toEqual([
    "PUT /sheets/1",
    "PUT /sheets/2",
  ]);
  expect(isOpen()).toBe(false);
});

test("when this browser can't draw, a set is finished without sheets", async () => {
  canvasWorks = false;
  const { root, requests } = host(9);
  expect((await finishPhotoSet(root, SET_ID, { copies: COPIES })).ok).toBe(true);
  expect(requests).toEqual(["GET /photos", "POST /finish"]);
});

test.each([
  { refused: "GET /photos", status: 404 },
  { refused: "GET /photos/3", status: 500 },
  // Another device changed the set meanwhile.
  { refused: "PUT /sheets/1", status: 409 },
  { refused: "POST /finish", status: 409 },
])(
  "$refused answered with $status leaves the set open and is returned",
  async ({ refused, status }) => {
    const { root, isOpen } = host(9, { [refused]: status });
    expect(await finishPhotoSet(root, SET_ID)).toEqual({
      ok: false,
      status,
      body: { error: "REFUSED" },
    });
    expect(isOpen()).toBe(true);
  },
);

test("a caller that gives up gets no answer, and the set stays open", async () => {
  const { root, isOpen } = host(9);
  const signal = AbortSignal.abort();
  expect(await finishPhotoSet(root, SET_ID, { signal })).toEqual({
    ok: false,
    status: 0,
    body: {},
  });
  expect(isOpen()).toBe(true);
});
