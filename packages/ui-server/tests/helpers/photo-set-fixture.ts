import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ATTACHMENT_DIR,
  type PhotoSetPhotoResponse,
  type PhotoSetResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import type { DraftStore } from "../../src/drafts/store";

/** 2026-07-12T09:00:00Z, the fixture world's pinned day. */
export const CAPTURED_AT = Date.UTC(2026, 6, 12, 9);

export const digestOf = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");

/**
 * The smallest file the host takes as a photo: a JPEG header that states
 * 1200 by 1600 pixels, then `label`, so two labels are two different photos.
 */
export function jpeg(label: string): Uint8Array<ArrayBuffer> {
  const header = [0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0x06, 0x40, 0x04, 0xb0, 1, 1, 0x11, 0];
  return new Uint8Array([...header, ...new TextEncoder().encode(label), 0xff, 0xd9]);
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
  options: { brain?: string; key?: string; bytes?: number } = {},
): PhotoSetPhotoResponse {
  const body = jpeg(`photo ${number}`);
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
    width: 1200,
    height: 1600,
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
