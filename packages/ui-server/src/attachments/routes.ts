import type { Logger } from "@opentelemetry/api-logs";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import {
  ATTACHMENT_MAX_FILE_BYTES,
  SHARE_MAX_CONCURRENT_INTAKE,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AppEnv } from "../app-env.js";
import { DraftAuthError, DraftError, type AwaitableDraftStore } from "../drafts/store.js";
import type { LocalOwnership } from "../local/ownership.js";
import { sanitizeFileName } from "../share/staging.js";
import { detectKind } from "./detect.js";
import { attachmentRoot, discard, readVerified } from "./files.js";
import {
  attachmentNotFound,
  declaredLength,
  DRAFT_ID,
  idempotencyKeyOf,
  invalid,
  originalChanged,
  originalResponse,
  PlaceTaken,
  receiveFile,
} from "./http.js";
import { createPhotoSetRoutes } from "./photo-routes.js";
import { attachmentPath, FILE_ID, type AttachmentRow, type NewAttachment } from "./store.js";

/**
 * The neutral composer-upload route and its read-back (#3153,
 * docs/plans/chat-attachments.md §6.1 and §6.5). Mounted behind the auth
 * guard. The upload creates no inbox item, queue job or triage; `/share` and
 * `/track-upload` keep their behavior. Each store call re-resolves the
 * principal inside its own transaction.
 */

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,60}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,60}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/gu;
const FORMAT = /\p{Cf}/gu;
const MAX_NAME_HEADER_BYTES = 1_024;
const MAX_INCOMING_NAME_BYTES = 100;
/** Headers that try to claim authority an upload never has. */
const AUTHORITY = new Set([
  "trust",
  "trustclass",
  "source",
  "profile",
  "profileid",
  "principal",
  "principalid",
  "allowedtools",
  "targetpath",
  "enforceallowedtools",
  "nograntsurface",
  "capability",
  "capabilities",
  "path",
  "fileid",
  "owner",
  "draftowner",
  "kind",
  "reader",
]);

/** A file the track parser recognised but whose name does not say so gets the track extension. */
const TRACK_EXT = {
  gpx: "application/gpx+xml",
  kml: "application/vnd.google-earth.kml+xml",
  geojson: "application/geo+json",
} as const;

function truncateBytes(value: string, max: number): string {
  let out = "";
  let size = 0;
  for (const char of value) {
    const n = Buffer.byteLength(char);
    if (size + n > max) break;
    out += char;
    size += n;
  }
  return out;
}

function nameHint(c: Context): string {
  const raw = c.req.header("x-file-name");
  if (raw === undefined) return "";
  if (Buffer.byteLength(raw) > MAX_NAME_HEADER_BYTES) throw invalid("X-File-Name is too long.");
  try {
    return decodeURIComponent(raw);
  } catch {
    throw invalid("X-File-Name must be percent-encoded UTF-8.");
  }
}

function mediaHint(c: Context): string {
  const bare = (c.req.header("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
  return MEDIA_TYPE.test(bare) ? bare : "application/octet-stream";
}

interface AttachmentRoutesDeps {
  brainRoot: string;
  store: AwaitableDraftStore;
  /** This server process, for reservations. */
  instanceId: string;
  /** What this server made, in local mode: it removes and replaces nothing else (#3138). */
  own?: LocalOwnership;
  /** Settles after this instance's startup reconciliation and initial sweep. */
  waitForBoot(): Promise<unknown>;
  /**
   * Whether `principalId` may read original `fileId` back (#5948): its uploader's account, or one that may act on a
   * chat whose sent message names it (`attachmentReadableBy`). False, and a read that throws, answer as an unknown id.
   */
  readable(fileId: string, principalId: string): boolean;
  log?: Logger;
}

export function createAttachmentRoutes(deps: AttachmentRoutesDeps): Hono<AppEnv> {
  const { brainRoot, store, own } = deps;
  const app = new Hono<AppEnv>();
  const intake = { inFlight: 0 };

  const run =
    (handler: (c: Context<AppEnv>, principalId: string) => Promise<Response>) =>
    async (c: Context<AppEnv>) => {
      const principal = c.get("principal");
      let response: Response;
      try {
        if (!principal) throw new DraftAuthError();
        response = await handler(c, principal.id);
      } catch (error) {
        if (error instanceof DraftError) response = c.json(error.body, error.status);
        else if (error instanceof DraftAuthError)
          response = c.json({ error: "Authentication required", authRequired: true }, 401);
        else if (error instanceof PlaceTaken) response = originalChanged(c, error.message);
        else throw error;
      }
      response.headers.set("Cache-Control", "no-store");
      return response;
    };

  app.post(
    "/drafts/:draftId/files",
    run(async (c, principalId) => {
      const draftId = c.req.param("draftId") ?? "";
      if (!DRAFT_ID.test(draftId)) throw invalid("The draft id is malformed.");
      const idempotencyKey = idempotencyKeyOf(c);
      for (const header of Object.keys(c.req.header())) {
        const lower = header.toLowerCase();
        if (
          lower.startsWith("x-") &&
          lower !== "x-file-name" &&
          AUTHORITY.has(lower.slice(2).replace(/[_-]/g, ""))
        ) {
          throw invalid("An upload cannot claim authority, a path or a kind.");
        }
      }
      const name = nameHint(c);
      const media = mediaHint(c);
      const declared = declaredLength(c);
      if (intake.inFlight >= SHARE_MAX_CONCURRENT_INTAKE) return c.json({ error: "busy" }, 503);
      intake.inFlight += 1;
      let reservationId: string | undefined;
      let committed = false;
      const fileId = crypto.randomUUID();
      let root: string | undefined;
      const partialDir = () => join(root!, `.${fileId}.partial`);
      const finalDir = () => join(root!, fileId);
      try {
        // Boot removes abandoned partials and compares disk with the store.
        // Count waiting requests against the intake limit, but keep both untouched.
        await deps.waitForBoot();
        ({ reservationId } = await store.reserveAttachment(principalId, draftId, {
          bytes: declared ?? ATTACHMENT_MAX_FILE_BYTES,
          instanceId: deps.instanceId,
        }));
        root = await attachmentRoot(brainRoot);
        await mkdir(partialDir(), { mode: 0o755 });
        await own?.claim(partialDir());
        const temp = join(partialDir(), "upload");
        const { bytes: size, sha256 } = await receiveFile(c, declared, temp, undefined, own);
        // Detection reads the stored bytes back, bounded by the cap above.
        const bytes = await readFile(temp);
        const incoming = truncateBytes(
          name.replace(CONTROL, "").replace(FORMAT, ""),
          MAX_INCOMING_NAME_BYTES,
        );
        let storedName = sanitizeFileName(name || "file", media);
        const provisional = detectKind(bytes, {
          name: storedName,
          mediaType: media,
          path: attachmentPath(fileId, storedName),
        });
        if (
          provisional.kind === "track" &&
          (!/\.[a-z0-9]{1,8}$/i.test(storedName) ||
            /\.(?:bin|dat|tmp|xml|json|txt)$/i.test(storedName))
        ) {
          storedName = sanitizeFileName(
            storedName.replace(/\.[a-z0-9]{1,8}$/i, ""),
            TRACK_EXT[provisional.track!.format],
          );
        }
        const path = attachmentPath(fileId, storedName);
        // Re-run on the final path so a track's summary names where it lives.
        const detected =
          provisional.kind === "track"
            ? detectKind(bytes, { name: storedName, mediaType: media, path })
            : provisional;
        const mediaType = detected.mediaType ?? media;
        const track = detected.track
          ? {
              name: storedName,
              path,
              mediaType,
              bytes: size,
              sha256,
              ...(incoming ? { incomingName: incoming } : {}),
              ...detected.track.meta,
            }
          : null;
        await rename(temp, join(partialDir(), storedName));
        await chmod(join(partialDir(), storedName), 0o444);
        // The original becomes visible here, whole, in one operation.
        await rename(partialDir(), finalDir());
        await own?.claim(finalDir());
        await own?.claim(join(finalDir(), storedName));
        const file: NewAttachment = {
          fileId,
          sha256,
          bytes: size,
          storedName,
          incomingName: incoming || null,
          mediaType,
          kind: detected.kind,
          reader: detected.reader,
          trackRejected: detected.trackRejected === true,
          track,
        };
        const fingerprint = createHash("sha256")
          .update(JSON.stringify([draftId, name, media]))
          .update(sha256)
          .digest("hex");
        const result = await store.commitAttachment(principalId, draftId, {
          reservationId,
          idempotencyKey,
          fingerprint,
          file,
        });
        reservationId = undefined;
        committed = !result.replay;
        return c.json(result.file, result.replay ? 200 : 201);
      } finally {
        intake.inFlight -= 1;
        if (reservationId)
          await Promise.resolve(store.releaseReservation(reservationId)).catch(() => {});
        if (root && !committed) {
          await discard(partialDir(), own).catch(() => {});
          await discard(finalDir(), own).catch(() => {});
        }
      }
    }),
  );

  /** Whether the caller may read `fileId`, with a read that throws refusing it. */
  const readable = (fileId: string, principalId: string) => {
    try {
      return deps.readable(fileId, principalId);
    } catch {
      return false;
    }
  };

  /** The stored original the caller may read. Anyone else is told what an unknown id is told. */
  const readableRow = async (fileId: string, principalId: string): Promise<AttachmentRow> => {
    if (!FILE_ID.test(fileId)) throw attachmentNotFound();
    await store.settled?.();
    const row = store.attachments([fileId]).get(fileId);
    // A live reference keeps an original; an unreferenced file reads as absent.
    if (!row || row.state !== "stored" || !store.attachmentReferenced(fileId))
      throw attachmentNotFound();
    // Only its uploader's account, or one that may act on a chat naming it, reads it; anyone else is told it is
    // unknown, before a byte is read or its digest is checked (#5948).
    if (!readable(fileId, principalId)) throw attachmentNotFound();
    return row;
  };

  app.get(
    "/attachments/:fileId",
    run(async (c, principalId) => {
      const row = await readableRow(c.req.param("fileId") ?? "", principalId);
      // A photo set has no bytes of its own: its photos are read one by one.
      if (row.photo_set) throw attachmentNotFound();
      const read = await readVerified(brainRoot, row);
      if (!read.ok) {
        if (read.reason === "missing") throw attachmentNotFound();
        return originalChanged(c);
      }
      const preview = row.kind === "image" && row.reader === "image";
      return originalResponse(read.bytes, row.stored_name, preview ? row.media_type : null);
    }),
  );

  app.route(
    "/",
    createPhotoSetRoutes({
      brainRoot,
      store,
      instanceId: deps.instanceId,
      ...(own ? { own } : {}),
      waitForBoot: deps.waitForBoot,
      ...(deps.log ? { log: deps.log } : {}),
      intake,
      run,
      readableRow,
    }),
  );

  return app;
}
