import type { Logger } from "@opentelemetry/api-logs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import {
  PHOTO_SET_MAX_NUMBER,
  PHOTO_SHEET_MAX_BYTES,
  PHOTO_SHEET_MAX_EDGE,
  SHARE_MAX_CONCURRENT_INTAKE,
  type PhotoSetPhotosResponse,
} from "@schlessera/brain-ui-sdk/protocol";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import type { AppEnv } from "../app-env.js";
import type { Principal } from "../db/principals.js";
import { DraftAuthError, type DraftError } from "../drafts/errors.js";
import type { AwaitableDraftStore } from "../drafts/store.js";
import type { LocalOwnership } from "../local/ownership.js";
import { readBodyBytes } from "../middleware/body-limit.js";
import {
  attachmentRoot,
  discard,
  jpegSize,
  pruneSheets,
  publishInSet,
  readVerified,
  unlinkInSet,
  verifyAttachmentFile,
} from "./files.js";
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
import {
  photoName,
  photoNotFound,
  sheetName,
  sheetNotFound,
  toPhoto,
  toSheet,
} from "./photo-sets.js";
import { FILE_ID, logPoolCorrection, PoolTotalMissing, type AttachmentRow } from "./store.js";

/**
 * Photo-set routes (#6581, docs/decisions/photo-capture.md): a set for a
 * draft, one photo at a time, its contact sheets (#6584), finish and reopen,
 * and the photos and sheets read back.
 * Mounted with the composer-upload route, sharing its intake limit.
 */

const MAX_CREATE_BODY_BYTES = 4 * 1024;
const MAX_SESSION_ID_CHARS = 256;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/u;

interface PhotoSetRoutesDeps {
  brainRoot: string;
  store: AwaitableDraftStore;
  instanceId: string;
  own?: LocalOwnership;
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
  /** Whether the login the request came with is still valid now. */
  principalValid(principal: Principal): boolean;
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

/** The photos a contact sheet says it shows: `?photos=1,2,4`, in number order. */
function photosOf(c: Context): number[] {
  const raw = c.req.query("photos") ?? "";
  const photos = /^[1-9]\d{0,3}(,[1-9]\d{0,3})*$/.test(raw) ? raw.split(",").map(Number) : [];
  if (!photos.length || photos.some((number, index) => index > 0 && number <= photos[index - 1]!))
    throw invalid("Send ?photos= with the numbers the contact sheet shows, in order.");
  return photos;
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
  const { brainRoot, store, own, intake, run } = deps;
  const app = new Hono<AppEnv>();
  // A set's directory and its record change together: one change of a set at a time.
  const locks = createKeyedLock();

  /** Remove the files of sheets a change took out of the record. The next boot removes what this can't. */
  async function dropOldSheets(setId: string): Promise<void> {
    try {
      await store.settled?.();
      await pruneSheets(await attachmentRoot(brainRoot), setId, store.sheets(setId), own);
    } catch (error) {
      deps.log?.emit({
        severityText: "WARN",
        body: "a photo set's old contact sheets could not be removed",
        attributes: {
          "attachment.id": setId,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  /** The recorded sheets of a set whose files no longer match their record. */
  async function brokenSheets(setId: string): Promise<number[]> {
    const root = await attachmentRoot(brainRoot);
    const broken: number[] = [];
    for (const sheet of store.sheets(setId)) {
      const stored_name = sheetName(sheet.number);
      const file = { ...sheet, file_id: setId, stored_name };
      if (!(await verifyAttachmentFile(root, file)).ok) broken.push(sheet.number);
    }
    return broken;
  }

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
        await own?.claim(partial);
        const received = join(partial, "upload");
        const { bytes, sha256 } = await receiveFile(c, declared, received, undefined, own);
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
            await publishInSet(root, setId, photoName(number), received, own);
            return await store.commitPhoto(principalId, setId, photo);
          } catch (error) {
            // Unknown outcomes keep the file: boot gives one without a record its own place.
            if (!(await recorded().catch(() => true)))
              await unlinkInSet(root, setId, photoName(number), own);
            throw error;
          }
        });
        reservationId = undefined;
        return c.json(result.response, result.replay ? 200 : 201);
      } finally {
        intake.inFlight -= 1;
        if (reservationId)
          await Promise.resolve(store.releaseReservation(reservationId)).catch(() => {});
        if (partial) await discard(partial, own).catch(() => {});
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
        await dropOldSheets(setId);
        try {
          const root = await attachmentRoot(brainRoot);
          if (!(await unlinkInSet(root, setId, photoName(number), own)))
            throw new Error("This server didn't make the file.");
        } catch (error) {
          // The record says deleted: the next sweep or boot removes the file, unless it isn't this local server's.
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

  app.put(
    "/attachments/:setId/sheets/:number",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      const number = numberOf(c);
      const photos = photosOf(c);
      const declared = declaredLength(c, PHOTO_SHEET_MAX_BYTES);
      if (intake.inFlight >= SHARE_MAX_CONCURRENT_INTAKE) return c.json({ error: "busy" }, 503);
      intake.inFlight += 1;
      let partial: string | undefined;
      try {
        await deps.waitForBoot();
        await deps.readableRow(setId, principalId);
        const root = await attachmentRoot(brainRoot);
        partial = join(root, `.${crypto.randomUUID()}.partial`);
        await mkdir(partial, { mode: 0o755 });
        await own?.claim(partial);
        const received = join(partial, "upload");
        const { bytes, sha256 } = await receiveFile(
          c,
          declared,
          received,
          PHOTO_SHEET_MAX_BYTES,
          own,
        );
        const pixels = jpegSize(await readFile(received));
        if (!pixels || Math.max(pixels.width, pixels.height) > PHOTO_SHEET_MAX_EDGE)
          throw invalid(
            `A contact sheet is a JPEG image of up to ${PHOTO_SHEET_MAX_EDGE} pixels a side.`,
          );
        const sheet = { number, photos, bytes, sha256, ...pixels };
        return await locks.withLock(setId, async () => {
          await store.replaceSheet(principalId, setId, sheet);
          try {
            await publishInSet(root, setId, sheetName(number), received, own);
            return c.json(await store.commitSheet(principalId, setId, sheet), 201);
          } finally {
            // What this sheet replaced, and its own file when it was not recorded.
            await dropOldSheets(setId);
          }
        });
      } finally {
        intake.inFlight -= 1;
        if (partial) await discard(partial, own).catch(() => {});
      }
    }),
  );

  app.post(
    "/attachments/:setId/finish",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      return locks.withLock(setId, async () => {
        const set = await store.finishPhotoSet(principalId, setId);
        await dropOldSheets(setId);
        return c.json(set);
      });
    }),
  );

  app.post(
    "/attachments/:setId/reopen",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      return locks.withLock(setId, async () => {
        await store.settled?.();
        // Reading the sheets costs more than the answer: only a set that reopens for this caller is read.
        const reopens = store.photoSetReopens(principalId, setId);
        const broken = reopens ? await brokenSheets(setId).catch(() => []) : [];
        const set = await store.reopenPhotoSet(principalId, setId, broken);
        await dropOldSheets(setId);
        return c.json(set);
      });
    }),
  );

  app.get(
    "/attachments/:setId/photos",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      await deps.readableRow(setId, principalId);
      const read = (): PhotoSetPhotosResponse => {
        const set = store.photoSet(setId);
        if (!set) throw attachmentNotFound();
        const photos = store.photos(setId);
        return {
          ...set,
          photos: photos.filter((photo) => !photo.deleted).map(toPhoto),
          deleted: photos.filter((photo) => photo.deleted).map((photo) => photo.number),
          sheets: store.sheets(setId).map(toSheet),
        };
      };
      try {
        return c.json(read());
      } catch (error) {
        if (!(error instanceof PoolTotalMissing)) throw error;
        const corrected = await store.correctPoolTotal();
        if (corrected) logPoolCorrection(deps.log, corrected, "read");
        // The repair waited for the write worker: the set and the login are asked again, as for a new read.
        await deps.readableRow(setId, principalId);
        if (!deps.principalValid(c.get("principal")!)) throw new DraftAuthError();
        return c.json(read());
      }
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
      return servePart(c, setId, photoName(number), photo, photoNotFound(number));
    }),
  );

  app.get(
    "/attachments/:setId/sheets/:number",
    run(async (c, principalId) => {
      const setId = setIdOf(c);
      const number = numberOf(c);
      const row = await deps.readableRow(setId, principalId);
      if (!row.photo_set) throw attachmentNotFound();
      const sheet = store.sheets(setId).find((each) => each.number === number);
      return servePart(c, setId, sheetName(number), sheet, sheetNotFound(number));
    }),
  );

  /** One file of a set as it was stored, or the refusal for one it doesn't have. */
  async function servePart(
    c: Context,
    setId: string,
    name: string,
    file: { bytes: number; sha256: string } | undefined,
    notFound: DraftError,
  ): Promise<Response> {
    if (!file) throw notFound;
    const { bytes, sha256 } = file;
    const read = await readVerified(brainRoot, {
      file_id: setId,
      stored_name: name,
      bytes,
      sha256,
    });
    if (read.ok) return originalResponse(read.bytes, name, "image/jpeg");
    if (read.reason === "missing") throw notFound;
    return originalChanged(c);
  }

  return app;
}
