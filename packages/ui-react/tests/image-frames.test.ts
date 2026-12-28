/** What a message carries of a photo set (#6584). Its pictures themselves: photo-sheets-runtime.test.ts. */
import { expect, test } from "bun:test";
import type { AttachmentFile } from "@schlessera/brain-ui-sdk/protocol";
import { ensureFrame, frameOf, framesFor, placeFrames } from "../src/lib/image-frames.js";
import { until } from "../../../tests/helpers/until.js";
import { photoSet, rootWith, SET_ID } from "./fixtures/photo-set.js";

/** A root whose host answers each read with the path it was asked for, padded to `size` bytes. */
function fixture(size: (path: string) => number = (path) => path.length) {
  const requests: string[] = [];
  const root = rootWith(async (url) => {
    const path = url.replace(`/api/attachments/${SET_ID}/`, "");
    requests.push(path);
    return new Response(path.padEnd(size(path)));
  });
  /** Frames the originals and gives what a message takes of them. */
  const framed = async (files: AttachmentFile[], legacy: { bytes: number }[] = []) => {
    for (const file of files) ensureFrame(root, file);
    await until(() => files.every((file) => frameOf(root, file)?.state !== "pending"));
    return framesFor(root, files, legacy)!;
  };
  return { root, requests, framed };
}
const sheets = (count: number) => ({ sheets: { count, photosPerSheet: 25 } });
const shown = ({ attachments }: { attachments: { sheet?: number; data: string }[] }) =>
  attachments.map(({ sheet, data }) => [sheet, atob(data).trim()]);

test("a set of 200 photos sends its first four sheets as the host stores them and reads no photo", async () => {
  const { requests, framed } = fixture();
  const message = await framed([photoSet(200, sheets(8))]);
  expect(requests).toEqual(["sheets/1", "sheets/2", "sheets/3", "sheets/4"]);
  expect(message.attachments).toEqual(
    [1, 2, 3, 4].map((sheet) => ({
      mediaType: "image/jpeg",
      data: btoa(`sheets/${sheet}`),
      fileId: SET_ID,
      sheet,
    })),
  );
  expect(message.previews, "a sheet is never drawn as the user's own picture").toEqual([]);
});

test.each<{ images: number; sent: number[] }>([
  { images: 1, sent: [1, 2, 3] },
  { images: 3, sent: [1] },
  { images: 4, sent: [] },
])("after $images other images, sheets $sent are left", async ({ images, sent }) => {
  const { root, framed } = fixture();
  const set = photoSet(200, sheets(8));
  const legacy = Array.from({ length: images }, () => ({ bytes: 1 }));
  expect(shown(await framed([set], legacy)).map(([sheet]) => sheet)).toEqual(sent);
  const placed = placeFrames([set], (file) => frameOf(root, file), legacy);
  expect(placed.get(SET_ID)).toBe(sent.length ? "inline" : "not_inline");
});

test("a message stays within 8,000,000 bytes, and no sheet after one that doesn't fit goes", async () => {
  const { framed } = fixture((path) => (path === "sheets/3" ? 2_000_000 : 1_000_000));
  const set = photoSet(100, sheets(4));
  const sent = async (bytes: number) =>
    shown(await framed([set], [{ bytes }])).map(([sheet]) => sheet);
  expect(await sent(4_000_000)).toEqual([1, 2, 3]);
  expect(await sent(4_000_001)).toEqual([1, 2]);
});

test("an open set has no frames, and holds a message with it", () => {
  const { root, requests } = fixture();
  const open = photoSet(37, { state: "open", ...sheets(3) });
  ensureFrame(root, open);
  expect(requests).toEqual([]);
  expect(placeFrames([open], (file) => frameOf(root, file)).get(SET_ID)).toBe("pending");
  expect(framesFor(root, [open])).toBeNull();
});

test("a set without sheets goes with no image", async () => {
  const { requests, framed } = fixture();
  expect((await framed([photoSet(37)])).attachments).toEqual([]);
  expect(requests).toEqual([]);
});

test("a set that changed is framed again, and an unchanged one is not", async () => {
  const { requests, framed } = fixture();
  await framed([photoSet(37, sheets(2))]);
  await framed([photoSet(37, sheets(2))]);
  expect(requests).toEqual(["sheets/1", "sheets/2"]);
  const changed = await framed([photoSet(20, sheets(1), 2)]);
  expect(requests).toEqual(["sheets/1", "sheets/2", "sheets/1"]);
  expect(shown(changed)).toEqual([[1, "sheets/1"]]);
});
