/**
 * A sent photo set's facts outside the browser (#6586): how many of a
 * message's pictures are the user's own, and the numbers of the stored photos. How it
 * looks and what it requests is in `browser/sent-photo-set.layout.tsx`.
 */
import { expect, test } from "bun:test";
import {
  photoSetPhotosResponseSchema,
  serverMessageSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import { ApiRequestError } from "../src/lib/api-client.js";
import { ownImageCount, photoNumbers } from "../src/lib/photo-set.js";
import { permitImage, photoList, photoSetFile, recorded, SET_ID } from "./photo-set-fixtures.js";

const set = photoSetFile(37);

test("the fixtures are what a host sends", () => {
  const history = {
    type: "session_history",
    sessionId: "odysseus-ithaca",
    messages: [recorded([permitImage, set], 5)],
  };
  expect(serverMessageSchema.parse(history)).toEqual(history as never);
  const list = photoList(set, [1, 2, 12], [3]);
  expect(photoSetPhotosResponseSchema.parse(list)).toEqual(list);
});

test("the pictures a set was shown to the model as are not counted as the user's images", () => {
  // A host counts every picture of the message, so the originals say how many are the user's.
  expect(ownImageCount({ attachmentCount: 4, attachmentFiles: [set] })).toBe(0);
  expect(ownImageCount({ attachmentCount: 5, attachmentFiles: [permitImage, set] })).toBe(1);
  // An image original too large for a picture has none.
  expect(ownImageCount({ attachmentCount: 0, attachmentFiles: [permitImage, set] })).toBe(0);
});

test("a message without a set keeps its count as it is", () => {
  const picture = { previewUrl: "data:,", mediaType: "image/jpeg" };
  expect(ownImageCount({ attachments: [picture, picture], attachmentFiles: [permitImage] })).toBe(
    2,
  );
  expect(ownImageCount({ attachmentCount: 3, attachmentFiles: [permitImage] })).toBe(3);
  expect(ownImageCount({ attachmentCount: 3 })).toBe(3);
  expect(ownImageCount({})).toBe(0);
});

test("the photos' numbers are the host's; only its own answer says the set is gone", async () => {
  const url = `/api/attachments/${SET_ID}/photos`;
  const asked = async (response: Response) =>
    photoNumbers({ request: async () => response }, url, new AbortController().signal);
  expect(await asked(Response.json(photoList(set, [1, 2, 12, 37], [3])))).toEqual([1, 2, 12, 37]);
  expect(await asked(Response.json({ error: "ATTACHMENT_NOT_FOUND" }, { status: 404 }))).toBeNull();
  const refused = (response: Response) => asked(response).catch((error: unknown) => error);
  // A proxy's or an older host's 404, and an answer that is no list.
  expect(await refused(new Response("Not Found", { status: 404 }))).toBeInstanceOf(ApiRequestError);
  expect(await refused(Response.json({ photos: "12" }))).toBeInstanceOf(SyntaxError);
});
