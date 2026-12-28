import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ATTACHMENT_DIR,
  type PhotoSetPhotoResponse,
  type PhotoSetResponse,
  type PhotoSetSheetResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import { imageHeader } from "@schlessera/brain-common/internal/image-header";
import type { DraftStore } from "../../src/drafts/store";

/** 2026-07-12T09:00:00Z, the fixture world's pinned day. */
export const CAPTURED_AT = Date.UTC(2026, 6, 12, 9);

export const digestOf = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * The smallest file the host takes as a photo: a JPEG header that states its
 * size in pixels, then `label`, so two labels are two different photos.
 */
export function jpeg(label: string, width = 1200, height = 1600): Uint8Array<ArrayBuffer> {
  const size = [height >> 8, height & 0xff, width >> 8, width & 0xff];
  const header = [0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, ...size, 1, 1, 0x11, 0];
  return new Uint8Array([...header, ...new TextEncoder().encode(label), 0xff, 0xd9]);
}

/** A whole JPEG of one grey `level` from 192 to 255, for a test whose reader decodes it (#6584). */
export function greyJpeg(level: number, width: number, height: number): Uint8Array<ArrayBuffer> {
  const segment = (marker: number, ...body: number[]) => [
    0xff,
    marker,
    0,
    body.length + 2,
    ...body,
  ];
  // Codes: the level's change from the block before is 0 (`0`) or has 7 bits (`10`), and `0` ends every block.
  const table = (kind: number, lengths: number[], ...values: number[]) =>
    segment(0xc4, kind, ...lengths, ...Array(16 - lengths.length).fill(0), ...values);
  const size = [height >> 8, height & 0xff, width >> 8, width & 0xff];
  const head = [
    ...[0xff, 0xd8],
    ...segment(0xdb, 0, ...Array(64).fill(8)),
    ...segment(0xc0, 8, ...size, 1, 1, 0x11, 0),
    ...table(0x00, [1, 1], 0, 7),
    ...table(0x10, [1], 0),
    ...segment(0xda, 1, 1, 0x00, 0, 63, 0),
  ];
  const first = `10${(level - 128).toString(2)}0`;
  const blocks = Math.ceil(width / 8) * Math.ceil(height / 8);
  // The bits a last byte has left over are ones.
  const bits = first.length + 2 * (blocks - 1);
  const data = new Uint8Array(Math.ceil(bits / 8));
  for (let bit = 0; bit < data.length * 8; bit++)
    if (first[bit] === "1" || bit >= bits) data[bit >> 3]! |= 0x80 >> (bit & 7);
  return new Uint8Array([...head, ...data, 0xff, 0xd9]);
}

/** The size in pixels of a PNG or JPEG as an agent gets it. */
export function imageSize({ data }: { data: string }): { width: number; height: number } | null {
  const header = imageHeader(Buffer.from(data, "base64"));
  return header && { width: header.width, height: header.height };
}

/** A picture a test stores in a set, in place of the smallest one the host takes. */
export interface Picture {
  body: Uint8Array;
  width: number;
  height: number;
}

/** A contact sheet that shows `photos` (#6584), at the largest size a sheet has. */
export const sheetJpeg = (photos: readonly number[]) => jpeg(`sheet of ${photos}`, 1568, 1568);

/** Photo numbers in number order, `size` to a sheet. */
export const sheetsOf = (numbers: readonly number[], size: number) =>
  Array.from({ length: Math.ceil(numbers.length / size) }, (_, index) =>
    numbers.slice(index * size, (index + 1) * size),
  );

/** Record contact sheet `number` as if its upload had arrived. Without `brain` no file is written. */
export function addSheet(
  store: DraftStore,
  principalId: string,
  setId: string,
  number: number,
  photos: number[],
  {
    brain,
    bytes,
    body = sheetJpeg(photos),
  }: { brain?: string; bytes?: number; body?: Uint8Array } = {},
): PhotoSetSheetResponse {
  const sheet = { number, photos, bytes: bytes ?? body.byteLength };
  store.replaceSheet(principalId, setId, sheet);
  if (brain) {
    const name = `sheet-${String(number).padStart(3, "0")}.jpg`;
    writeFileSync(join(brain, ATTACHMENT_DIR, setId, name), body);
  }
  const pixels = { width: 1568, height: 1568 };
  return store.commitSheet(principalId, setId, { ...sheet, ...pixels, sha256: digestOf(body) });
}

/** Create the draft's set, as the route does. */
export function openSet(
  store: DraftStore,
  principalId: string,
  draftId = "draft-ithaca",
  sessionId: string | null = null,
): PhotoSetResponse {
  return store.createPhotoSet(principalId, draftId, { sessionId }).set;
}

/** Record photo `number` as if its upload had arrived. Without `brain` no file is written. */
export function addPhoto(
  store: DraftStore,
  principalId: string,
  setId: string,
  number: number,
  options: { brain?: string; key?: string; bytes?: number; picture?: Picture } = {},
): PhotoSetPhotoResponse {
  const { body, width, height } = options.picture ?? {
    body: jpeg(`photo ${number}`),
    width: 1200,
    height: 1600,
  };
  const photo = {
    number,
    idempotencyKey: options.key ?? `photo-${number}`,
    bytes: options.bytes ?? body.byteLength,
  };
  const reserved = store.reservePhoto(principalId, setId, { ...photo, instanceId: "test" });
  if ("stored" in reserved) return reserved.stored.response;
  if (options.brain) {
    const dir = join(options.brain, ATTACHMENT_DIR, setId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `photo-${String(number).padStart(3, "0")}.jpg`), body);
  }
  return store.commitPhoto(principalId, setId, {
    ...photo,
    reservationId: reserved.reservationId,
    sha256: digestOf(body),
    width,
    height,
    capturedAt: CAPTURED_AT,
  }).response;
}

/** The refusal's status and body, for one literal comparison. Throws when nothing was refused. */
export function refused(action: () => unknown): { status: number; [field: string]: unknown } {
  try {
    action();
  } catch (error) {
    const { status, body } = error as { status: number; body: Record<string, unknown> };
    const { message: _message, ...rest } = body;
    return { status, ...rest };
  }
  throw new Error("nothing was refused");
}
