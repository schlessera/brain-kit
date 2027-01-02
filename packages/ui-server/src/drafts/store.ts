import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import { readSnapshot } from "../db/write-worker.js";
import {
  ALLOWED_IMAGE_MEDIA_TYPES,
  ATTACHMENT_MAX_FILES,
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_MAX_TOTAL_BYTES,
  ATTACHMENT_POOL_DEFAULT_BYTES,
  type AttachmentFile,
  type DraftOutgoing,
  type DraftSnapshot,
  type DraftSnapshotWrite,
  DRAFT_PREVIEW_CHARS,
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  MAX_TOTAL_IMAGE_BYTES,
  SESSION_DRAFT_LIMITS,
  type Draft,
  type DraftAttachmentResponse,
  type DraftBindResponse,
  type DraftListResponse,
  type DraftRef,
  type DraftSaveResponse,
  type DraftSummary,
  type SessionDraftLimits,
} from "@schlessera/brain-ui-sdk/protocol";

import { DraftAuthError, DraftError, invalid } from "./errors.js";
import { legacyOutgoing, nextSnapshots, snapshotFiles } from "./snapshot-list.js";
import {
  addRef,
  attachmentUploadedBy,
  correctPoolTotal,
  draftEnvelope,
  draftReferencedBytes,
  FILE_ID,
  forgetDeleted,
  hasAnyRef,
  insertAttachment,
  insertAttachmentRead,
  listAttachmentReads,
  markForDeletion,
  poolCharged,
  PoolTotalMissing,
  readAttachment,
  readAttachments,
  releaseMessageRefs,
  setRefs,
  toAttachmentFile,
  type AttachmentOwner,
  type NewAttachment,
  type PoolCorrection,
} from "../attachments/store.js";
import {
  createPhotoSetStore,
  envelopeBytes,
  insertFoundSet,
  type PhotoSetStore,
} from "../attachments/photo-sets.js";

import { isUsablePrincipal, resolvePrincipal } from "../db/principals.js";
import { isRetired } from "../ws/chat-lifecycle.js";

/**
 * Per-session composer drafts stored on the host (#979, D52 §5–6).
 *
 * Drafts are unsent operational state in the UI's own database: never
 * canonical Markdown, never `brain.db`. The namespace is the host's, shared by
 * every principal that can authenticate to it; each operation re-resolves the
 * calling principal inside its write transaction, so a credential revoked
 * while a request body was in flight commits nothing.
 *
 * Every mutation is one immediate transaction: its checks and its writes see
 * the same state, and a refused or failed request leaves the committed draft
 * exactly as it was. Revisions only grow. Deleting or sending leaves a
 * tombstone row, so nothing stale (a save, a delete, a late acceptance) can
 * bring a removed revision back.
 */

export type DraftImageType = (typeof ALLOWED_IMAGE_MEDIA_TYPES)[number];

export { DraftAuthError, DraftError };

/** A stored upload not named by any save is removed this long after upload. */
const PENDING_ATTACHMENT_TTL_MS = 60 * 60 * 1_000;
/** Most stored attachments per draft, listed and not yet listed together. */
const MAX_STORED_ATTACHMENTS_PER_DRAFT = MAX_IMAGES_PER_MESSAGE * 2;
/** Receipts kept per draft and operation; older keys are forgotten. */
const RECEIPTS_PER_DRAFT = 32;
/** Accepted-send records kept per draft. */
const SENDS_PER_DRAFT = 8;

export interface SaveDraftInput {
  /** The `If-Match` revision; 0 creates the draft. */
  ifMatch: number;
  idempotencyKey: string;
  sessionId: string | null;
  text: string;
  attachmentIds: string[];
  /** File originals this revision binds (#3153). Absent binds none. */
  fileIds?: string[];
  /** The single-slot write (#3153): create or dispatch its snapshot, or remove the one `outgoing` shows (null). */
  outgoing?: DraftOutgoing | null;
  /** The whole outgoing snapshot list (#3588). Absent keeps it. Not combined with `outgoing`. */
  snapshots?: DraftSnapshotWrite[];
}

/** The message a save hands over with it (#6281). */
interface DraftSendCommand {
  requestId: string;
  /** Everything the client asked for, save and message, as one string. */
  command: string;
}

/** A save that handed a message over, or the answer an earlier one of the same command got. */
interface DraftSendSaveResult {
  saved: DraftSaveResponse;
  /** The host took this command before: whatever became of its message, it is not sent now. */
  repeated: boolean;
}

interface ReserveAttachmentInput {
  /** The declared length, or the per-file maximum when none was declared. */
  bytes: number;
  /** This server process; reservations of another instance are discarded at boot. */
  instanceId: string;
  /** The upload's key: a repeat of a stored one reserves nothing. */
  idempotencyKey?: string;
}

interface CommitAttachmentInput {
  /** Null for a repeat, which reserved nothing. */
  reservationId: string | null;
  idempotencyKey: string;
  /** sha256(draftId, nameHint, mediaHint, bytes), computed by the route. */
  fingerprint: string;
  file: NewAttachment;
}

/** A committed upload, or the earlier file the same key and request stored. */
interface CommitAttachmentResult {
  file: AttachmentFile;
  replay: boolean;
}

interface UploadDraftAttachmentInput {
  idempotencyKey: string;
  mime: DraftImageType;
  name: string | null;
  bytes: Uint8Array;
}

/** A message as it reached the host, to be found among the snapshots of the draft it names. */
interface SentMessage {
  draftRef: DraftRef;
  requestId: string;
  text: string;
  fileIds: string[];
}

/**
 * The stored `dispatched` snapshot a message came from, read by the host while
 * the message's login was still good (#6813). Once that login has ended, it is
 * all an acceptance may settle.
 */
interface SentCopy {
  principalId: string;
  snapshotId: string;
  createdAt: number;
}

/** A message's draft revision inside the host. Only the host writes `copy`; no frame carries one. */
export interface SentDraftRef extends DraftRef {
  copy?: SentCopy;
}

interface AcceptDraftInput {
  draftRef: SentDraftRef;
  /** The session the accepted message runs in. */
  sessionId: string;
  /** True when the message named an existing session; false for a new conversation. */
  resumed: boolean;
  /** Host-authorized provisional chat adoption; never supplied by a draft-save caller. */
  sourceSessionId?: string;
  requestId?: string;
  principalId: string;
  /**
   * Composer originals the accepted message named (#3153). Each gets a
   * `message` reference for the session, in the same transaction and before
   * the draft revision is consumed.
   */
  fileIds?: string[];
  /** The digest each photo set among `fileIds` was checked at (#6581). */
  photoSets?: Readonly<Record<string, string>>;
}

/** A message from a draft, by the photo sets it names (#6581). */
interface PhotoSetMessage extends Pick<AcceptDraftInput, "requestId" | "fileIds" | "photoSets"> {
  draftId: string;
  /** The session it runs in, once it has one. */
  sessionId?: string;
}

/**
 * What an accepted chat message did to the draft it named. `changed`: nothing was recorded, because a photo set it
 * names is no longer the one that was checked (#6581).
 */
type DraftAcceptOutcome = "consumed" | "kept" | "unauthorized" | "changed";

export interface DraftStore extends PhotoSetStore {
  readonly limits: Readonly<SessionDraftLimits>;
  list(principalId: string): DraftListResponse;
  get(principalId: string, draftId: string): Draft;
  save(principalId: string, draftId: string, input: SaveDraftInput): DraftSaveResponse;
  /**
   * `save`, and in the same transaction the record that its message
   * `send.requestId` is the caller's to send, once (#6281). The caller sends it
   * only when this returns `repeated: false`; a crash in between leaves a saved
   * `dispatched` snapshot, whose message nothing sends again by itself.
   */
  saveForSend(
    principalId: string,
    draftId: string,
    input: SaveDraftInput,
    send: DraftSendCommand,
  ): DraftSendSaveResult;
  upload(
    principalId: string,
    draftId: string,
    input: UploadDraftAttachmentInput,
  ): DraftAttachmentResponse;
  remove(principalId: string, draftId: string, ifMatch: number): void;
  bind(
    principalId: string,
    draftId: string,
    input: { sessionId: string; requestId: string },
  ): DraftBindResponse;
  /**
   * Settle the draft a chat message named, at the moment the host accepted
   * that message. Consumes the draft only when the named revision is still
   * current and the draft belongs to the message's session (unbound, for a
   * new conversation); otherwise it stays. A new conversation's acceptance is
   * also recorded, so `bind` can later attach newer edits to that session.
   *
   * A login that has ended since settles only the snapshot in `draftRef.copy`,
   * and is `unauthorized` without one: anything else in the draft stays, in
   * the chat it was in.
   */
  accept(input: AcceptDraftInput): DraftAcceptOutcome;
  /**
   * Read side: the `dispatched` snapshot that holds exactly this message, saved
   * by this login (#6813). The message may name any revision the draft has had
   * since that save: an acceptance, a bind or a photo set makes one too, and the
   * next message leaves from it. Null for any other message, and for a login that
   * has ended. `ahead` when the draft has not reached the named revision: a page
   * counts an acceptance it was told of before that is written, so the caller
   * settles its writes and asks again.
   */
  sentCopy(principalId: string, message: SentMessage): SentCopy | "ahead" | null;
  /**
   * Read side: whether every photo set a message names has the content it was checked at and can't change (#6581).
   * The snapshot of the message's own request holds it, or its session has the message already.
   */
  photoSetsUnchanged(message: PhotoSetMessage): boolean;

  // --- Composer originals (#3153) ---
  /**
   * Reserve pool room for one upload before its bytes are streamed. A repeat of a stored upload reserves nothing, so
   * a full draft or pool can't refuse it (#6614); its commit still checks that the bytes are the same.
   */
  reserveAttachment(
    principalId: string,
    draftId: string,
    input: ReserveAttachmentInput,
  ): { reservationId: string | null };
  /** Record a published original against its reservation, or replay the key's earlier file. */
  commitAttachment(
    principalId: string,
    draftId: string,
    input: CommitAttachmentInput,
  ): CommitAttachmentResult;
  releaseReservation(reservationId: string): void;
  /** Boot: drop reservations another server instance left behind. */
  discardReservations(instanceId: string): void;
  /** Boot: correct the pool's stored total if it drifted; null when it was right. */
  correctPoolTotal(): PoolCorrection | null;
  /** Sweep step 1: mark eligible unreferenced files `deleting` and return them. */
  sweepMark(): Array<{ fileId: string; state: "deleting" | "missing" }>;
  /** Sweep step 2: forget files whose directories are gone. */
  sweepForget(fileIds: string[]): void;
  /** Boot: rows whose directory is gone become `missing`. */
  markMissing(fileIds: string[]): void;
  /** Boot: adopt a directory with no row as formerly referenced, charged, with a fresh seven-day clock. */
  adoptOrphan(file: NewAttachment): void;
  /** Remove a deleted chat's `message` references, starting their seven-day clocks, and its read records. */
  releaseSession(sessionId: string): void;
  /**
   * Give a handoff destination (#5708) a `message` reference to each original that a message of its source still
   * references and that is still stored, so its turns may read them. Returns the ids it referenced. Idempotent.
   */
  carryAttachments(input: {
    sourceSessionId: string;
    sessionId: string;
    fileIds: string[];
  }): string[];
  /** Record one `read_attachment` call (#3154): UI and internal data, never provider context. */
  recordAttachmentRead(read: import("../attachments/store.js").AttachmentReadRecord): {
    at: number;
  };
  /** Read side: one session's recorded reads of originals its messages name, oldest first. */
  attachmentReads(
    sessionId: string,
  ): Array<import("../attachments/store.js").AttachmentReadRecord & { at: number }>;
  /** Read side: recorded originals by id (any state). */
  attachments(
    fileIds: readonly string[],
  ): Map<string, import("../attachments/store.js").AttachmentRow>;
  /** Read side: whether `fileId` has a reference of this owner. */
  attachmentRef(fileId: string, owner: AttachmentOwner, ownerId: string): boolean;
  /** Read side: whether `principalId`'s account uploaded `fileId` (`attachmentUploadedBy`). */
  attachmentUploadedBy(fileId: string, principalId: string): boolean;
  /** Read side: whether any reference protects `fileId`. */
  attachmentReferenced(fileId: string): boolean;
  /** Read side: every recorded file id, state and kind, for boot reconciliation. */
  attachmentInventory(): Array<{ fileId: string; state: string; kind: string }>;
  /** The configured attachment pool, in bytes. */
  readonly attachmentPoolBytes: number;
}

interface DraftRow {
  draft_id: string;
  session_id: string | null;
  revision: number;
  text: string;
  attachment_ids: string;
  file_ids: string;
  outgoing_snapshots: string;
  updated_at: number;
  deleted_at: number | null;
}

interface AttachmentRow {
  attachment_id: string;
  mime: DraftImageType;
  name: string | null;
  bytes: Uint8Array;
  size_bytes: number;
  attached: 0 | 1;
}

const encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

function sha256(...parts: Array<string | Uint8Array>): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(typeof part === "string" ? encoder.encode(part) : part);
    hash.update(new Uint8Array([0]));
  }
  return hash.digest("hex");
}

/** The first non-empty line, at most DRAFT_PREVIEW_CHARS code points. */
export function draftPreview(text: string): string {
  const line =
    text
      .split(/\r\n|\r|\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  return Array.from(line).slice(0, DRAFT_PREVIEW_CHARS).join("");
}

/** True when `bytes` starts with the signature of the declared image type. */
export function hasImageSignature(mime: DraftImageType, bytes: Uint8Array): boolean {
  const starts = (sig: number[], at = 0) => sig.every((b, i) => bytes[at + i] === b);
  switch (mime) {
    case "image/jpeg":
      return bytes.length >= 3 && starts([0xff, 0xd8, 0xff]);
    case "image/png":
      return bytes.length >= 8 && starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/gif":
      return (
        bytes.length >= 6 &&
        (starts([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
          starts([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))
      );
    case "image/webp":
      return (
        bytes.length >= 12 &&
        starts([0x52, 0x49, 0x46, 0x46]) &&
        starts([0x57, 0x45, 0x42, 0x50], 8)
      );
  }
}

function notFound(): DraftError {
  return new DraftError(404, {
    error: "DRAFT_NOT_FOUND",
    message: "No draft with this id is stored on this host.",
  });
}

function deleted(row: DraftRow): DraftError {
  return new DraftError(410, {
    error: "DRAFT_DELETED",
    message: "This draft was deleted or sent. Save the content as a new draft.",
    tombstoneRevision: row.revision,
  });
}

/** Every mutating method of the store: the write channel forwards exactly these (#4724). */
export const DRAFT_WRITE_METHODS = [
  "save",
  "saveForSend",
  "upload",
  "remove",
  "bind",
  "accept",
  "reserveAttachment",
  "commitAttachment",
  "releaseReservation",
  "discardReservations",
  "correctPoolTotal",
  "sweepMark",
  "sweepForget",
  "markMissing",
  "adoptOrphan",
  "releaseSession",
  "carryAttachments",
  "recordAttachmentRead",
  "createPhotoSet",
  "reservePhoto",
  "commitPhoto",
  "deletePhoto",
  "replaceSheet",
  "commitSheet",
  "finishPhotoSet",
  "reopenPhotoSet",
] as const;
export type DraftWrite = (typeof DRAFT_WRITE_METHODS)[number];
export type AwaitableDraftStore = Omit<DraftStore, DraftWrite> & {
  [K in DraftWrite]: (
    ...args: Parameters<DraftStore[K]>
  ) => ReturnType<DraftStore[K]> | Promise<ReturnType<DraftStore[K]>>;
} & { settled?(): Promise<void> };
export interface DraftStoreOptions {
  now?: () => number;
  limits?: Partial<SessionDraftLimits>;
  /** The host attachment pool (`BRAIN_UI_ATTACHMENT_POOL_BYTES`); defaults to 1 GiB. */
  attachmentPoolBytes?: number;
  /** Called once a write's own repair of the pool's total has committed, before that write runs again (#6886). */
  onPoolCorrected?: (correction: PoolCorrection) => void;
}

export function createDraftStore(db: Database, options: DraftStoreOptions = {}): DraftStore {
  const now = options.now ?? Date.now;
  const limits: Readonly<SessionDraftLimits> = Object.freeze({
    ...SESSION_DRAFT_LIMITS,
    ...options.limits,
  });
  const poolBytes = options.attachmentPoolBytes ?? ATTACHMENT_POOL_DEFAULT_BYTES;
  const maxFiles = limits.maxDraftFiles ?? ATTACHMENT_MAX_FILES;
  const maxFileBytes = limits.maxDraftFileBytes ?? ATTACHMENT_MAX_FILE_BYTES;
  const maxFilesBytes = limits.maxDraftFilesBytes ?? ATTACHMENT_MAX_TOTAL_BYTES;

  const maxSnapshots =
    limits.maxOutgoingSnapshots ?? SESSION_DRAFT_LIMITS.maxOutgoingSnapshots ?? 10;
  const selectDraft = db.query(
    "SELECT draft_id, session_id, revision, text, attachment_ids, file_ids, outgoing_snapshots, updated_at, deleted_at FROM session_drafts WHERE draft_id = ?",
  );
  const selectAttachments = db.query(
    "SELECT attachment_id, mime, name, bytes, size_bytes, attached FROM session_draft_attachments WHERE draft_id = ?",
  );
  /** What a save needs, from the covering index: never the image BLOBs. */
  const selectAttachmentSizes = db.query(
    "SELECT attachment_id, size_bytes, attached FROM session_draft_attachments WHERE draft_id = ?",
  );

  /** A draft bound to a deleted chat (#3230) is never read, extended or rebound. */
  const retired = (sessionId: string | null | undefined) =>
    !!sessionId && isRetired(db, "session", sessionId);
  function refuseRetired(sessionId: string | null | undefined): void {
    if (retired(sessionId))
      throw new DraftError(410, {
        error: "DRAFT_CHAT_RETIRED",
        message: "This draft's chat was deleted. Nothing was stored.",
      });
  }

  /** What this draft's upload under `key` was, and the file it stored. */
  function uploadReceipt(draftId: string, key: string) {
    return db
      .query(
        "SELECT fingerprint, file_id FROM attachment_receipts WHERE draft_id = ? AND idempotency_key = ?",
      )
      .get(draftId, key) as { fingerprint: string; file_id: string } | null;
  }

  function readDraft(draftId: string): DraftRow | null {
    return selectDraft.get(draftId) as DraftRow | null;
  }

  /** Re-resolve the caller against current principal state. */
  function authorize(principalId: string): void {
    const current = resolvePrincipal(db, principalId);
    if (!current || !isUsablePrincipal(current, now())) throw new DraftAuthError();
  }

  function attachmentIdsOf(row: DraftRow): string[] {
    return JSON.parse(row.attachment_ids) as string[];
  }

  function fileIdsOf(row: DraftRow): string[] {
    return JSON.parse(row.file_ids) as string[];
  }

  function snapshotsOf(row: DraftRow): DraftSnapshot[] {
    return JSON.parse(row.outgoing_snapshots) as DraftSnapshot[];
  }

  /**
   * Live snapshots of the chat a draft belongs to, outside that draft: every
   * other live draft bound to the same session, whichever tab or device saved
   * it. A draft with no session yet is a chat of its own.
   */
  function otherChatSnapshots(draftId: string, sessionId: string | null): number {
    if (sessionId === null) return 0;
    const row = db
      .query(
        "SELECT COALESCE(SUM(json_array_length(outgoing_snapshots)), 0) AS n FROM session_drafts WHERE session_id = ? AND draft_id != ? AND deleted_at IS NULL",
      )
      .get(sessionId, draftId) as { n: number };
    return row.n;
  }

  function photoSetsUnchanged(message: PhotoSetMessage): boolean {
    const draft = readDraft(message.draftId);
    const held = (draft ? snapshotsOf(draft) : [])
      .filter((snapshot) => snapshot.requestId === message.requestId)
      .flatMap((snapshot) => snapshot.fileIds);
    return [...readAttachments(db, [...new Set(message.fileIds ?? [])])].every(
      ([id, file]) =>
        !file.photo_set ||
        (file.sha256 === message.photoSets?.[id] &&
          (held.includes(id) ||
            (message.sessionId !== undefined && attachmentRef(id, "message", message.sessionId)))),
    );
  }

  function attachmentRef(fileId: string, owner: AttachmentOwner, ownerId: string): boolean {
    return (
      db
        .query("SELECT 1 FROM attachment_refs WHERE file_id = ? AND owner = ? AND owner_id = ?")
        .get(fileId, owner, ownerId) !== null
    );
  }

  function toDraft(row: DraftRow): Draft {
    const stored = new Map(
      (selectAttachments.all(row.draft_id) as AttachmentRow[]).map((a) => [a.attachment_id, a]),
    );
    const fileIds = fileIdsOf(row);
    const snapshots = snapshotsOf(row);
    const shown = legacyOutgoing(snapshots);
    const outgoing: DraftOutgoing | null = shown
      ? {
          requestId: shown.requestId,
          text: shown.text,
          fileIds: shown.fileIds,
          state: shown.state as DraftOutgoing["state"],
        }
      : null;
    // Resolve each original once for this read, even when two snapshots name it.
    // Only the ids are durable. A missing original keeps its place in fileIds.
    const files = readAttachments(db, [...new Set([...fileIds, ...snapshotFiles(snapshots)])]);
    const records = (ids: string[]) =>
      ids.length
        ? {
            files: ids.flatMap((id) => {
              const f = files.get(id);
              return f?.state === "stored" && f.draft_id === row.draft_id
                ? [toAttachmentFile(f)]
                : [];
            }),
          }
        : {};
    return {
      ...records(fileIds),
      ...(outgoing ? { outgoing } : {}),
      ...(snapshots.length
        ? { snapshots: snapshots.map((s) => ({ ...s, ...records(s.fileIds) })) }
        : {}),
      draftId: row.draft_id,
      sessionId: row.session_id,
      revision: row.revision,
      updatedAt: row.updated_at,
      text: row.text,
      attachments: attachmentIdsOf(row).flatMap((id) => {
        const a = stored.get(id);
        return a
          ? [
              {
                attachmentId: id,
                mime: a.mime,
                bytes: Buffer.from(a.bytes).toString("base64"),
                name: a.name,
              },
            ]
          : [];
      }),
    };
  }

  function conflict(row: DraftRow): DraftError {
    // A conflict carries the current content: never for a deleted chat's draft.
    if (retired(row.session_id))
      return new DraftError(410, {
        error: "DRAFT_CHAT_RETIRED",
        message: "This draft's chat was deleted. Nothing was stored.",
      });
    return new DraftError(409, {
      error: "DRAFT_CONFLICT",
      message: "This draft changed on another device.",
      current: toDraft(row),
    });
  }

  function sweepPending(at: number): void {
    db.query("DELETE FROM session_draft_attachments WHERE attached = 0 AND created_at < ?").run(
      at - PENDING_ATTACHMENT_TTL_MS,
    );
  }

  function totalBytes(): number {
    const row = db
      .query(
        `SELECT
         (SELECT COALESCE(SUM(length(CAST(text AS BLOB))), 0) FROM session_drafts WHERE deleted_at IS NULL)
       + (SELECT COALESCE(SUM(size_bytes), 0) FROM session_draft_attachments) AS total`,
      )
      .get() as { total: number };
    return row.total + draftReferencedBytes(db);
  }

  function poolFull(limit = poolBytes): DraftError {
    return new DraftError(507, {
      error: "ATTACHMENT_CAPACITY",
      message: "This host's attachment space is full. Nothing was removed to make room.",
      limit,
      bound: "pool",
    });
  }

  function attachmentInvalid(message: string): DraftError {
    return new DraftError(400, { error: "ATTACHMENT_INVALID", message });
  }

  /**
   * Check a list of file ids a save names: each exists, is `stored`, was
   * minted for this draft (its lineage) and is listed once; the list fits the
   * per-draft envelope together with `imageCount` legacy images of
   * `imageBytes`. One photo set at most: it counts as one file, and its bytes
   * against its own limit only (#6581).
   */
  function checkFiles(
    draftId: string,
    fileIds: readonly string[],
    imageCount: number,
    imageBytes: number,
  ): void {
    if (new Set(fileIds).size !== fileIds.length)
      throw attachmentInvalid("A file is listed twice.");
    if (fileIds.length + imageCount > maxFiles) {
      throw new DraftError(413, {
        error: "DRAFT_TOO_LARGE",
        message: `Up to ${maxFiles} attachments per message.`,
        limit: maxFiles,
        bound: "draftCount",
      });
    }
    const rows = readAttachments(db, fileIds);
    for (const id of fileIds) {
      const file = rows.get(id);
      if (!file || file.draft_id !== draftId)
        throw attachmentInvalid("A file is not stored for this draft; upload it again.");
      if (file.state !== "stored")
        throw attachmentInvalid("A file is no longer available; upload it again.");
    }
    const files = [...rows.values()];
    if (files.filter((file) => file.kind === "photo-set").length > 1)
      throw attachmentInvalid("A message takes one photo set.");
    if (envelopeBytes(files) + imageBytes > maxFilesBytes) {
      throw new DraftError(413, {
        error: "DRAFT_TOO_LARGE",
        message: "These attachments are too large together.",
        limit: maxFilesBytes,
        bound: "draftFiles",
      });
    }
  }

  /** A snapshot is a message as it will be sent, so a photo set in it is finished (#6581). */
  function checkPhotoSetsFinished(fileIds: readonly string[]): void {
    for (const file of readAttachments(db, fileIds).values())
      if (file.photo_set?.state === "open")
        throw new DraftError(409, {
          error: "PHOTO_SET_OPEN",
          message: "The photo set isn't finished. Finish it, then send the message.",
        });
  }

  /** Bytes of distinct files that would newly count against the draft sub-limit. */
  function newlyReferencedBytes(fileIds: readonly string[], draftId: string): number {
    let bytes = 0;
    for (const [id, file] of readAttachments(db, [...new Set(fileIds)])) {
      const held = db
        .query(
          "SELECT 1 FROM attachment_refs WHERE file_id = ? AND owner IN ('draft', 'outgoing') AND owner_id = ?",
        )
        .get(id, draftId);
      if (
        !held &&
        !db
          .query(
            "SELECT 1 FROM attachment_refs WHERE file_id = ? AND owner IN ('draft', 'outgoing')",
          )
          .get(id)
      )
        bytes += file.bytes;
    }
    return bytes;
  }

  function keyReused(): DraftError {
    return new DraftError(409, {
      error: "DRAFT_KEY_REUSED",
      message: "This Idempotency-Key was used for a different request.",
    });
  }

  function receipt(
    draftId: string,
    operation: "save" | "attachment",
    key: string,
    fingerprint: string,
  ): unknown | undefined {
    const row = db
      .query(
        "SELECT fingerprint, response_json FROM session_draft_receipts WHERE draft_id = ? AND operation = ? AND idempotency_key = ?",
      )
      .get(draftId, operation, key) as { fingerprint: string; response_json: string } | null;
    if (!row) return undefined;
    if (row.fingerprint !== fingerprint) throw keyReused();
    return JSON.parse(row.response_json);
  }

  function recordReceipt(
    draftId: string,
    operation: "save" | "attachment",
    key: string,
    fingerprint: string,
    response: unknown,
    principalId: string,
    at: number,
  ): void {
    db.query(
      "INSERT INTO session_draft_receipts (draft_id, operation, idempotency_key, fingerprint, response_json, created_at, principal_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(draftId, operation, key, fingerprint, JSON.stringify(response), at, principalId);
    db.query(
      `DELETE FROM session_draft_receipts WHERE draft_id = ?1 AND operation = ?2 AND idempotency_key NOT IN (
         SELECT idempotency_key FROM session_draft_receipts WHERE draft_id = ?1 AND operation = ?2
         ORDER BY created_at DESC, rowid DESC LIMIT ${RECEIPTS_PER_DRAFT})`,
    ).run(draftId, operation);
  }

  /** Turn a live draft into a tombstone at the next revision. */
  function tombstone(
    row: DraftRow,
    reason: "deleted" | "sent",
    principalId: string,
    at: number,
  ): void {
    db.query(
      `UPDATE session_drafts SET revision = ?, text = '', attachment_ids = '[]', size_bytes = 0,
         updated_at = ?, updated_by = ?, deleted_at = ?, deleted_reason = ? WHERE draft_id = ?`,
    ).run(row.revision + 1, at, principalId, at, reason, row.draft_id);
    db.query("DELETE FROM session_draft_attachments WHERE draft_id = ?").run(row.draft_id);
    // The draft's own bindings go; a message reference written by an
    // acceptance keeps protecting what was sent.
    setRefs(db, "draft", row.draft_id, [], at);
    setRefs(db, "outgoing", row.draft_id, [], at);
    db.query(
      "UPDATE session_drafts SET file_ids = '[]', outgoing_snapshots = '[]' WHERE draft_id = ?",
    ).run(row.draft_id);
  }

  const store: DraftStore = {
    limits,
    attachmentPoolBytes: poolBytes,
    ...createPhotoSetStore({
      db,
      now,
      limits: {
        maxFiles,
        maxDrafts: limits.maxDrafts,
        maxTotalBytes: limits.maxTotalBytes,
        poolBytes,
      },
      authorize,
      liveDraft(draftId) {
        const row = readDraft(draftId);
        if (row?.deleted_at != null) throw deleted(row);
        refuseRetired(row?.session_id);
        return row;
      },
      refuseRetired,
      draftStorageBytes: totalBytes,
      poolFull,
    }),

    list(principalId) {
      return readSnapshot(db, () => {
        authorize(principalId);
        const rows = db
          .query(
            `SELECT draft_id, session_id, revision, text, attachment_ids, file_ids, outgoing_snapshots, updated_at, deleted_at FROM session_drafts
           WHERE deleted_at IS NULL AND (session_id IS NULL OR session_id NOT IN (SELECT id FROM chat_retired_identities WHERE kind = 'session'))
           ORDER BY updated_at DESC, draft_id ASC LIMIT ?`,
          )
          .all(limits.maxDrafts) as DraftRow[];
        const drafts: DraftSummary[] = rows.map((row) => ({
          draftId: row.draft_id,
          sessionId: row.session_id,
          revision: row.revision,
          updatedAt: row.updated_at,
          preview: draftPreview(row.text),
          attachmentCount: attachmentIdsOf(row).length,
          ...(fileIdsOf(row).length ? { fileCount: fileIdsOf(row).length } : {}),
        }));
        return { drafts };
      });
    },

    get(principalId, draftId) {
      return readSnapshot(db, () => {
        authorize(principalId);
        const row = readDraft(draftId);
        if (!row || retired(row.session_id)) throw notFound();
        if (row.deleted_at !== null) throw deleted(row);
        return toDraft(row);
      });
    },

    save(principalId, draftId, input) {
      return db
        .transaction((): DraftSaveResponse => {
          const at = now();
          authorize(principalId);
          sweepPending(at);
          refuseRetired(input.sessionId);
          const fileIds = input.fileIds ?? [];
          // Older requests keep their exact fingerprint; file fields join it only when sent.
          const fingerprint = sha256(
            "save",
            String(input.ifMatch),
            JSON.stringify(
              input.fileIds === undefined &&
                input.outgoing === undefined &&
                input.snapshots === undefined
                ? [input.sessionId, input.text, input.attachmentIds]
                : input.snapshots === undefined
                  ? [
                      input.sessionId,
                      input.text,
                      input.attachmentIds,
                      fileIds,
                      input.outgoing ?? null,
                      input.outgoing === undefined,
                    ]
                  : [
                      input.sessionId,
                      input.text,
                      input.attachmentIds,
                      fileIds,
                      "snapshots",
                      input.snapshots,
                    ],
            ),
          );
          const replay = receipt(draftId, "save", input.idempotencyKey, fingerprint);
          if (replay !== undefined) return replay as DraftSaveResponse;

          const row = readDraft(draftId);
          if (row?.deleted_at != null) throw deleted(row);
          if (!row && input.ifMatch !== 0) throw notFound();
          if (row && input.ifMatch !== row.revision) throw conflict(row);
          // Binding is its own proven operation; a save cannot move a draft.
          if (row && input.sessionId !== row.session_id) throw conflict(row);

          const { list: snapshots, created } = nextSnapshots(
            row ? snapshotsOf(row) : [],
            input,
            at,
          );
          if (
            input.text.length === 0 &&
            input.attachmentIds.length === 0 &&
            fileIds.length === 0 &&
            snapshots.length === 0
          ) {
            throw invalid("An empty draft is deleted, not saved.");
          }
          const textBytes = utf8Bytes(input.text);
          if (textBytes > limits.maxTextBytes) {
            throw new DraftError(413, {
              error: "DRAFT_TOO_LARGE",
              message: "Draft text is too large.",
              limit: limits.maxTextBytes,
              bound: "text",
            });
          }
          if (new Set(input.attachmentIds).size !== input.attachmentIds.length)
            throw invalid("An attachment is listed twice.");
          if (input.attachmentIds.length > MAX_IMAGES_PER_MESSAGE) {
            throw new DraftError(413, {
              error: "DRAFT_TOO_LARGE",
              message: "Too many images.",
              limit: MAX_IMAGES_PER_MESSAGE,
              bound: "imageCount",
            });
          }
          const stored = new Map(
            (
              selectAttachmentSizes.all(draftId) as Pick<
                AttachmentRow,
                "attachment_id" | "size_bytes" | "attached"
              >[]
            ).map((a) => [a.attachment_id, a]),
          );
          let imageBytes = 0;
          for (const id of input.attachmentIds) {
            const attachment = stored.get(id);
            if (!attachment)
              throw invalid("An attachment is not stored for this draft; upload it again.");
            imageBytes += attachment.size_bytes;
          }
          if (imageBytes > MAX_TOTAL_IMAGE_BYTES) {
            throw new DraftError(413, {
              error: "DRAFT_TOO_LARGE",
              message: "The images are too large together.",
              limit: MAX_TOTAL_IMAGE_BYTES,
              bound: "images",
            });
          }
          if (textBytes + imageBytes > limits.maxDraftBytes) {
            throw new DraftError(413, {
              error: "DRAFT_TOO_LARGE",
              message: "This draft is too large.",
              limit: limits.maxDraftBytes,
              bound: "draft",
            });
          }
          // File originals have their own envelope; the old draft ceiling bounds only text and inline images.
          checkFiles(draftId, fileIds, input.attachmentIds.length, imageBytes);
          // Each snapshot is its own message: new ones, and a held one whose files changed, meet its envelope.
          const priorSnapshots = new Map(
            (row ? snapshotsOf(row) : []).map((s) => [s.snapshotId, s]),
          );
          for (const snapshot of snapshots) {
            const prior = priorSnapshots.get(snapshot.snapshotId);
            if (prior && prior.fileIds.join() === snapshot.fileIds.join()) continue;
            if (!prior && utf8Bytes(snapshot.text) > limits.maxTextBytes) {
              throw new DraftError(413, {
                error: "DRAFT_TOO_LARGE",
                message: "Draft text is too large.",
                limit: limits.maxTextBytes,
                bound: "text",
              });
            }
            checkFiles(draftId, snapshot.fileIds, 0, 0);
            checkPhotoSetsFinished(snapshot.fileIds);
          }
          // The save that creates a snapshot is its reservation: it counts every
          // live snapshot of the chat, across drafts, tabs and devices, inside
          // this immediate transaction. Edits in place are never refused here.
          if (
            created.length > 0 &&
            otherChatSnapshots(draftId, input.sessionId) + snapshots.length > maxSnapshots
          ) {
            throw new DraftError(409, {
              error: "DRAFT_OUTGOING_FULL",
              message: `${maxSnapshots} messages in this chat are waiting or need recovery. Nothing was sent.`,
              limit: maxSnapshots,
            });
          }
          if (!row) {
            const live = (
              db
                .query("SELECT COUNT(*) AS n FROM session_drafts WHERE deleted_at IS NULL")
                .get() as { n: number }
            ).n;
            if (live >= limits.maxDrafts) {
              throw new DraftError(507, {
                error: "DRAFT_CAPACITY",
                message: "This host holds the most drafts it keeps.",
                limit: limits.maxDrafts,
                bound: "drafts",
              });
            }
          }
          // The host total after this save: its text replaces the old text, and
          // the images the old revision listed but this one drops are deleted.
          const previousTextBytes = row ? utf8Bytes(row.text) : 0;
          const keep = new Set(input.attachmentIds);
          let droppedBytes = 0;
          for (const attachment of stored.values()) {
            if (attachment.attached === 1 && !keep.has(attachment.attachment_id))
              droppedBytes += attachment.size_bytes;
          }
          // Files are charged to the draft sub-limit once, by whichever live
          // draft or snapshot references them; only newly bound ones grow it.
          const growth =
            textBytes -
            previousTextBytes -
            droppedBytes +
            newlyReferencedBytes([...fileIds, ...snapshotFiles(snapshots)], draftId);
          if (growth > 0 && totalBytes() + growth > limits.maxTotalBytes) {
            throw new DraftError(507, {
              error: "DRAFT_CAPACITY",
              message: "This host's draft storage is full.",
              limit: limits.maxTotalBytes,
              bound: "total",
            });
          }

          const revision = (row?.revision ?? 0) + 1;
          const ids = JSON.stringify(input.attachmentIds);
          if (row) {
            db.query(
              "UPDATE session_drafts SET revision = ?, text = ?, attachment_ids = ?, file_ids = ?, outgoing_snapshots = ?, size_bytes = ?, updated_at = ?, updated_by = ? WHERE draft_id = ?",
            ).run(
              revision,
              input.text,
              ids,
              JSON.stringify(fileIds),
              JSON.stringify(snapshots),
              textBytes + imageBytes,
              at,
              principalId,
              draftId,
            );
          } else {
            db.query(
              `INSERT INTO session_drafts (draft_id, session_id, revision, text, attachment_ids, file_ids, outgoing_snapshots, size_bytes, created_at, created_by, updated_at, updated_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              draftId,
              input.sessionId,
              revision,
              input.text,
              ids,
              JSON.stringify(fileIds),
              JSON.stringify(snapshots),
              textBytes + imageBytes,
              at,
              principalId,
              at,
              principalId,
            );
          }
          // Exactly this revision's bindings; the snapshots own theirs together.
          // Insert before removal so a file moving between them never looks
          // unreferenced. A deleted snapshot's files start their seven-day clock.
          const owned = snapshotFiles(snapshots);
          for (const id of owned) addRef(db, id, "outgoing", draftId, at);
          setRefs(db, "draft", draftId, fileIds, at);
          setRefs(db, "outgoing", draftId, owned, at);
          // An image the previous revision listed and this one dropped is gone;
          // an upload no revision has listed yet waits for its own save. An
          // image already attached is left alone: the update would rewrite its
          // whole row, BLOB included (#4898).
          for (const attachment of stored.values()) {
            if (keep.has(attachment.attachment_id)) {
              if (attachment.attached !== 1)
                db.query(
                  "UPDATE session_draft_attachments SET attached = 1 WHERE attachment_id = ?",
                ).run(attachment.attachment_id);
            } else {
              db.query(
                "DELETE FROM session_draft_attachments WHERE attachment_id = ? AND attached = 1",
              ).run(attachment.attachment_id);
            }
          }
          const response: DraftSaveResponse = { revision, updatedAt: at };
          recordReceipt(
            draftId,
            "save",
            input.idempotencyKey,
            fingerprint,
            response,
            principalId,
            at,
          );
          return response;
        })
        .immediate();
    },

    saveForSend(principalId, draftId, input, send) {
      return db
        .transaction((): DraftSendSaveResult => {
          authorize(principalId);
          refuseRetired(input.sessionId);
          // Kept among the save receipts under a name no Idempotency-Key can have,
          // so retention and a chat's deletion treat it as one of them.
          const key = `send/${send.requestId}`;
          const fingerprint = sha256("send", principalId, input.idempotencyKey, send.command);
          const earlier = receipt(draftId, "save", key, fingerprint);
          if (earlier !== undefined) return { saved: earlier as DraftSaveResponse, repeated: true };
          // This key's save was stored without this message: its receipt is no leave to send one.
          const taken = db
            .query(
              "SELECT 1 FROM session_draft_receipts WHERE draft_id = ? AND operation = 'save' AND idempotency_key = ?",
            )
            .get(draftId, input.idempotencyKey);
          if (taken) throw keyReused();
          const row = readDraft(draftId);
          // Handed over by an earlier save, so perhaps sent: only the save that makes it `dispatched` sends it.
          if (
            row?.revision === input.ifMatch &&
            snapshotsOf(row).some((s) => s.requestId === send.requestId && s.state === "dispatched")
          )
            throw invalid("This message was already handed over by an earlier save.");
          const saved = store.save(principalId, draftId, input);
          recordReceipt(draftId, "save", key, fingerprint, saved, principalId, now());
          return { saved, repeated: false };
        })
        .immediate();
    },

    upload(principalId, draftId, input) {
      return db
        .transaction((): DraftAttachmentResponse => {
          const at = now();
          authorize(principalId);
          sweepPending(at);
          refuseRetired(readDraft(draftId)?.session_id);
          const fingerprint = sha256("attachment", input.mime, input.name ?? "", input.bytes);
          const replay = receipt(draftId, "attachment", input.idempotencyKey, fingerprint) as
            | DraftAttachmentResponse
            | undefined;
          if (replay !== undefined) {
            const kept = db
              .query("SELECT 1 FROM session_draft_attachments WHERE attachment_id = ?")
              .get(replay.attachmentId);
            if (kept) return replay;
            // The bytes are gone (swept, dropped or deleted): a receipt for them
            // would acknowledge an id no save can use. Store the upload afresh.
            db.query(
              "DELETE FROM session_draft_receipts WHERE draft_id = ? AND operation = 'attachment' AND idempotency_key = ?",
            ).run(draftId, input.idempotencyKey);
          }

          const row = readDraft(draftId);
          if (row?.deleted_at != null) throw deleted(row);
          if (input.bytes.byteLength === 0) throw invalid("The image is empty.");
          if (input.bytes.byteLength > MAX_IMAGE_BYTES) {
            throw new DraftError(413, {
              error: "DRAFT_TOO_LARGE",
              message: "This image is too large.",
              limit: MAX_IMAGE_BYTES,
              bound: "image",
            });
          }
          if (!hasImageSignature(input.mime, input.bytes))
            throw invalid(`The bytes are not a ${input.mime} image.`);
          const count = (
            db
              .query("SELECT COUNT(*) AS n FROM session_draft_attachments WHERE draft_id = ?")
              .get(draftId) as { n: number }
          ).n;
          if (count >= MAX_STORED_ATTACHMENTS_PER_DRAFT) {
            throw new DraftError(413, {
              error: "DRAFT_TOO_LARGE",
              message: "This draft holds the most images it can.",
              limit: MAX_STORED_ATTACHMENTS_PER_DRAFT,
              bound: "imageCount",
            });
          }
          if (totalBytes() + input.bytes.byteLength > limits.maxTotalBytes) {
            throw new DraftError(507, {
              error: "DRAFT_CAPACITY",
              message: "This host's draft storage is full.",
              limit: limits.maxTotalBytes,
              bound: "total",
            });
          }
          // Legacy draft images are charged to the attachment pool too.
          if (poolCharged(db) + input.bytes.byteLength > poolBytes) {
            throw new DraftError(507, {
              error: "DRAFT_CAPACITY",
              message: "This host's attachment space is full.",
              limit: poolBytes,
              bound: "total",
            });
          }
          const attachmentId = crypto.randomUUID();
          db.query(
            `INSERT INTO session_draft_attachments (attachment_id, draft_id, mime, name, bytes, size_bytes, attached, created_at, created_by)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          ).run(
            attachmentId,
            draftId,
            input.mime,
            input.name,
            input.bytes,
            input.bytes.byteLength,
            at,
            principalId,
          );
          const response: DraftAttachmentResponse = { attachmentId };
          recordReceipt(
            draftId,
            "attachment",
            input.idempotencyKey,
            fingerprint,
            response,
            principalId,
            at,
          );
          return response;
        })
        .immediate();
    },

    remove(principalId, draftId, ifMatch) {
      db.transaction(() => {
        const at = now();
        authorize(principalId);
        const row = readDraft(draftId);
        if (!row) throw notFound();
        if (row.deleted_at !== null) {
          // The same delete, retried after its acknowledgement was lost.
          if (ifMatch === row.revision - 1) return;
          throw deleted(row);
        }
        if (ifMatch !== row.revision) throw conflict(row);
        // Deleting the draft deletes its returned snapshots; a held or
        // unconfirmed one is never dropped this way.
        if (snapshotsOf(row).some((s) => s.state !== "returned")) {
          throw new DraftError(409, {
            error: "DRAFT_OUTGOING_PENDING",
            message:
              "A message of this draft is still waiting or unconfirmed. Cancel it or check it first.",
            current: toDraft(row),
          });
        }
        tombstone(row, "deleted", principalId, at);
      }).immediate();
    },

    bind(principalId, draftId, input) {
      return db
        .transaction((): DraftBindResponse => {
          const at = now();
          authorize(principalId);
          refuseRetired(input.sessionId);
          const send = db
            .query(
              "SELECT session_id FROM session_draft_sends WHERE draft_id = ? AND request_id = ?",
            )
            .get(draftId, input.requestId) as { session_id: string } | null;
          if (!send || send.session_id !== input.sessionId) {
            throw new DraftError(409, {
              error: "DRAFT_NOT_ACCEPTED",
              message: "No accepted message started this session from this draft and request.",
            });
          }
          const row = readDraft(draftId);
          if (!row) throw notFound();
          if (row.deleted_at !== null) throw deleted(row);
          if (row.session_id === input.sessionId) return { revision: row.revision };
          if (row.session_id !== null) throw conflict(row);
          const revision = row.revision + 1;
          db.query(
            "UPDATE session_drafts SET session_id = ?, revision = ?, updated_at = ?, updated_by = ? WHERE draft_id = ?",
          ).run(input.sessionId, revision, at, principalId, draftId);
          return { revision };
        })
        .immediate();
    },

    accept(input) {
      return db
        .transaction((): DraftAcceptOutcome => {
          const at = now();
          const { draftId, revision, copy } = input.draftRef;
          let ended = false;
          try {
            authorize(input.principalId);
          } catch (error) {
            if (!(error instanceof DraftAuthError)) throw error;
            const held = readDraft(draftId);
            if (
              !copy ||
              copy.principalId !== input.principalId ||
              !held ||
              !snapshotsOf(held).some(
                (s) =>
                  s.snapshotId === copy.snapshotId &&
                  s.createdAt === copy.createdAt &&
                  s.requestId === input.requestId &&
                  s.state === "dispatched",
              )
            )
              return "unauthorized";
            ended = true;
          }
          // A photo set could be taken back and changed since the host checked it (#6581). It is decided here, in
          // the transaction that writes the reference which keeps the set as it is from now on.
          if (!photoSetsUnchanged({ ...input, draftId })) return "changed";
          // The message reference is written before anything of the draft goes,
          // so an accepted send never leaves its originals unprotected. Lineage
          // limits it to files minted for this draft.
          for (const [id, file] of readAttachments(db, [...new Set(input.fileIds ?? [])])) {
            if (file.draft_id === draftId && file.state === "stored")
              addRef(db, id, "message", input.sessionId, at);
          }
          // Only the accepted request's snapshot is released; the others stay.
          const settled = readDraft(draftId);
          const kept =
            settled && input.requestId
              ? snapshotsOf(settled).filter((s) => s.requestId !== input.requestId)
              : null;
          const released = Boolean(settled && kept && kept.length !== snapshotsOf(settled).length);
          if (released) {
            setRefs(db, "outgoing", draftId, snapshotFiles(kept!), at);
            db.query("UPDATE session_drafts SET outgoing_snapshots = ? WHERE draft_id = ?").run(
              JSON.stringify(kept),
              draftId,
            );
          }
          if (!input.resumed && input.requestId) {
            db.query(
              `INSERT OR IGNORE INTO session_draft_sends (draft_id, request_id, session_id, revision, principal_id, accepted_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            ).run(draftId, input.requestId, input.sessionId, revision, input.principalId, at);
            db.query(
              `DELETE FROM session_draft_sends WHERE draft_id = ?1 AND request_id NOT IN (
               SELECT request_id FROM session_draft_sends WHERE draft_id = ?1
               ORDER BY accepted_at DESC, rowid DESC LIMIT ${SENDS_PER_DRAFT})`,
            ).run(draftId);
          }
          const row = readDraft(draftId);
          // A released snapshot changes the stored list, so a kept draft moves
          // to the next revision with it: a tab that still lists the sent
          // snapshot gets 409 DRAFT_CONFLICT with this list, and cannot save it
          // back as a new dispatched one (#3733).
          const keep = (): "kept" => {
            if (released && row && row.deleted_at === null)
              db.query(
                "UPDATE session_drafts SET revision = ?, updated_at = ?, updated_by = ? WHERE draft_id = ?",
              ).run(row.revision + 1, at, input.principalId, draftId);
            return "kept";
          };
          if (
            !row ||
            row.deleted_at !== null ||
            retired(row.session_id) ||
            retired(input.sessionId)
          )
            return keep();
          const source = input.resumed ? input.sessionId : (input.sourceSessionId ?? null);
          if (row.session_id !== source) return keep();
          // What else the draft holds was not sent: an ended login neither clears nor moves it.
          if (
            ended &&
            (row.revision !== revision ||
              row.text !== "" ||
              attachmentIdsOf(row).length > 0 ||
              fileIdsOf(row).length > 0)
          )
            return keep();
          if (row.revision !== revision) {
            // Edits made after submission stay with the same chat when its first
            // real task names it. Version the ownership move for concurrent saves.
            if (input.sourceSessionId && !input.resumed && input.requestId) {
              db.query(
                "UPDATE session_drafts SET session_id=?,revision=?,updated_at=?,updated_by=? WHERE draft_id=?",
              ).run(input.sessionId, row.revision + 1, at, input.principalId, draftId);
              return "kept";
            }
            return keep();
          }
          const remaining = snapshotsOf(row);
          if (remaining.length > 0) {
            // The sent revision is consumed, but the chat's other snapshots are
            // never evicted with it: the draft stays, at the next revision, with
            // an empty composer and those snapshots.
            setRefs(db, "draft", draftId, [], at);
            db.query("DELETE FROM session_draft_attachments WHERE draft_id = ?").run(draftId);
            db.query(
              "UPDATE session_drafts SET revision = ?, text = '', attachment_ids = '[]', file_ids = '[]', size_bytes = 0, updated_at = ?, updated_by = ? WHERE draft_id = ?",
            ).run(row.revision + 1, at, input.principalId, draftId);
            return "consumed";
          }
          tombstone(row, "sent", input.principalId, at);
          return "consumed";
        })
        .immediate();
    },

    sentCopy(principalId, { draftRef: { draftId, revision }, requestId, text, fileIds }) {
      try {
        authorize(principalId);
      } catch (error) {
        if (error instanceof DraftAuthError) return null;
        throw error;
      }
      const row = readDraft(draftId);
      const own = row && snapshotsOf(row).find((s) => s.requestId === requestId);
      if (
        !own ||
        own.state !== "dispatched" ||
        own.text !== text ||
        own.fileIds.length !== fileIds.length ||
        own.fileIds.some((id, i) => id !== fileIds[i])
      )
        return null;
      if (revision > row.revision) return "ahead";
      // The host's receipts say who saved the snapshot, and since when it is there; revisions only grow,
      // so it was in every one from that save to the current one. Another login's save in the snapshot's own
      // millisecond may be the one that brought it: a save before that one is no proof.
      const saved = db
        .query(
          `WITH saves AS (
             SELECT principal_id AS login, created_at AS at, json_extract(response_json, '$.revision') AS revision
             FROM session_draft_receipts WHERE draft_id = ?1 AND operation = 'save' AND created_at >= ?3)
           SELECT 1 FROM saves WHERE login = ?2 AND revision <= ?4
             AND revision > (SELECT COALESCE(MAX(revision), 0) FROM saves WHERE login != ?2 AND at = ?3)`,
        )
        .get(draftId, principalId, own.createdAt, revision);
      return saved ? { principalId, snapshotId: own.snapshotId, createdAt: own.createdAt } : null;
    },

    reserveAttachment(principalId, draftId, input) {
      return db
        .transaction((): { reservationId: string | null } => {
          const at = now();
          authorize(principalId);
          const row = readDraft(draftId);
          if (row?.deleted_at != null) throw deleted(row);
          const receipt = input.idempotencyKey && uploadReceipt(draftId, input.idempotencyKey);
          if (receipt && readAttachment(db, receipt.file_id)?.state === "stored")
            return { reservationId: null };
          const envelope = draftEnvelope(db, draftId, at);
          if (envelope.count >= maxFiles) {
            throw new DraftError(413, {
              error: "ATTACHMENT_TOO_LARGE",
              message: `Up to ${maxFiles} attachments per message.`,
              limit: maxFiles,
              bound: "draftCount",
            });
          }
          // Checked against what is charged and reserved now, inside one
          // immediate transaction: concurrent uploads cannot multiply the cap.
          if (poolCharged(db) + input.bytes > poolBytes) throw poolFull();
          const reservationId = crypto.randomUUID();
          db.query(
            "INSERT INTO attachment_reservations (reservation_id, bytes, instance_id, draft_id, created_at) VALUES (?, ?, ?, ?, ?)",
          ).run(reservationId, input.bytes, input.instanceId, draftId, at);
          return { reservationId };
        })
        .immediate();
    },

    commitAttachment(principalId, draftId, input) {
      return db
        .transaction((): CommitAttachmentResult => {
          const at = now();
          authorize(principalId);
          // A repeat has none. If the file it repeats went meanwhile, every limit is checked below as for a new one.
          const reservation =
            input.reservationId === null
              ? { bytes: 0 }
              : (db
                  .query("SELECT bytes FROM attachment_reservations WHERE reservation_id = ?")
                  .get(input.reservationId) as { bytes: number } | null);
          const release = () =>
            db
              .query("DELETE FROM attachment_reservations WHERE reservation_id = ?")
              .run(input.reservationId);
          const receiptRow = uploadReceipt(draftId, input.idempotencyKey);
          if (receiptRow) {
            if (receiptRow.fingerprint !== input.fingerprint) {
              release();
              throw new DraftError(409, {
                error: "ATTACHMENT_KEY_REUSED",
                message: "This Idempotency-Key was used for a different upload.",
              });
            }
            const earlier = readAttachment(db, receiptRow.file_id);
            if (earlier && earlier.state === "stored") {
              release();
              return { file: toAttachmentFile(earlier), replay: true };
            }
            // The earlier file is gone: its receipt must not acknowledge it. Store afresh.
            db.query(
              "DELETE FROM attachment_receipts WHERE draft_id = ? AND idempotency_key = ?",
            ).run(draftId, input.idempotencyKey);
          }
          const row = readDraft(draftId);
          if (row?.deleted_at != null) {
            release();
            throw deleted(row);
          }
          if (!reservation)
            throw attachmentInvalid("The upload's reservation is gone; upload it again.");
          if (!FILE_ID.test(input.file.fileId) || input.file.bytes <= 0) {
            release();
            throw attachmentInvalid("The file is empty.");
          }
          if (input.file.bytes > maxFileBytes) {
            release();
            throw new DraftError(413, {
              error: "ATTACHMENT_TOO_LARGE",
              message: "Files can be up to 25 MB each.",
              limit: maxFileBytes,
              bound: "file",
            });
          }
          const envelope = draftEnvelope(db, draftId, at);
          if (envelope.count >= maxFiles) {
            release();
            throw new DraftError(413, {
              error: "ATTACHMENT_TOO_LARGE",
              message: `Up to ${maxFiles} attachments per message.`,
              limit: maxFiles,
              bound: "draftCount",
            });
          }
          if (envelope.bytes + input.file.bytes > maxFilesBytes) {
            release();
            throw new DraftError(413, {
              error: "ATTACHMENT_TOO_LARGE",
              message: "These attachments are too large together.",
              limit: maxFilesBytes,
              bound: "draftFiles",
            });
          }
          // The real size replaces the reservation; it may be larger than declared.
          if (poolCharged(db) - reservation.bytes + input.file.bytes > poolBytes) {
            release();
            throw poolFull();
          }
          release();
          insertAttachment(db, draftId, input.file, principalId, at);
          db.query(
            "INSERT INTO attachment_receipts (draft_id, idempotency_key, fingerprint, file_id, created_at) VALUES (?, ?, ?, ?, ?)",
          ).run(draftId, input.idempotencyKey, input.fingerprint, input.file.fileId, at);
          db.query(
            `DELETE FROM attachment_receipts WHERE draft_id = ?1 AND idempotency_key NOT IN (
             SELECT idempotency_key FROM attachment_receipts WHERE draft_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT ${RECEIPTS_PER_DRAFT})`,
          ).run(draftId);
          return { file: toAttachmentFile(readAttachment(db, input.file.fileId)!), replay: false };
        })
        .immediate();
    },

    releaseReservation(reservationId) {
      db.query("DELETE FROM attachment_reservations WHERE reservation_id = ?").run(reservationId);
    },

    discardReservations(instanceId) {
      db.query("DELETE FROM attachment_reservations WHERE instance_id <> ?").run(instanceId);
    },

    correctPoolTotal() {
      return db.transaction(() => correctPoolTotal(db, now())).immediate();
    },

    sweepMark() {
      return db.transaction(() => markForDeletion(db, now())).immediate();
    },

    sweepForget(fileIds) {
      db.transaction(() => forgetDeleted(db, fileIds)).immediate();
    },

    markMissing(fileIds) {
      db.transaction(() => {
        for (const id of fileIds)
          db.query(
            "UPDATE attachment_files SET state = 'missing' WHERE file_id = ? AND state = 'stored'",
          ).run(id);
      }).immediate();
    },

    adoptOrphan(file) {
      db.transaction(() => {
        const at = now();
        if (readAttachment(db, file.fileId)) return;
        if (file.foundPhotos) insertFoundSet(db, file.fileId, file.foundPhotos, at);
        else insertAttachment(db, "", file, "host", at);
        db.query(
          "UPDATE attachment_files SET ever_referenced = 1, unreferenced_since = ? WHERE file_id = ?",
        ).run(at, file.fileId);
      }).immediate();
    },

    releaseSession(sessionId) {
      db.transaction(() => releaseMessageRefs(db, sessionId, now())).immediate();
    },

    carryAttachments({ sourceSessionId, sessionId, fileIds }) {
      return db
        .transaction(() => {
          const at = now();
          const carried: string[] = [];
          // Re-checked in the write's own transaction: a sweep cannot have marked a file the source still references.
          for (const [id, file] of readAttachments(db, [...new Set(fileIds)])) {
            if (file.state !== "stored") continue;
            if (
              !db
                .query(
                  "SELECT 1 FROM attachment_refs WHERE file_id = ? AND owner = 'message' AND owner_id = ?",
                )
                .get(id, sourceSessionId)
            )
              continue;
            addRef(db, id, "message", sessionId, at);
            carried.push(id);
          }
          return carried;
        })
        .immediate();
    },

    recordAttachmentRead(read) {
      const at = now();
      db.transaction(() => insertAttachmentRead(db, read, at)).immediate();
      return { at };
    },

    attachmentReads(sessionId) {
      return listAttachmentReads(db, sessionId);
    },

    attachments(fileIds) {
      return readAttachments(db, fileIds);
    },

    attachmentRef,
    photoSetsUnchanged,

    attachmentUploadedBy(fileId, principalId) {
      return attachmentUploadedBy(db, fileId, principalId);
    },

    attachmentReferenced(fileId) {
      return hasAnyRef(db, fileId);
    },

    attachmentInventory() {
      return db
        .query("SELECT file_id AS fileId, state, kind FROM attachment_files")
        .all() as Array<{
        fileId: string;
        state: string;
        kind: string;
      }>;
    },
  };
  // A write that finds the pool's total missing has rolled back. The repair commits on its own before the write
  // runs again, so a refusal then keeps it, and no later write adds the originals up (#6886).
  const repairing = DRAFT_WRITE_METHODS.map((method) => {
    const write = store[method] as (...args: unknown[]) => unknown;
    return [
      method,
      (...args: unknown[]) => {
        try {
          return write.apply(store, args);
        } catch (error) {
          if (!(error instanceof PoolTotalMissing)) throw error;
          const corrected = store.correctPoolTotal();
          if (corrected) options.onPoolCorrected?.(corrected);
          return write.apply(store, args);
        }
      },
    ];
  });
  return { ...store, ...(Object.fromEntries(repairing) as Pick<DraftStore, DraftWrite>) };
}
