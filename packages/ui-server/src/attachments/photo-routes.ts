import type { Logger } from "@opentelemetry/api-logs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import {
  PHOTO_SET_MAX_NUMBER,
  SHARE_MAX_CONCURRENT_INTAKE,
  type PhotoSetPhotosResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import type { AppEnv } from "../app-env.js";
import type { AwaitableDraftStore } from "../drafts/store.js";
import { readBodyBytes } from "../middleware/body-limit.js";
import { attachmentRoot, jpegSize, publishPhoto, readVerified, unlinkPhoto } from "./files.js";
import {
  attachmentNotFound,
  declaredLength,
  DRAFT_ID,
  idempotencyKeyOf,
  invalid,
  keyReused,
  originalChanged,
  originalResponse,
  receiveBody,
  receiveFile,
} from "./http.js";
import { photoName, photoNotFound, toPhoto } from "./photo-sets.js";
import { FILE_ID, type AttachmentRow } from "./store.js";

/**
 * Photo-set routes (#6581, docs/decisions/photo-capture.md): a set for a
 * draft, one photo at a time, finish and reopen, and the photos read back.
 * Mounted with the composer-upload route, sharing its intake limit.
 */

const MAX_CREATE_BODY_BYTES = 4 * 1024;
const MAX_SESSION_ID_CHARS = 256;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

interface PhotoSetRoutesDeps {
  brainRoot: string;
  store: AwaitableDraftStore;
  instanceId: string;
  waitForBoot(): Promise<unknown>;
  log?: Logger;
  /** Uploads being received by every attachment route. */
  intake: { inFlight: number };
  /** Authenticates the request, answers refusals and forbids caching. */
  run(
    handler: (c: Context<AppEnv>, principalId: string) => Promise<Response>,
  ): (c: Context<AppEnv>) => Promise<Response>;
  /** The stored original `fileId` the caller may read, or the refusal an unknown id gets. */
  readableRow(fileId: string, principalId: string): Promise<AttachmentRow>;
}

function setIdOf(c: Context): string {
  const id = c.req.param("setId") ?? "";
  if (!FILE_ID.test(id)) throw attachmentNotFound();
  return id;
}

function numberOf(c: Context): number {
  const raw = c.req.param("number") ?? "";
  const number = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || number > PHOTO_SET_MAX_NUMBER)
    throw invalid(`A photo's number is 1 to ${PHOTO_SET_MAX_NUMBER}.`);
  return number;
}

function capturedAtOf(c: Context): number | null {
  const raw = c.req.query("capturedAt");
  if (raw === undefined) return null;
  if (!/^\d{1,15}$/.test(raw)) throw invalid("capturedAt is milliseconds since epoch.");
  return Number(raw);
}

async function sessionIdOf(c: Context): Promise<string | null> {
  const body = await readBodyBytes(c.req.raw, MAX_CREATE_BODY_BYTES, { copyChunks: true });
  let sessionId: unknown;
  try {
    sessionId = JSON.parse(Buffer.concat(body?.chunks ?? []).toString("utf8")).sessionId;
  } catch {
    /* Not JSON, or null: refused below. */
  }
  if (sessionId === null) return null;
  if (
    typeof sessionId !== "string" ||
    !sessionId.length ||
    sessionId.length > MAX_SESSION_ID_CHARS ||
    CONTROL.test(sessionId)
  )
    throw invalid("Send { sessionId } as JSON: the draft's session, or null.");
  return sessionId;
}

export function createPhotoSetRoutes(deps: PhotoSetRoutesDeps): Hono<AppEnv> {
  const { brainRoot, store, intake, run } = deps;
  const app = new Hono<AppEnv>();
  // A set's directory and its record change together: one photo of a set at a time.
  const locks = createKeyedLock();

  app.post(
    "/drafts/:draftId/photo-set",
    run(async (c, principalId) => {
      const draftId = c.req.param("draftId") ?? "";
      if (!DRAFT_ID.test(draftId)) throw invalid("The draft id is malformed.");
      const sessionId = await sessionIdOf(c);
      const { set, created } = await store.createPhotoSet(principalId, draftId, { sessionId });
      return c.json(set, created ? 201 : 200);
    }),
  );

  app.put(
    "/attachments/:setId/photos/:number",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      const number = numberOf(c);
      const idempotencyKey = idempotencyKeyOf(c);
      const capturedAt = capturedAtOf(c);
      const declared = declaredLength(c);
      if (intake.inFlight >= SHARE_MAX_CONCURRENT_INTAKE) return c.json({ error: "busy" }, 503);
      intake.inFlight += 1;
      let reservationId: string | undefined;
      let partial: string | undefined;
      try {
        await deps.waitForBoot();
        const admitted = await store.reservePhoto(principalId, setId, {
          number,
          idempotencyKey,
          bytes: declared,
          instanceId: deps.instanceId,
        });
        if ("stored" in admitted) {
          // Stored before: these bytes only prove that this is the same photo.
          const again = await receiveBody(c, declared);
          if (again.sha256 !== admitted.stored.sha256) throw keyReused();
          return c.json(admitted.stored.response, 200);
        }
        reservationId = admitted.reservationId;
        const root = await attachmentRoot(brainRoot);
        partial = join(root, `.${crypto.randomUUID()}.partial`);
        await mkdir(partial, { mode: 0o755 });
        const received = join(partial, "upload");
        const { bytes, sha256 } = await receiveFile(c, declared, received);
        const pixels = jpegSize(await readFile(received));
        if (!pixels) throw invalid("A photo is a JPEG image.");
        const photo = {
          reservationId,
          number,
          idempotencyKey,
          bytes,
          sha256,
          ...pixels,
          capturedAt,
        };
        const result = await locks.withLock(setId, async () => {
          const recorded = async () => {
            await store.settled?.();
            return store.photos(setId).some((row) => row.number === number);
          };
          // A number that is recorded has its file, or had one: only the store answers for it.
          if (await recorded()) return store.commitPhoto(principalId, setId, photo);
          try {
            await publishPhoto(root, setId, number, received);
            return await store.commitPhoto(principalId, setId, photo);
          } catch (error) {
            // Unknown outcomes keep the file: boot gives one without a record its own place.
            if (!(await recorded().catch(() => true))) await unlinkPhoto(root, setId, number);
            throw error;
          }
        });
        reservationId = undefined;
        return c.json(result.response, result.replay ? 200 : 201);
      } finally {
        intake.inFlight -= 1;
        if (reservationId)
          await Promise.resolve(store.releaseReservation(reservationId)).catch(() => {});
        if (partial) await rm(partial, { recursive: true, force: true }).catch(() => {});
      }
    }),
  );

  app.delete(
    "/attachments/:setId/photos/:number",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      const number = numberOf(c);
      await deps.waitForBoot();
      return locks.withLock(setId, async () => {
        const set = await store.deletePhoto(principalId, setId, number);
        try {
          await unlinkPhoto(await attachmentRoot(brainRoot), setId, number);
        } catch (error) {
          // The record says deleted: the next boot removes the file.
          deps.log?.emit({
            severityText: "WARN",
            body: "a deleted photo's file could not be removed",
            attributes: {
              "attachment.id": setId,
              "photo.number": number,
              error: error instanceof Error ? error.message : String(error),
            },
          });
        }
        return c.json(set);
      });
    }),
  );

  app.post(
    "/attachments/:setId/finish",
    run(async (c, principalId) => c.json(await store.finishPhotoSet(principalId, setIdOf(c)))),
  );

  app.post(
    "/attachments/:setId/reopen",
    run(async (c, principalId) => c.json(await store.reopenPhotoSet(principalId, setIdOf(c)))),
  );

  app.get(
    "/attachments/:setId/photos",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      await deps.readableRow(setId, principalId);
      const set = store.photoSet(setId);
      if (!set) throw attachmentNotFound();
      const photos = store.photos(setId);
      return c.json({
        ...set,
        photos: photos.filter((photo) => !photo.deleted).map(toPhoto),
        deleted: photos.filter((photo) => photo.deleted).map((photo) => photo.number),
      } satisfies PhotoSetPhotosResponse);
    }),
  );

  app.get(
    "/attachments/:setId/photos/:number",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      const number = numberOf(c);
      const row = await deps.readableRow(setId, principalId);
      if (!row.photo_set) throw attachmentNotFound();
      const photo = store.photos(setId).find((each) => each.number === number && !each.deleted);
      if (!photo) throw photoNotFound(number);
      const name = photoName(number);
      const read = await readVerified(brainRoot, {
        file_id: setId,
        stored_name: name,
        bytes: photo.bytes,
        sha256: photo.sha256,
      });
      if (read.ok) return originalResponse(read.bytes, name, "image/jpeg");
      if (read.reason === "missing") throw photoNotFound(number);
      return originalChanged(c);
    }),
  );

  return app;
}
