import type {
  PhotoSetPhotoResponse,
  PhotoSetPhotosResponse,
  PhotoSetResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import {
  photoSetPhotoResponseSchema,
  photoSetPhotosResponseSchema,
  photoSetResponseSchema,
} from "@schlessera/brain-ui-sdk/schemas";
import { draftCall, jsonCall, type DraftCallResult } from "./draft-api.js";

/**
 * The photo-set routes capture mode uses while a set takes photos (#6581,
 * #6585), each answer classified as `draft-api.ts` classifies a draft's.
 * Finishing is `finishPhotoSet`'s, which draws the contact sheets first.
 */
export interface PhotoSetApi {
  create(draftId: string, sessionId: string | null): Promise<DraftCallResult<PhotoSetResponse>>;
  /** Stores one photo. The same `key` again is the same photo, however often it is sent. */
  put(
    setId: string,
    number: number,
    photo: { key: string; blob: Blob; capturedAt: number | null },
    signal: AbortSignal,
  ): Promise<DraftCallResult<PhotoSetPhotoResponse>>;
  remove(setId: string, number: number): Promise<DraftCallResult<PhotoSetResponse>>;
  reopen(setId: string): Promise<DraftCallResult<PhotoSetResponse>>;
  list(setId: string): Promise<DraftCallResult<PhotoSetPhotosResponse>>;
}

/** A photo is about 0.5 MB, and a phone's connection may be slow. */
const PHOTO_TIMEOUT_MS = 120_000;

const parsed =
  <T>(schema: { safeParse(body: unknown): { success: boolean; data?: unknown } }) =>
  (body: unknown): T | null => {
    const result = schema.safeParse(body);
    return result.success ? (result.data as T) : null;
  };

export function createPhotoSetApi(
  base: () => string,
  request: (url: string, init?: RequestInit) => Promise<Response>,
): PhotoSetApi {
  const set = (setId: string, path: string) =>
    `${base()}/attachments/${encodeURIComponent(setId)}${path}`;
  const setAnswer = parsed<PhotoSetResponse>(photoSetResponseSchema);
  return {
    create: (draftId, sessionId) =>
      draftCall(
        request,
        `${base()}/drafts/${encodeURIComponent(draftId)}/photo-set`,
        jsonCall("POST", { sessionId }),
        setAnswer,
      ),
    put: (setId, number, { key, blob, capturedAt }, signal) =>
      draftCall(
        request,
        set(setId, `/photos/${number}${capturedAt === null ? "" : `?capturedAt=${capturedAt}`}`),
        {
          method: "PUT",
          headers: { "Content-Type": "image/jpeg", "Idempotency-Key": key },
          body: blob,
          signal: AbortSignal.any([signal, AbortSignal.timeout(PHOTO_TIMEOUT_MS)]),
        },
        parsed<PhotoSetPhotoResponse>(photoSetPhotoResponseSchema),
      ),
    remove: (setId, number) =>
      draftCall(request, set(setId, `/photos/${number}`), { method: "DELETE" }, setAnswer),
    reopen: (setId) => draftCall(request, set(setId, "/reopen"), { method: "POST" }, setAnswer),
    list: (setId) =>
      draftCall(
        request,
        set(setId, "/photos"),
        {},
        parsed<PhotoSetPhotosResponse>(photoSetPhotosResponseSchema),
      ),
  };
}
