import type {
  AttachmentFile,
  PhotoSetPhotosResponse,
  SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";

/**
 * Odysseus photographs the labels on the cargo in Ithaca harbour and asks for
 * a list (#6586). The records are what a host with photo sets stores and
 * replays for that message; `photo-set.test.ts` checks them against the wire
 * schemas. No key, no network.
 */
export const SET_ID = "00000000-0000-4000-8000-000000006586";
const PERMIT_ID = "00000000-0000-4000-8000-000000000012";

/** A stored set. `AttachmentFile.bytes` is clamped by the host, so only `photoSet.bytes` is its size. */
export const photoSetFile = (count: number, bytes = 14_889_779, lastNumber = count) =>
  ({
    fileId: SET_ID,
    name: "Photo set",
    path: `.brain-ui/attachments/${SET_ID}`,
    mediaType: "image/jpeg",
    bytes: Math.min(bytes, 25_000_000),
    sha256: "6".repeat(64),
    kind: "photo-set",
    reader: "none",
    photoSet: { state: "finished", count, bytes, lastNumber },
  }) satisfies AttachmentFile;

/** An ordinary picture sent in the same message. */
export const permitImage = {
  fileId: PERMIT_ID,
  name: "harbour-permit.png",
  path: `.brain-ui/attachments/${PERMIT_ID}/harbour-permit.png`,
  mediaType: "image/png",
  bytes: 48_000,
  sha256: "1".repeat(64),
  kind: "image",
  reader: "image",
} satisfies AttachmentFile;

/** Another picture, sent in a message of its own. */
export const mastImage = {
  ...permitImage,
  fileId: "00000000-0000-4000-8000-000000000013",
  name: "mast.png",
  path: ".brain-ui/attachments/00000000-0000-4000-8000-000000000013/mast.png",
  sha256: "2".repeat(64),
} satisfies AttachmentFile;

/** `GET /api/attachments/:setId/photos` for `file`, whose photos are `numbers`. */
export const photoList = (
  file: AttachmentFile,
  numbers: readonly number[],
  deleted: number[] = [],
): PhotoSetPhotosResponse => ({
  file,
  draft: null,
  space: null,
  photos: numbers.map((number) => ({
    number,
    name: `photo-${String(number).padStart(3, "0")}.jpg`,
    bytes: 402_000,
    sha256: "7".repeat(64),
    width: 1920,
    height: 2560,
    capturedAt: Date.parse("2026-07-12T06:12:00Z") + number * 4_000,
  })),
  deleted,
  sheets: [],
});

export const ASK = "List every label with its pier.";

/**
 * The message as the host replays it. The model was shown `sheets` contact
 * sheets of its set, which the set's record names (#6584), and `images`
 * ordinary images. The count is of both.
 */
export const recorded = (
  files: AttachmentFile[],
  sheets: number,
  images = 0,
): SessionHistoryMessage => ({
  role: "user",
  content: ASK,
  toolCalls: [],
  attachmentFiles: files.map((file) =>
    file.photoSet
      ? {
          ...file,
          photoSet: {
            ...file.photoSet,
            inline: { photos: [], sheets: Array.from({ length: sheets }, (_, i) => i + 1) },
          },
        }
      : file,
  ),
  attachmentCount: sheets + images,
});
