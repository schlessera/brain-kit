/**
 * A message with a photo set for the backend provider captures (#6584): real
 * stored photos and contact sheets in a real operational database, resolved
 * and described by the code that does it for a sent message. Two photos are
 * stored at the size a phone's capture has; each has a shape of its own, so a
 * test can tell from the image a model got which photo it was.
 */
import { join } from "node:path";
import type { ChatImageAttachment } from "@schlessera/brain-ui-sdk/protocol";
import { withChatFiles } from "../../src/attachments/context";
import { resolveAttachmentRefs } from "../../src/attachments/resolve";
import { createUiDb } from "../../src/db/client";
import { createPrincipal } from "../../src/db/principals";
import { createDraftStore } from "../../src/drafts/store";
import { addPhoto, addSheet, greyJpeg, openSet, sheetsOf } from "../helpers/photo-set-fixture";

const DRAFT = "draft-hull";
const TEXT = "Which planks need work before Ithaca?";
/** The two photos the scripted model opens. */
export const LANDSCAPE = 7, PORTRAIT = 31;
const COUNT = 37;

export async function fixturePhotoSetHost(brain: string, scratch: string) {
  const db = createUiDb(join(scratch, "photo-set-ui.db"));
  try {
    const store = createDraftStore(db);
    const owner = createPrincipal(db, { authMethod: "password", label: "Odysseus phone", ttlSeconds: 3600 }).id;
    const { fileId } = openSet(store, owner, DRAFT).file;
    const numbers = Array.from({ length: COUNT }, (_, index) => index + 1);
    for (const number of numbers) {
      const [width, height] = number === LANDSCAPE ? [2576, 1932] as const : number === PORTRAIT ? [1932, 2576] as const : [1200, 1200] as const;
      addPhoto(store, owner, fileId, number, { brain, picture: { body: greyJpeg(200 + number, width, height), width, height } });
    }
    const frames: ChatImageAttachment[] = sheetsOf(numbers, 25).map((photos, index) => {
      const body = greyJpeg(240 + index, 1568, 1568);
      addSheet(store, owner, fileId, index + 1, photos, { brain, body });
      return { fileId, sheet: index + 1, mediaType: "image/jpeg", data: Buffer.from(body).toString("base64") };
    });
    store.finishPhotoSet(owner, fileId);
    store.save(owner, DRAFT, { ifMatch: 1, idempotencyKey: "save", sessionId: null, text: "", attachmentIds: [],
      snapshots: [{ snapshotId: "snap-1", requestId: "send", text: TEXT, fileIds: [fileId], state: "dispatched" }] });
    const files = await resolveAttachmentRefs(brain, store, [{ kind: "attachment", fileId }], { draftId: DRAFT, requestId: "send" }, frames);
    const prompt = withChatFiles(TEXT, undefined, files);
    return {
      /** The message exactly as the host sends it, and again when its turn is retried. */
      prompt, frames,
      /** Photo `number`'s path under the brain root, from what the message says. */
      photo: (number: number) => `${/"path":"([^"]+)"/.exec(prompt)![1]}/photo-${String(number).padStart(3, "0")}.jpg`,
    };
  } finally { db.close(); }
}

/** The base64 bytes of each image in one provider message, in order. */
export const imagesIn = (message: unknown): string[] =>
  [...JSON.stringify(message).matchAll(/(?:;base64,|"data":")([A-Za-z0-9+/=]{64,})"/g)].map((match) => match[1]!);
