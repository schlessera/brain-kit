import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_TOTAL_IMAGE_BYTES,
  PHOTO_SET_INLINE_PHOTOS,
  type AttachmentFile,
  type ChatImageAttachment,
} from "@schlessera/brain-ui-sdk/protocol";
import { photoSetPhotosResponseSchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
import { bytesToBase64 } from "./base64.js";
import { fileToAttachment, type PendingAttachment } from "./image-attachments.js";
import { loadReports, type LoadFailure, type LoadReport } from "./load-failures.js";

/**
 * Inline frames of image originals (#3155, design §8.4 and §10).
 *
 * On a host with composer files an image is an original like any other: the
 * generic queue uploads its exact bytes and the host's detection names it an
 * image. The frame the model sees is derived from that original, as
 * `fileToAttachment` always prepared it, and carries the original's `fileId`
 * (`ChatImageAttachment.fileId`), so the host charges the pair once.
 *
 * A frame is page state, never draft content: drafts, snapshots and saves
 * name only the original. It is derived from the picked bytes when the host
 * stores them, or, after a reload, from the original read back
 * (`GET /api/attachments/:fileId`). An SVG's is made from the picture the host
 * draws of it (`GET /api/attachments/:fileId/preview`). Its preview URL is this registry's and is
 * revoked once no draft, snapshot or send of the root names the original.
 *
 * A finished photo set (#6584) has several frames: its photos when it has up to
 * four, and otherwise its first four contact sheets, exactly as the host stores
 * them. They say what they show (`photo`, `sheet`) and have no preview: they are
 * never drawn as pictures of the user's.
 */
type ImageFrame =
  /** Being derived: a send that would carry it waits. */
  | { state: "pending" }
  | { state: "ready"; attachment: ChatImageAttachment; previewUrl: string; bytes: number }
  /** A photo set's frames, in the order they go inline. */
  | { state: "set"; frames: readonly SetFrame[] }
  /** No frame can be made (an undecodable, too small or too large image): the original goes alone. */
  | { state: "none"; reason: string }
  /** The original could not be read back. Asked again on the next `ensureFrame`. */
  | { state: "failed" };

/**
 * An SVG is drawn by the host, in a process it bounds (#3986): a page can neither stop a slow drawing nor bound its
 * memory. A host before this stores an SVG as text, which has no frame.
 */
const isHostDrawn = (file: Pick<AttachmentFile, "mediaType">) => file.mediaType === "image/svg+xml";

/** The host's answer that no picture can be made of this original: final, unlike a failed read. */
class NoPreview extends Error {}

type SetFrame = { attachment: ChatImageAttachment; bytes: number };

/** `frames` by {@link frameKey}. */
type Registry = { frames: Map<string, ImageFrame>; listeners: Set<() => void> };

const registries = new WeakMap<object, Registry>();

/** Whether a stored original gets a frame: the host's detection, never a name or MIME hint. */
export const isFramedImage = (file: Pick<AttachmentFile, "kind" | "reader">): boolean =>
  file.kind === "image" && file.reader === "image";

/** Whether an original has frames of its own: an image, or a photo set. */
const isFramed = (file: AttachmentFile): boolean => isFramedImage(file) || !!file.photoSet;

/** Whether a frame is a picture the user attached, and may be shown as one. A photo set's frames are not. */
const isPicture = (frame: ChatImageAttachment): boolean =>
  frame.photo === undefined && frame.sheet === undefined;

/** An image never changes; a photo set does, and each version of it has frames of its own. */
const frameKey = (file: Pick<AttachmentFile, "fileId" | "sha256" | "photoSet">): string =>
  file.photoSet ? `${file.fileId} ${file.sha256}` : file.fileId;

function registry(root: BrainUiServices): Registry {
  let reg = registries.get(root.stores);
  if (!reg) {
    const created: Registry = { frames: new Map(), listeners: new Set() };
    // Preview cleanup: an original nothing names any more takes its frame with it.
    root.stores.drafts.subscribe(() => {
      if (created.frames.size > 0) sweep(root, created);
    });
    registries.set(root.stores, created);
    reg = created;
  }
  return reg;
}

function notify(reg: Registry) {
  for (const l of reg.listeners) l();
}

/** The frame key of every original a draft, a snapshot or a send of the root still names. */
function referenced(root: BrainUiServices): Set<string> {
  const state = root.stores.drafts.getState();
  const keys = new Set<string>();
  for (const d of Object.values(state.drafts)) {
    for (const f of d.files ?? []) keys.add(frameKey(f.file));
    for (const s of d.snapshots ?? [])
      for (const f of s.files) keys.add(f.file ? frameKey(f.file) : f.fileId);
  }
  for (const s of Object.values(state.sends))
    for (const f of s.attachmentFiles ?? []) keys.add(frameKey(f.file));
  return keys;
}

function sweep(root: BrainUiServices, reg: Registry) {
  if (reg.frames.size === 0) return;
  const live = referenced(root);
  let changed = false;
  for (const [key, frame] of reg.frames) {
    if (live.has(key)) continue;
    if (frame.state === "ready") URL.revokeObjectURL(frame.previewUrl);
    reg.frames.delete(key);
    changed = true;
  }
  if (changed) notify(reg);
}

/** The frame of an original, if this page has one or is making one. */
export function frameOf(
  root: BrainUiServices,
  file: Pick<AttachmentFile, "fileId" | "sha256" | "photoSet">,
): ImageFrame | undefined {
  return registries.get(root.stores)?.frames.get(frameKey(file));
}

/** Calls back whenever a frame starts, settles or goes. */
export function subscribeFrames(root: BrainUiServices, fn: () => void): () => void {
  const reg = registry(root);
  reg.listeners.add(fn);
  return () => {
    reg.listeners.delete(fn);
  };
}

/** Why a frame failed (#5464): each cause that ends in `failed` reports under a code of its own. */
const FRAME_REPORTS = loadReports("IMAGE_FRAME", "An image original");
/** The bytes were there, but making the frame from them threw. */
const FRAME_NOT_MADE: LoadReport = {
  code: "IMAGE_FRAME_NOT_MADE",
  message: "No frame could be made from an image original.",
};

/**
 * Derive the frame of an image original once: from `source` (the bytes just
 * picked) or else from the original the host keeps. A failed read is asked
 * again on the next call; a settled frame is never derived twice. A frame
 * that failed reports why once per original and cause, until a frame of
 * that original settles; a result no one keeps reports nothing.
 *
 * For a finished photo set, `source` is what this page holds of its frames, by
 * photo or sheet number. A set still open has no frames, and a message with it
 * waits (`placeFrames`).
 */
export function ensureFrame(
  root: BrainUiServices,
  file: AttachmentFile,
  source?: Blob | ReadonlyMap<number, Blob | undefined>,
): void {
  if (!isFramed(file) || file.photoSet?.state === "open") return;
  const reg = registry(root);
  const key = frameKey(file);
  const existing = reg.frames.get(key);
  if (existing && existing.state !== "failed") return;
  const pending: ImageFrame = { state: "pending" };
  reg.frames.set(key, pending);
  notify(reg);
  void (async () => {
    let next: ImageFrame;
    // What failed, as far as the last read got: no answer until one came.
    let failure: LoadFailure | LoadReport = { kind: "unreachable" };
    const load = async <T>(path: string, read: (response: Response) => Promise<T>): Promise<T> => {
      failure = { kind: "unreachable" };
      const response = await root.request(
        `${root.apiBase()}/attachments/${encodeURIComponent(file.fileId)}${path}`,
      );
      failure = response.ok ? { kind: "unreadable" } : { kind: "status", status: response.status };
      if (response.status === 422 && path === "/preview")
        throw new NoPreview("The host can't draw this image.");
      if (!response.ok) throw Error(`status ${response.status}`);
      const value = await read(response);
      failure = FRAME_NOT_MADE;
      return value;
    };
    try {
      if (file.photoSet) {
        next = { state: "set", frames: await setFrames(file, source as SetSource, load) };
      } else {
        const blob = isHostDrawn(file)
          ? await load("/preview", (response) => response.blob())
          : ((source as Blob) ?? (await load("", (response) => response.blob())));
        failure = FRAME_NOT_MADE;
        const result = await fileToAttachment(pickedFile(file, blob));
        next =
          "error" in result
            ? { state: "none", reason: result.error }
            : {
                state: "ready",
                attachment: { ...result.attachment, fileId: file.fileId },
                previewUrl: result.previewUrl,
                bytes: result.bytes,
              };
      }
    } catch (error) {
      next =
        error instanceof NoPreview ? { state: "none", reason: error.message } : { state: "failed" };
    }
    // Disposed, swept or replaced meanwhile: this result is no one's.
    if (reg.frames.get(key) !== pending) {
      if (next.state === "ready") URL.revokeObjectURL(next.previewUrl);
      return;
    }
    reg.frames.set(key, next);
    notify(reg);
    // Reported once the frame is drawn, so a report cannot change it.
    if (next.state === "failed") FRAME_REPORTS.failed(root, file.fileId, failure);
    else FRAME_REPORTS.loaded(root, file.fileId);
  })();
}

type SetSource = ReadonlyMap<number, Blob | undefined> | undefined;

const pickedFile = (file: AttachmentFile, blob: Blob) =>
  new File([blob], file.incomingName || file.name, { type: blob.type || file.mediaType });

/**
 * What a finished set shows inline. A small set shows its photos, prepared as
 * any image is. A larger one shows its contact sheets as the host stores them,
 * and none of its photos is read.
 */
async function setFrames(
  file: AttachmentFile,
  source: SetSource,
  load: <T>(path: string, read: (response: Response) => Promise<T>) => Promise<T>,
): Promise<SetFrame[]> {
  const set = file.photoSet!;
  const picture = async (path: string, number: number) =>
    source?.get(number) ?? (await load(`/${path}/${number}`, (response) => response.blob()));
  const frames: SetFrame[] = [];
  if (set.count > PHOTO_SET_INLINE_PHOTOS) {
    const inline = Math.min(set.sheets?.count ?? 0, MAX_IMAGES_PER_MESSAGE);
    for (let sheet = 1; sheet <= inline; sheet++) {
      const bytes = new Uint8Array(await (await picture("sheets", sheet)).arrayBuffer());
      const data = bytesToBase64(bytes);
      const attachment = { mediaType: "image/jpeg" as const, data, fileId: file.fileId, sheet };
      frames.push({ attachment, bytes: bytes.byteLength });
    }
    return frames;
  }
  const numbers = source
    ? [...source.keys()]
    : await load("/photos", async (response) =>
        photoSetPhotosResponseSchema.parse(await response.json()).photos.map((p) => p.number),
      );
  for (const photo of numbers) {
    const result = await fileToAttachment(pickedFile(file, await picture("photos", photo)));
    if ("error" in result) continue;
    URL.revokeObjectURL(result.previewUrl);
    const attachment = { ...result.attachment, fileId: file.fileId, photo };
    frames.push({ attachment, bytes: result.bytes });
  }
  return frames;
}

/** The root is going, or its account locked: every preview is released. */
export function disposeFrames(root: BrainUiServices): void {
  const reg = registries.get(root.stores);
  if (!reg) return;
  for (const frame of reg.frames.values())
    if (frame.state === "ready") URL.revokeObjectURL(frame.previewUrl);
  // Listeners stay: a view still mounted hears frames made after an unlock.
  reg.frames.clear();
  notify(reg);
}

/** Where an image original or a photo set stands for one message. A set is `inline` when any frame of it is. */
type FramePlacement = "inline" | "not_inline" | "pending";

/**
 * The frames of each original that travel with one message, or `pending`
 * (design §8.4). In order, after the draft's legacy inline images, a frame goes
 * inline while the per-message image count and total frame bytes allow; past
 * that budget, and for an image no frame could be made of, the original goes
 * alone. A photo set takes the places that are left in the order of its frames
 * and stops at the first that doesn't fit, so its first sheets are the ones
 * that go. An original whose frame is still being made is `pending`, and holds
 * what comes after it, so the placement never changes under a send.
 */
function chooseFrames(
  files: readonly AttachmentFile[],
  frame: (file: AttachmentFile) => ImageFrame | undefined,
  legacy: readonly Pick<PendingAttachment, "bytes">[],
): Map<string, readonly SetFrame[] | "pending"> {
  const chosen = new Map<string, readonly SetFrame[] | "pending">();
  let count = legacy.length;
  let bytes = legacy.reduce((sum, a) => sum + a.bytes, 0);
  let waiting = false;
  for (const file of files) {
    if (!isFramed(file)) continue;
    const f = frame(file);
    if (waiting || !f || f.state === "pending") {
      chosen.set(file.fileId, "pending");
      waiting = true;
      continue;
    }
    const inline: SetFrame[] = [];
    for (const each of f.state === "set" ? f.frames : f.state === "ready" ? [f] : []) {
      if (count >= MAX_IMAGES_PER_MESSAGE || bytes + each.bytes > MAX_TOTAL_IMAGE_BYTES) break;
      count++;
      bytes += each.bytes;
      inline.push(each);
    }
    chosen.set(file.fileId, inline);
  }
  return chosen;
}

/** Where each image original and photo set of a message stands; see `chooseFrames`. */
export function placeFrames(
  files: readonly AttachmentFile[],
  frame: (file: AttachmentFile) => ImageFrame | undefined,
  legacy: readonly Pick<PendingAttachment, "bytes">[] = [],
): Map<string, FramePlacement> {
  return new Map(
    [...chooseFrames(files, frame, legacy)].map(([id, inline]) => [
      id,
      inline === "pending" ? inline : inline.length ? "inline" : "not_inline",
    ]),
  );
}

/**
 * The frames a message sends for these originals, each with its `fileId`,
 * or null while any is still being made. `previews` are data URLs the
 * transcript may keep: the registry's own URLs go with the original. They show
 * the images only, never a frame of a photo set.
 */
export function framesFor(
  root: BrainUiServices,
  files: readonly AttachmentFile[],
  legacy: readonly Pick<PendingAttachment, "bytes">[] = [],
): {
  attachments: ChatImageAttachment[];
  previews: {
    previewUrl: string;
    mediaType: ChatImageAttachment["mediaType"];
    fileId?: string;
  }[];
} | null {
  const attachments: ChatImageAttachment[] = [];
  for (const inline of chooseFrames(files, (file) => frameOf(root, file), legacy).values()) {
    if (inline === "pending") return null;
    attachments.push(...inline.map((each) => each.attachment));
  }
  return {
    attachments,
    previews: attachments.filter(isPicture).map((a) => ({
      previewUrl: `data:${a.mediaType};base64,${a.data}`,
      mediaType: a.mediaType,
      ...(a.fileId ? { fileId: a.fileId } : {}),
    })),
  };
}
