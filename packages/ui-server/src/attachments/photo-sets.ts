import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import {
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_UNBOUND_TTL_MS,
  PHOTO_SET_INLINE_PHOTOS,
  PHOTO_SET_MAX_BYTES,
  type AttachmentFile,
  type DraftRef,
  type PhotoSetClosedReason,
  type PhotoSetPhoto,
  type PhotoSetPhotoResponse,
  type PhotoSetResponse,
  type PhotoSetSheet,
  type PhotoSetSheetResponse,
  type PhotoSetSpace,
} from "@schlessera/brain-ui-sdk/protocol";
import { DraftError } from "../drafts/errors.js";
import { attachmentNotFound, keyReused } from "./http.js";
import {
  addRef,
  attachmentUploadedBy,
  draftEnvelope,
  insertAttachment,
  PHOTO_SET_NAME,
  poolCharged,
  readAttachment,
  readAttachments,
  toAttachmentFile,
  type AttachmentRow,
} from "./store.js";

/**
 * Photo sets (#6581, docs/decisions/photo-capture.md): many photos stored as
 * one attachment. The set is one `attachment_files` row, so references, pool
 * accounting, handoff and cleanup need nothing of their own; `photo_sets`,
 * `photo_set_photos` and `photo_set_sheets` hold what only a set has.
 *
 * A set is bound to its draft in the transaction that stores its first photo.
 * From then on it is an attachment of a saved draft, which the one-hour cleanup
 * of unbound uploads never touches.
 *
 * Contact sheets (#6584) are pictures the client makes of the photos. A sheet is
 * recorded only while every photo it shows is stored: deleting a photo takes the
 * sheets that show it out of the record in the same transaction. Finishing keeps
 * the sheets only when together they show every photo. So a finished set never
 * has a sheet with a deleted photo, wherever the host stops. A sheet's file that
 * has no record is a leftover and is removed.
 */

/** One row of `photo_set_photos`. A deleted photo keeps its number and its key. */
interface PhotoRow {
  number: number;
  idempotency_key: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  captured_at: number | null;
  deleted: 0 | 1;
}

/** One row of `photo_set_sheets`, with its photos as numbers. */
interface SheetRow {
  number: number;
  photos: number[];
  bytes: number;
  sha256: string;
  width: number;
  height: number;
}

/** What the route hands over once a photo's bytes are published. */
interface NewPhoto {
  reservationId: string;
  number: number;
  idempotencyKey: string;
  bytes: number;
  sha256: string;
  width: number;
  height: number;
  capturedAt: number | null;
}

/** A photo found in a set directory that has no record, for adoption at boot. */
export type FoundPhoto = Pick<PhotoRow, "number" | "bytes" | "sha256" | "width" | "height">;

export interface PhotoSetStore {
  /** The draft's set: the one it lists, the caller's own that holds no photo yet, or a new one. */
  createPhotoSet(
    principalId: string,
    draftId: string,
    input: { sessionId: string | null },
  ): { set: PhotoSetResponse; created: boolean };
  /** Check one photo and reserve pool room for it, or find the one its key stored before. */
  reservePhoto(
    principalId: string,
    setId: string,
    input: {
      number: number;
      idempotencyKey: string;
      /** The declared length; null when the request declared none. */
      bytes: number | null;
      instanceId: string;
    },
  ): { reservationId: string } | { stored: { sha256: string; response: PhotoSetPhotoResponse } };
  /** Record a published photo against its reservation, or find the one its key stored before. */
  commitPhoto(
    principalId: string,
    setId: string,
    photo: NewPhoto,
  ): { response: PhotoSetPhotoResponse; replay: boolean };
  /** Delete one photo, and the record of the sheets that show it. Its number stays used. Deleting it again succeeds. */
  deletePhoto(principalId: string, setId: string, number: number): PhotoSetResponse;
  /**
   * Check a contact sheet of an open set and take out of the record what it replaces: the sheet of its number and
   * every sheet that shows one of its photos. Run before its file is published, so no record names other bytes.
   */
  replaceSheet(
    principalId: string,
    setId: string,
    sheet: Pick<SheetRow, "number" | "photos" | "bytes">,
  ): void;
  /** Record a published contact sheet, if the host still has room for it. */
  commitSheet(principalId: string, setId: string, sheet: SheetRow): PhotoSetSheetResponse;
  /** Close the set. It keeps its contact sheets only when they show every photo. */
  finishPhotoSet(principalId: string, setId: string): PhotoSetResponse;
  /**
   * Open a finished set of a live draft again, moving that draft one revision on. `broken` names the contact sheets
   * whose files no longer match: they leave the record, so finishing again takes new ones.
   */
  reopenPhotoSet(principalId: string, setId: string, broken?: readonly number[]): PhotoSetResponse;
  /** Read side: whether reopening changes the set. Refuses a caller and a set exactly as `reopenPhotoSet` does. */
  photoSetReopens(principalId: string, setId: string): boolean;
  /** Read side: the set as its routes answer it, or null when no stored set has this id. */
  photoSet(setId: string): PhotoSetResponse | null;
  /** Read side: every photo ever stored in a set, deleted ones included, in number order. */
  photos(setId: string): PhotoRow[];
  /** Read side: the recorded contact sheets of a set, in number order. */
  sheets(setId: string): SheetRow[];
}

/** The draft store's own checks and limits, on its connection and inside its transaction. */
interface PhotoSetHost {
  db: Database;
  now(): number;
  limits: { maxFiles: number; maxDrafts: number; maxTotalBytes: number; poolBytes: number };
  authorize(principalId: string): void;
  /** The draft, or null when none is stored. Refuses a deleted one and one of a deleted chat. */
  liveDraft(draftId: string): {
    revision: number;
    session_id: string | null;
    attachment_ids: string;
    file_ids: string;
  } | null;
  refuseRetired(sessionId: string | null): void;
  draftStorageBytes(): number;
  poolFull(): DraftError;
}

/** `photo-007.jpg`. */
export function photoName(number: number): string {
  return `photo-${String(number).padStart(3, "0")}.jpg`;
}

/** The number a photo's file name carries, or null for any other name. */
export function photoNumber(name: string): number | null {
  const number = Number(/^photo-(\d{3,4})\.jpg$/.exec(name)?.[1] ?? 0);
  return number > 0 && photoName(number) === name ? number : null;
}

/** `sheet-001.jpg`. */
export function sheetName(number: number): string {
  return `sheet-${String(number).padStart(3, "0")}.jpg`;
}

/** The number a contact sheet's file name carries, or null for any other name. */
export function sheetNumber(name: string): number | null {
  const number = Number(/^sheet-(\d{3,4})\.jpg$/.exec(name)?.[1] ?? 0);
  return number > 0 && sheetName(number) === name ? number : null;
}

export function toSheet(row: SheetRow): PhotoSetSheet {
  return { ...row, name: sheetName(row.number) };
}

export function toPhoto(row: PhotoRow): PhotoSetPhoto {
  return {
    number: row.number,
    name: photoName(row.number),
    bytes: row.bytes,
    sha256: row.sha256,
    width: row.width,
    height: row.height,
    capturedAt: row.captured_at,
  };
}

/** Runs of numbers one message's entry lists before it only counts the numbers after them. */
const LISTED_RUNS = 20;

/** "3, 7-9", "none", or the first ${LISTED_RUNS} runs and how many numbers follow: the text never grows with the set. */
export function numberRuns(numbers: readonly number[]): string {
  const runs: [first: number, last: number][] = [];
  for (const number of numbers) {
    const run = runs.at(-1);
    if (run && run[1] === number - 1) run[1] = number;
    else runs.push([number, number]);
  }
  const rest = runs.slice(LISTED_RUNS).reduce((n, [first, last]) => n + last - first + 1, 0);
  const listed = runs
    .slice(0, LISTED_RUNS)
    .map(([first, last]) => (first === last ? String(first) : `${first}-${last}`));
  return (rest ? [...listed, `and ${rest} more`] : listed).join(", ") || "none";
}

/** The numbers up to the highest one used that have no photo now, deleted or never stored. */
export function missingNumbers(photos: readonly Pick<PhotoRow, "number" | "deleted">[]): number[] {
  const stored = new Set(photos.filter((photo) => !photo.deleted).map((photo) => photo.number));
  const last = photos.at(-1)?.number ?? 0;
  return Array.from({ length: last }, (_, index) => index + 1).filter((n) => !stored.has(n));
}

/** The bytes one message's attachments share: a photo set has a limit of its own. */
export function envelopeBytes(files: readonly Pick<AttachmentFile, "kind" | "bytes">[]): number {
  return files.reduce((sum, file) => sum + (file.kind === "photo-set" ? 0 : file.bytes), 0);
}

export function photoNotFound(number: number): DraftError {
  return new DraftError(404, {
    error: "PHOTO_NOT_FOUND",
    message: `This photo set has no photo ${number}.`,
    number,
  });
}

export function sheetNotFound(number: number): DraftError {
  return new DraftError(404, {
    error: "PHOTO_SHEET_NOT_FOUND",
    message: `This photo set has no contact sheet ${number}.`,
    number,
  });
}

const CLOSED: Record<PhotoSetClosedReason, string> = {
  finished: "This photo set is finished. Reopen it to change it.",
  held: "A message that isn't sent yet holds this photo set. Take the message back to change it.",
  sent: "This photo set was sent. A sent set never changes.",
  removed: "This photo set is no longer part of its draft.",
};

function readPhotos(db: Database, setId: string): PhotoRow[] {
  return db
    .query(
      "SELECT number, idempotency_key, bytes, sha256, width, height, captured_at, deleted FROM photo_set_photos WHERE file_id = ? ORDER BY number",
    )
    .all(setId) as PhotoRow[];
}

function readSheets(db: Database, setId: string): SheetRow[] {
  const rows = db
    .query(
      "SELECT number, photos, bytes, sha256, width, height FROM photo_set_sheets WHERE file_id = ? ORDER BY number",
    )
    .all(setId) as (Omit<SheetRow, "photos"> & { photos: string })[];
  return rows.map((row) => ({ ...row, photos: JSON.parse(row.photos) as number[] }));
}

/** Take sheets out of a set's record. */
function forgetSheets(db: Database, setId: string, which: (sheet: SheetRow) => boolean): void {
  for (const { number } of readSheets(db, setId).filter(which))
    db.query("DELETE FROM photo_set_sheets WHERE file_id = ? AND number = ?").run(setId, number);
}

const storedPhotos = (db: Database, setId: string) =>
  readPhotos(db, setId).filter((photo) => !photo.deleted);

const bytesOf = (files: readonly { bytes: number }[]) =>
  files.reduce((sum, file) => sum + file.bytes, 0);

/**
 * Whether the sheets are a whole overview of the photos: numbered from 1, showing every photo once and in order,
 * as many on each as on the first and no more on the last.
 */
function showEveryPhoto(sheets: readonly SheetRow[], photos: readonly PhotoRow[]): boolean {
  return (
    photos.length > PHOTO_SET_INLINE_PHOTOS &&
    sheets.every(
      ({ number, photos: shown }, index) =>
        number === index + 1 &&
        (index < sheets.length - 1
          ? shown.length === sheets[0]!.photos.length
          : shown.length <= sheets[0]!.photos.length),
    ) &&
    sheets.flatMap((sheet) => sheet.photos).join() === photos.map((photo) => photo.number).join()
  );
}

/**
 * Write the set's size and digest from its stored photos and sheets. The pool,
 * the draft storage and every listing read them from the set's own row, so each
 * change of a set's content ends here, in the same transaction.
 */
function recount(db: Database, setId: string): void {
  const stored = storedPhotos(db, setId);
  const sheets = readSheets(db, setId);
  const digest = createHash("sha256");
  for (const photo of stored) digest.update(`${photo.number}:${photo.sha256}\n`);
  for (const sheet of sheets)
    digest.update(`sheet ${sheet.number}:${sheet.sha256}:${sheet.photos.join()}\n`);
  db.query("UPDATE attachment_files SET bytes = ?, sha256 = ? WHERE file_id = ?").run(
    bytesOf(stored) + bytesOf(sheets),
    digest.digest("hex"),
    setId,
  );
}

function insertSet(
  db: Database,
  set: { fileId: string; draftId: string; state: "open" | "finished"; sessionId: string | null },
  principalId: string,
  at: number,
): void {
  insertAttachment(
    db,
    set.draftId,
    {
      fileId: set.fileId,
      sha256: "",
      bytes: 0,
      storedName: PHOTO_SET_NAME,
      incomingName: null,
      mediaType: "image/jpeg",
      kind: "photo-set",
      reader: "none",
      trackRejected: false,
      track: null,
    },
    principalId,
    at,
  );
  db.query("INSERT INTO photo_sets (file_id, state, session_id) VALUES (?, ?, ?)").run(
    set.fileId,
    set.state,
    set.sessionId,
  );
  recount(db, set.fileId);
}

function insertPhoto(
  db: Database,
  setId: string,
  photo: Omit<NewPhoto, "reservationId">,
  at: number,
): void {
  db.query(
    `INSERT INTO photo_set_photos (file_id, number, idempotency_key, bytes, sha256, width, height, captured_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    setId,
    photo.number,
    photo.idempotencyKey,
    photo.bytes,
    photo.sha256,
    photo.width,
    photo.height,
    photo.capturedAt,
    at,
  );
}

/** Boot: record a set directory that has no record, finished, with the photos found in it. */
export function insertFoundSet(
  db: Database,
  setId: string,
  found: readonly FoundPhoto[],
  at: number,
): void {
  insertSet(db, { fileId: setId, draftId: "", state: "finished", sessionId: null }, "host", at);
  for (const photo of found)
    insertPhoto(
      db,
      setId,
      { ...photo, idempotencyKey: `found-${photo.number}`, capturedAt: null },
      at,
    );
  recount(db, setId);
}

export function createPhotoSetStore(host: PhotoSetHost): PhotoSetStore {
  const { db, limits } = host;
  const hasRef = (setId: string, owner: "draft" | "outgoing" | "message") =>
    db
      .query("SELECT 1 FROM attachment_refs WHERE file_id = ? AND owner = ? LIMIT 1")
      .get(setId, owner) !== null;

  /** Why the set takes no photo now, or null. A reference that keeps its content fixed answers first. */
  function closed(set: AttachmentRow): PhotoSetClosedReason | null {
    if (hasRef(set.file_id, "message")) return "sent";
    if (hasRef(set.file_id, "outgoing")) return "held";
    if (set.ever_referenced && !hasRef(set.file_id, "draft")) return "removed";
    return set.photo_set!.state === "finished" ? "finished" : null;
  }

  function closedError(reason: PhotoSetClosedReason): DraftError {
    return new DraftError(409, { error: "PHOTO_SET_CLOSED", message: CLOSED[reason], reason });
  }

  /** Refuse a change of a set that takes none, and of one whose draft or chat is deleted. */
  function requireOpen(set: AttachmentRow): void {
    const reason = closed(set);
    if (reason) throw closedError(reason);
    host.liveDraft(set.draft_id);
  }

  /** The caller's own stored set. Anyone else is told what an unknown id is told. */
  function ownSet(principalId: string, setId: string): AttachmentRow {
    host.authorize(principalId);
    const set = readAttachment(db, setId);
    if (!set?.photo_set || set.state !== "stored" || !attachmentUploadedBy(db, setId, principalId))
      throw attachmentNotFound();
    return set;
  }

  /** The caller's own set when reopening it is allowed, and whether it is finished, so that reopening changes it. */
  function reopening(
    principalId: string,
    setId: string,
  ): { set: AttachmentRow; finished: boolean } {
    const set = ownSet(principalId, setId);
    const reason = closed(set);
    if (reason && reason !== "finished") throw closedError(reason);
    host.liveDraft(set.draft_id);
    return { set, finished: reason === "finished" };
  }

  function space(set: AttachmentRow): PhotoSetSpace {
    const rooms: PhotoSetSpace[] = [
      {
        bytes: PHOTO_SET_MAX_BYTES - bytesOf(storedPhotos(db, set.file_id)),
        bound: "photoSet",
      },
      { bytes: limits.maxTotalBytes - host.draftStorageBytes(), bound: "total" },
      { bytes: limits.poolBytes - poolCharged(db), bound: "pool" },
    ];
    const least = rooms.reduce((a, b) => (b.bytes < a.bytes ? b : a));
    return { ...least, bytes: Math.max(least.bytes, 0) };
  }

  function answer(setId: string): PhotoSetResponse {
    const set = readAttachment(db, setId)!;
    const draft = db
      .query(
        `SELECT d.draft_id AS draftId, d.revision FROM session_drafts d JOIN attachment_refs r ON r.owner_id = d.draft_id
         WHERE r.file_id = ? AND r.owner = 'draft' AND d.deleted_at IS NULL`,
      )
      .get(setId) as DraftRef | null;
    return {
      file: toAttachmentFile(set),
      draft,
      space: closed(set) === null ? space(set) : null,
    };
  }

  function answerPhoto(setId: string, photo: PhotoRow): PhotoSetPhotoResponse {
    return { ...answer(setId), photo: toPhoto(photo) };
  }

  /** Move the draft that lists the set one revision on. */
  function advanceDraft(draftId: string, principalId: string, at: number): void {
    db.query(
      "UPDATE session_drafts SET revision = revision + 1, updated_at = ?, updated_by = ? WHERE draft_id = ?",
    ).run(at, principalId, draftId);
  }

  /**
   * Refuse a set the draft has no place for: it takes one, and is one of its attachments. A draft that is not
   * stored yet would be created for `sessionId`, so a deleted chat has no place either.
   */
  function checkPlace(draftId: string, sessionId: string | null, at: number): void {
    const draft = host.liveDraft(draftId);
    if (!draft) host.refuseRetired(sessionId);
    const listed = draft ? (JSON.parse(draft.file_ids) as string[]) : [];
    for (const file of readAttachments(db, listed).values())
      if (file.kind === "photo-set" && file.state === "stored")
        throw new DraftError(400, {
          error: "ATTACHMENT_INVALID",
          message: "This draft already has a photo set.",
        });
    const images = draft ? (JSON.parse(draft.attachment_ids) as string[]).length : 0;
    if (Math.max(draftEnvelope(db, draftId, at).count, listed.length) + images >= limits.maxFiles)
      throw new DraftError(413, {
        error: "ATTACHMENT_TOO_LARGE",
        message: `Up to ${limits.maxFiles} attachments per message.`,
        limit: limits.maxFiles,
        bound: "draftCount",
      });
    if (draft) return;
    const live = db
      .query("SELECT COUNT(*) AS n FROM session_drafts WHERE deleted_at IS NULL")
      .get() as { n: number };
    if (live.n >= limits.maxDrafts)
      throw new DraftError(507, {
        error: "DRAFT_CAPACITY",
        message: "This host holds the most drafts it keeps.",
        limit: limits.maxDrafts,
        bound: "drafts",
      });
  }

  /** Bind the set to its draft at the draft's next revision, creating a draft that is not stored yet. */
  function bindToDraft(set: AttachmentRow, principalId: string, at: number): void {
    const draft = host.liveDraft(set.draft_id);
    if (draft) {
      const listed = JSON.parse(draft.file_ids) as string[];
      db.query("UPDATE session_drafts SET file_ids = ? WHERE draft_id = ?").run(
        JSON.stringify([...listed, set.file_id]),
        set.draft_id,
      );
      advanceDraft(set.draft_id, principalId, at);
    } else {
      db.query(
        `INSERT INTO session_drafts (draft_id, session_id, revision, text, attachment_ids, file_ids, outgoing_snapshots, size_bytes, created_at, created_by, updated_at, updated_by)
         VALUES (?, ?, 1, '', '[]', ?, '[]', 0, ?, ?, ?, ?)`,
      ).run(
        set.draft_id,
        set.photo_set!.session_id,
        JSON.stringify([set.file_id]),
        at,
        principalId,
        at,
        principalId,
      );
    }
    addRef(db, set.file_id, "draft", set.draft_id, at);
  }

  /**
   * Admit one photo, or return the one its key stored before. Run when the
   * upload starts and again when it is recorded, so a photo that cannot be
   * stored is refused before its bytes are sent and nothing passes in between.
   */
  function admit(
    set: AttachmentRow,
    photo: { number: number; idempotencyKey: string; bytes: number },
    reserve: number,
    at: number,
  ): PhotoRow | null {
    const photos = readPhotos(db, set.file_id);
    const earlier = photos.find((row) => row.idempotency_key === photo.idempotencyKey);
    if (earlier) {
      if (earlier.number !== photo.number) throw keyReused();
      if (earlier.deleted)
        throw new DraftError(410, {
          error: "PHOTO_DELETED",
          message: `Photo ${earlier.number} was stored and then deleted.`,
          number: earlier.number,
        });
      return earlier;
    }
    requireOpen(set);
    if (photos.some((row) => row.number === photo.number))
      throw new DraftError(409, {
        error: "PHOTO_NUMBER_TAKEN",
        message: `Another photo of this set has number ${photo.number}.`,
        lastNumber: set.photo_set!.last_number,
      });
    if (!set.ever_referenced) checkPlace(set.draft_id, set.photo_set!.session_id, at);
    // Photos alone: a full set still has its contact sheets made.
    if (bytesOf(photos.filter((row) => !row.deleted)) + photo.bytes > PHOTO_SET_MAX_BYTES)
      throw new DraftError(413, {
        error: "PHOTO_SET_FULL",
        message: "This photo set is full. Its stored photos stay.",
        limit: PHOTO_SET_MAX_BYTES,
        bound: "photoSet",
      });
    checkRoom(photo.bytes, reserve);
    return null;
  }

  /** Refuse bytes the host's draft storage or its attachment pool has no room for. */
  function checkRoom(bytes: number, reserve: number): void {
    if (host.draftStorageBytes() + bytes > limits.maxTotalBytes)
      throw new DraftError(507, {
        error: "DRAFT_CAPACITY",
        message: "This host's draft storage is full.",
        limit: limits.maxTotalBytes,
        bound: "total",
      });
    if (poolCharged(db) + reserve > limits.poolBytes) throw host.poolFull();
  }

  /** Whether `sheet` takes the place of `other`: it has its number, or shows a photo it shows. */
  const replaces = (sheet: Pick<SheetRow, "number" | "photos">) => (other: SheetRow) =>
    other.number === sheet.number || other.photos.some((number) => sheet.photos.includes(number));

  /**
   * Take what this sheet replaces out of the record, or refuse the sheet. Run before its file is published and again
   * when it is recorded: in between, another set can take the room.
   */
  function admitSheet(
    principalId: string,
    setId: string,
    sheet: Pick<SheetRow, "number" | "photos" | "bytes">,
  ): void {
    requireOpen(ownSet(principalId, setId));
    const stored = new Set(storedPhotos(db, setId).map((photo) => photo.number));
    const gone = sheet.photos.find((number) => !stored.has(number));
    if (gone !== undefined)
      throw new DraftError(409, {
        error: "PHOTO_SHEET_STALE",
        message: `The contact sheet shows photo ${gone}, which this set doesn't have.`,
        number: gone,
      });
    forgetSheets(db, setId, replaces(sheet));
    recount(db, setId);
    checkRoom(sheet.bytes, sheet.bytes);
  }

  return {
    createPhotoSet(principalId, draftId, input) {
      return db
        .transaction(() => {
          const at = host.now();
          host.authorize(principalId);
          const draft = host.liveDraft(draftId);
          for (const id of draft ? (JSON.parse(draft.file_ids) as string[]) : []) {
            const listed = readAttachment(db, id);
            if (
              listed?.photo_set &&
              listed.state === "stored" &&
              attachmentUploadedBy(db, id, principalId)
            )
              return { set: answer(id), created: false };
          }
          checkPlace(draftId, input.sessionId, at);
          const waiting = db
            .query(
              `SELECT file_id FROM attachment_files WHERE draft_id = ? AND kind = 'photo-set' AND state = 'stored'
                 AND ever_referenced = 0 AND created_at >= ?`,
            )
            .all(draftId, at - ATTACHMENT_UNBOUND_TTL_MS) as { file_id: string }[];
          const own = waiting.find((row) => attachmentUploadedBy(db, row.file_id, principalId));
          if (own) {
            // It holds no photo: its first one joins the session this request names, within a whole hour.
            db.query("UPDATE attachment_files SET created_at = ? WHERE file_id = ?").run(
              at,
              own.file_id,
            );
            db.query("UPDATE photo_sets SET session_id = ? WHERE file_id = ?").run(
              input.sessionId,
              own.file_id,
            );
            return { set: answer(own.file_id), created: false };
          }
          const fileId = crypto.randomUUID();
          insertSet(
            db,
            { fileId, draftId, state: "open", sessionId: input.sessionId },
            principalId,
            at,
          );
          return { set: answer(fileId), created: true };
        })
        .immediate();
    },

    reservePhoto(principalId, setId, input) {
      return db
        .transaction(() => {
          const at = host.now();
          const set = ownSet(principalId, setId);
          // Without a declared length the pool holds room for the largest photo; the other limits wait for its size.
          const reserve = input.bytes ?? ATTACHMENT_MAX_FILE_BYTES;
          const stored = admit(set, { ...input, bytes: input.bytes ?? 1 }, reserve, at);
          if (stored)
            return { stored: { sha256: stored.sha256, response: answerPhoto(setId, stored) } };
          const reservationId = crypto.randomUUID();
          db.query(
            "INSERT INTO attachment_reservations (reservation_id, bytes, instance_id, draft_id, created_at) VALUES (?, ?, ?, ?, ?)",
          ).run(reservationId, reserve, input.instanceId, set.draft_id, at);
          return { reservationId };
        })
        .immediate();
    },

    commitPhoto(principalId, setId, photo) {
      return db
        .transaction(() => {
          const at = host.now();
          const set = ownSet(principalId, setId);
          // Its own size replaces the reservation. A refusal rolls this back, and the route releases it.
          const reservation = db
            .query("DELETE FROM attachment_reservations WHERE reservation_id = ? RETURNING bytes")
            .get(photo.reservationId) as { bytes: number } | null;
          const stored = admit(set, photo, photo.bytes, at);
          if (stored) {
            if (stored.sha256 !== photo.sha256) throw keyReused();
            return { response: answerPhoto(setId, stored), replay: true };
          }
          if (!reservation)
            throw new DraftError(400, {
              error: "ATTACHMENT_INVALID",
              message: "The upload's reservation is gone; upload it again.",
            });
          insertPhoto(db, setId, photo, at);
          recount(db, setId);
          if (!set.ever_referenced) bindToDraft(set, principalId, at);
          const row = readPhotos(db, setId).find((each) => each.number === photo.number)!;
          return { response: answerPhoto(setId, row), replay: false };
        })
        .immediate();
    },

    deletePhoto(principalId, setId, number) {
      return db
        .transaction(() => {
          const set = ownSet(principalId, setId);
          const photo = readPhotos(db, setId).find((row) => row.number === number);
          if (!photo) throw photoNotFound(number);
          if (!photo.deleted) {
            requireOpen(set);
            db.query(
              "UPDATE photo_set_photos SET deleted = 1 WHERE file_id = ? AND number = ?",
            ).run(setId, number);
            forgetSheets(db, setId, (sheet) => sheet.photos.includes(number));
            recount(db, setId);
          }
          return answer(setId);
        })
        .immediate();
    },

    replaceSheet(principalId, setId, sheet) {
      db.transaction(() => admitSheet(principalId, setId, sheet)).immediate();
    },

    commitSheet(principalId, setId, sheet) {
      return db
        .transaction(() => {
          admitSheet(principalId, setId, sheet);
          db.query(
            `INSERT INTO photo_set_sheets (file_id, number, photos, bytes, sha256, width, height, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            setId,
            sheet.number,
            JSON.stringify(sheet.photos),
            sheet.bytes,
            sheet.sha256,
            sheet.width,
            sheet.height,
            host.now(),
          );
          recount(db, setId);
          return { ...answer(setId), sheet: toSheet(sheet) };
        })
        .immediate();
    },

    finishPhotoSet(principalId, setId) {
      return db
        .transaction(() => {
          const set = ownSet(principalId, setId);
          if (set.photo_set!.state === "open") {
            requireOpen(set);
            if (!set.photo_set!.count)
              throw new DraftError(409, {
                error: "PHOTO_SET_EMPTY",
                message: "A photo set without photos can't be finished.",
              });
            db.query("UPDATE photo_sets SET state = 'finished' WHERE file_id = ?").run(setId);
            if (!showEveryPhoto(readSheets(db, setId), storedPhotos(db, setId))) {
              forgetSheets(db, setId, () => true);
              recount(db, setId);
            }
          }
          return answer(setId);
        })
        .immediate();
    },

    reopenPhotoSet(principalId, setId, broken = []) {
      return db
        .transaction(() => {
          const { set, finished } = reopening(principalId, setId);
          if (finished) {
            db.query("UPDATE photo_sets SET state = 'open' WHERE file_id = ?").run(setId);
            if (broken.length) {
              forgetSheets(db, setId, (sheet) => broken.includes(sheet.number));
              recount(db, setId);
            }
            advanceDraft(set.draft_id, principalId, host.now());
          }
          return answer(setId);
        })
        .immediate();
    },

    photoSetReopens(principalId, setId) {
      return reopening(principalId, setId).finished;
    },

    photoSet(setId) {
      return readAttachment(db, setId)?.photo_set ? answer(setId) : null;
    },

    photos(setId) {
      return readPhotos(db, setId);
    },

    sheets(setId) {
      return readSheets(db, setId);
    },
  };
}
