import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import {
  ATTACHMENT_DIR,
  ATTACHMENT_GRACE_MS,
  ATTACHMENT_MAX_FILE_BYTES,
  ATTACHMENT_UNBOUND_TTL_MS,
  type AttachmentFile,
  type AttachmentKind,
  type AttachmentReader,
  type PhotoSetState,
  type SharedFileMeta,
} from "@schlessera/brain-ui-sdk/protocol";
import type {
  AttachmentReadOutcome,
  AttachmentReadResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { principalAccount, sameAccount } from "../middleware/account-partition.js";

/**
 * Ownership and accounting records of composer originals (#3153,
 * docs/plans/chat-attachments.md §6.3–6.7). Every function here runs inside a
 * caller's transaction: the draft store's, on the write worker, so a save, an
 * acceptance and a sweep mark see one serialized state.
 *
 * Reference owners: `draft` (owner_id = draft id, the current revision's
 * binding), `outgoing` (owner_id = draft id; every file any of the draft's
 * outgoing snapshots owns) and `message` (owner_id = session id).
 */

export type AttachmentOwner = "draft" | "outgoing" | "message";

export interface AttachmentRow {
  file_id: string;
  draft_id: string;
  sha256: string;
  bytes: number;
  stored_name: string;
  incoming_name: string | null;
  media_type: string;
  kind: AttachmentKind;
  reader: AttachmentReader;
  track_rejected: 0 | 1;
  track_json: string | null;
  state: "stored" | "deleting" | "missing";
  created_at: number;
  ever_referenced: 0 | 1;
  unreferenced_since: number | null;
  /** The set's own record, when `kind` is `photo-set` (#6581). */
  photo_set?: PhotoSetRow;
}

/** What the `photo_set*` tables say about one set. */
interface PhotoSetRow {
  state: PhotoSetState;
  session_id: string | null;
  /** Photos stored now. */
  count: number;
  /** The highest number ever used, a deleted photo's included. */
  last_number: number;
  /** Contact sheets stored now, and the most photos on one of them (#6584). */
  sheets: number;
  photos_per_sheet: number;
}

/** What the upload route hands over once the bytes are published. */
export interface NewAttachment {
  fileId: string;
  sha256: string;
  bytes: number;
  storedName: string;
  incomingName: string | null;
  mediaType: string;
  kind: AttachmentKind;
  reader: AttachmentReader;
  trackRejected: boolean;
  track: SharedFileMeta | null;
  /** Boot only: the photos a set directory without a record holds (#6581). */
  foundPhotos?: import("./photo-sets.js").FoundPhoto[];
}

export const FILE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

const COLUMNS =
  "file_id, draft_id, sha256, bytes, stored_name, incoming_name, media_type, kind, reader, track_rejected, track_json, state, created_at, ever_referenced, unreferenced_since";

/** What a photo set is called; its photos have their own names inside its directory. */
export const PHOTO_SET_NAME = "Photo set";

export function attachmentPath(fileId: string, name: string): string {
  return `${ATTACHMENT_DIR}/${fileId}/${name}`;
}

export function toAttachmentFile(row: AttachmentRow): AttachmentFile {
  if (row.photo_set) {
    return {
      fileId: row.file_id,
      name: row.stored_name,
      path: `${ATTACHMENT_DIR}/${row.file_id}`,
      mediaType: row.media_type,
      // The range a client before #6581 accepts; one outside it would cost that client the whole draft or message.
      bytes: Math.min(Math.max(row.bytes, 1), ATTACHMENT_MAX_FILE_BYTES),
      sha256: row.sha256,
      kind: row.kind,
      reader: row.reader,
      photoSet: {
        state: row.photo_set.state,
        count: row.photo_set.count,
        bytes: row.bytes,
        lastNumber: row.photo_set.last_number,
        ...(row.photo_set.sheets
          ? {
              sheets: {
                count: row.photo_set.sheets,
                photosPerSheet: row.photo_set.photos_per_sheet,
              },
            }
          : {}),
      },
    };
  }
  let track: SharedFileMeta | undefined;
  if (row.track_json) {
    try {
      track = JSON.parse(row.track_json) as SharedFileMeta;
    } catch {
      /* A corrupt record claims no track. */
    }
  }
  return {
    fileId: row.file_id,
    name: row.stored_name,
    ...(row.incoming_name ? { incomingName: row.incoming_name } : {}),
    path: attachmentPath(row.file_id, row.stored_name),
    mediaType: row.media_type,
    bytes: row.bytes,
    sha256: row.sha256,
    kind: row.kind,
    reader: row.reader,
    ...(row.track_rejected ? { trackRejected: true as const } : {}),
    ...(track && row.kind === "track" ? { track } : {}),
  };
}

export function readAttachment(db: Database, fileId: string): AttachmentRow | null {
  const row = db
    .query(`SELECT ${COLUMNS} FROM attachment_files WHERE file_id = ?`)
    .get(fileId) as AttachmentRow | null;
  if (row?.kind === "photo-set")
    row.photo_set = db
      .query(
        `SELECT state, session_id,
          (SELECT COUNT(*) FROM photo_set_photos p WHERE p.file_id = s.file_id AND p.deleted = 0) AS count,
          (SELECT COALESCE(MAX(number), 0) FROM photo_set_photos p WHERE p.file_id = s.file_id) AS last_number,
          (SELECT COUNT(*) FROM photo_set_sheets c WHERE c.file_id = s.file_id) AS sheets,
          (SELECT COALESCE(MAX(json_array_length(photos)), 0) FROM photo_set_sheets c WHERE c.file_id = s.file_id) AS photos_per_sheet
         FROM photo_sets s WHERE file_id = ?`,
      )
      .get(fileId) as PhotoSetRow;
  return row;
}

export function readAttachments(
  db: Database,
  fileIds: readonly string[],
): Map<string, AttachmentRow> {
  const rows = new Map<string, AttachmentRow>();
  for (const id of fileIds) {
    const row = readAttachment(db, id);
    if (row) rows.set(id, row);
  }
  return rows;
}

/**
 * Whether `principalId` may read original `fileId` back (#5948): the account that uploaded it (`created_by`, with the
 * durable account stored beside it, by the host's account rule, `sameAccount`), or an account that may act on a chat
 * whose sent message names it (`owns`, the rule every route naming a session asks). The stored account keeps an owner
 * login's upload the owner's after that login is pruned; an uploader gone with none stored is unknown and matches only
 * itself. A draft's or an outgoing snapshot's reference names no chat: only its uploader's account reads it. Anyone
 * else is told the file is unknown. Throws when a record cannot be read.
 */
export function attachmentReadableBy(
  db: Database,
  fileId: string,
  principalId: string,
  owns: (sessionId: string, principalId: string) => boolean,
): boolean {
  if (attachmentUploadedBy(db, fileId, principalId)) return true;
  if (!db.query("SELECT 1 FROM attachment_files WHERE file_id = ?").get(fileId)) return false;
  const chats = db
    .query("SELECT owner_id FROM attachment_refs WHERE file_id = ? AND owner = 'message'")
    .all(fileId) as { owner_id: string }[];
  return chats.some((chat) => owns(chat.owner_id, principalId));
}

/**
 * Whether original `fileId` was uploaded by `principalId`'s account (#5948's first rule alone): its uploader, or the
 * durable account stored beside it, by the host's account rule (`sameAccount`). A handoff carries only these (#5708):
 * a chat's reference to an original is not enough. Throws when the record cannot be read.
 */
export function attachmentUploadedBy(db: Database, fileId: string, principalId: string): boolean {
  const row = db
    .query("SELECT created_by, created_by_account FROM attachment_files WHERE file_id = ?")
    .get(fileId) as { created_by: string; created_by_account: string | null } | null;
  return (
    !!row &&
    sameAccount(db, { principalId: row.created_by, account: row.created_by_account }, principalId)
  );
}

export function hasAnyRef(db: Database, fileId: string): boolean {
  return db.query("SELECT 1 FROM attachment_refs WHERE file_id = ? LIMIT 1").get(fileId) !== null;
}

/**
 * Replace one owner's references with exactly `fileIds`. The caller has
 * already checked that each new file is `stored` with the right lineage, in
 * this same transaction, so a file the sweep marked cannot be bound. A file
 * left with no reference starts its seven-day clock now.
 */
export function setRefs(
  db: Database,
  owner: AttachmentOwner,
  ownerId: string,
  fileIds: readonly string[],
  at: number,
): void {
  const previous = (
    db
      .query("SELECT file_id FROM attachment_refs WHERE owner = ? AND owner_id = ?")
      .all(owner, ownerId) as { file_id: string }[]
  ).map((r) => r.file_id);
  const keep = new Set(fileIds);
  for (const id of previous) {
    if (keep.has(id)) continue;
    db.query("DELETE FROM attachment_refs WHERE file_id = ? AND owner = ? AND owner_id = ?").run(
      id,
      owner,
      ownerId,
    );
    if (!hasAnyRef(db, id))
      db.query("UPDATE attachment_files SET unreferenced_since = ? WHERE file_id = ?").run(at, id);
  }
  for (const id of fileIds) addRef(db, id, owner, ownerId, at);
}

/** Insert one reference. Rebinding cancels any pending collection. */
export function addRef(
  db: Database,
  fileId: string,
  owner: AttachmentOwner,
  ownerId: string,
  at: number,
): void {
  db.query(
    "INSERT OR IGNORE INTO attachment_refs (file_id, owner, owner_id, created_at) VALUES (?, ?, ?, ?)",
  ).run(fileId, owner, ownerId, at);
  db.query(
    "UPDATE attachment_files SET ever_referenced = 1, unreferenced_since = NULL WHERE file_id = ?",
  ).run(fileId);
}

/**
 * The files counted against one draft's envelope at upload: everything its
 * current revision references, plus uploads for it that no save has bound yet
 * and that are still inside their one-hour window. So a burst of uploads
 * cannot exceed the envelope before a save names them. Files its outgoing
 * snapshots own are not counted: each snapshot is its own message, checked
 * against the envelope when a save lists it, and the newer composer revision
 * keeps a whole envelope of its own (#3588). A photo set counts as one file
 * from its first photo, and its bytes against its own limit only (#6581).
 */
export function draftEnvelope(
  db: Database,
  draftId: string,
  at: number,
): { count: number; bytes: number } {
  const row = db
    .query(
      `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN kind = 'photo-set' THEN 0 ELSE bytes END), 0) AS b FROM attachment_files f
     WHERE f.draft_id = ?1 AND f.state = 'stored' AND (
       EXISTS (SELECT 1 FROM attachment_refs r WHERE r.file_id = f.file_id AND r.owner = 'draft' AND r.owner_id = ?1)
       OR (f.ever_referenced = 0 AND f.created_at >= ?2 AND f.kind <> 'photo-set'
           AND NOT EXISTS (SELECT 1 FROM attachment_refs r WHERE r.file_id = f.file_id)))`,
    )
    .get(draftId, at - ATTACHMENT_UNBOUND_TTL_MS) as { n: number; b: number };
  return { count: row.n, bytes: row.b };
}

/**
 * Everything the attachment pool charges: every recorded original in any
 * state (grace-period and missing ones included), every live reservation and
 * the legacy draft image BLOBs. There is no persisted derivative yet.
 *
 * The originals' share is `attachment_pool`'s stored total, which triggers
 * keep in step with `attachment_files` (#6886). Should that row be missing,
 * this throws `PoolTotalMissing`: an unknown total never reads as an empty
 * pool, and the caller repairs it once instead of adding the originals up here.
 */
export function poolCharged(db: Database): number {
  const row = db
    .query(
      `SELECT (SELECT bytes FROM attachment_pool WHERE id = 1)
          + (SELECT COALESCE(SUM(bytes), 0) FROM attachment_reservations)
          + (SELECT COALESCE(SUM(size_bytes), 0) FROM session_draft_attachments) AS total`,
    )
    .get() as { total: number | null };
  if (row.total === null) throw new PoolTotalMissing();
  return row.total;
}

/** The pool's stored total is gone. `correctPoolTotal` restores it, then the read or write runs again. */
export class PoolTotalMissing extends Error {
  constructor() {
    super("The attachment pool's stored total is missing.");
  }
}

export interface PoolCorrection {
  /** The stored total found, or null when it was missing. */
  from: number | null;
  to: number;
}

/**
 * Recompute the stored total from the originals themselves. A wrong or missing
 * one is corrected and the row records when and by how much; null when it was right.
 */
export function correctPoolTotal(db: Database, at: number): PoolCorrection | null {
  const { stored, actual } = db
    .query(
      `SELECT (SELECT bytes FROM attachment_pool WHERE id = 1) AS stored,
         (SELECT COALESCE(SUM(bytes), 0) FROM attachment_files) AS actual`,
    )
    .get() as { stored: number | null; actual: number };
  if (stored === actual) return null;
  db.query(
    `INSERT INTO attachment_pool (id, bytes, corrected_at, corrected_bytes) VALUES (1, ?1, ?2, ?3)
     ON CONFLICT (id) DO UPDATE SET bytes = ?1, corrected_at = ?2, corrected_bytes = ?3`,
  ).run(actual, at, actual - (stored ?? 0));
  return { from: stored, to: actual };
}

/**
 * Tell the owner a committed correction happened, once, in the same line wherever it was found: at `startup`, by a
 * `write` or by a photo set's `read`. Sizes only. A log that fails never fails what found the total wrong.
 */
export function logPoolCorrection(
  log: Logger | undefined,
  { from, to }: PoolCorrection,
  callSite: "startup" | "write" | "read",
): void {
  try {
    log?.emit({
      severityText: "WARN",
      body: "the attachment pool's stored total was wrong and was corrected",
      attributes: {
        "attachment_pool.missing": from === null,
        "attachment_pool.stored_bytes": from ?? 0,
        "attachment_pool.actual_bytes": to,
        "attachment_pool.call_site": callSite,
      },
    });
  } catch {
    // `attachment_pool` keeps the correction itself.
  }
}

/**
 * Original bytes live drafts and their outgoing snapshots reference (the draft
 * sub-limit's share), each file once. It starts from those references, so an
 * original only a sent message keeps is never read (#6885).
 */
export function draftReferencedBytes(db: Database): number {
  const row = db
    .query(
      `SELECT COALESCE(SUM(bytes), 0) AS total FROM attachment_files
     WHERE file_id IN (SELECT file_id FROM attachment_refs WHERE owner IN ('draft', 'outgoing'))`,
    )
    .get() as { total: number };
  return row.total;
}

export function insertAttachment(
  db: Database,
  draftId: string,
  file: NewAttachment,
  principalId: string,
  at: number,
): void {
  db.query(
    `INSERT INTO attachment_files (file_id, draft_id, sha256, bytes, stored_name, incoming_name, media_type, kind, reader,
       track_rejected, track_json, state, created_at, created_by, created_by_account, ever_referenced, unreferenced_since)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'stored', ?, ?, ?, 0, NULL)`,
  ).run(
    file.fileId,
    draftId,
    file.sha256,
    file.bytes,
    file.storedName,
    file.incomingName,
    file.mediaType,
    file.kind,
    file.reader,
    file.trackRejected ? 1 : 0,
    file.track ? JSON.stringify(file.track) : null,
    at,
    principalId,
    // The uploader's durable account, from its own principal row (#5948, as #3962 stores it beside a chat's records).
    principalAccount(db, principalId),
  );
}

/**
 * Sweep step 1 (§6.7): in the caller's immediate transaction, re-select the
 * eligible files, confirm each has no reference, and mark it `deleting`. A
 * marked file can never be bound again. Files left `deleting` by an earlier
 * run (a restart between mark and unlink) are returned again.
 */
export function markForDeletion(
  db: Database,
  at: number,
): Array<{ fileId: string; state: "deleting" | "missing" }> {
  const eligible = db
    .query(
      `SELECT file_id, state FROM attachment_files f
     WHERE state IN ('stored', 'missing')
       AND NOT EXISTS (SELECT 1 FROM attachment_refs r WHERE r.file_id = f.file_id)
       AND ((ever_referenced = 0 AND created_at < ?1)
         OR (ever_referenced = 1 AND unreferenced_since IS NOT NULL AND unreferenced_since < ?2))`,
    )
    .all(at - ATTACHMENT_UNBOUND_TTL_MS, at - ATTACHMENT_GRACE_MS) as {
    file_id: string;
    state: "stored" | "missing";
  }[];
  const marked: Array<{ fileId: string; state: "deleting" | "missing" }> = [];
  for (const row of eligible) {
    // Re-checked per row inside the same transaction: a reference inserted
    // since the select would already have been serialized before it.
    if (hasAnyRef(db, row.file_id)) continue;
    if (row.state === "stored")
      db.query(
        "UPDATE attachment_files SET state = 'deleting' WHERE file_id = ? AND state = 'stored'",
      ).run(row.file_id);
    marked.push({ fileId: row.file_id, state: row.state === "missing" ? "missing" : "deleting" });
  }
  const leftover = db
    .query("SELECT file_id FROM attachment_files WHERE state = 'deleting'")
    .all() as { file_id: string }[];
  for (const { file_id } of leftover)
    if (!marked.some((m) => m.fileId === file_id))
      marked.push({ fileId: file_id, state: "deleting" });
  return marked;
}

/** Sweep step 2's record half: forget files whose directory is gone. */
export function forgetDeleted(db: Database, fileIds: readonly string[]): void {
  for (const id of fileIds) {
    const gone =
      db
        .query(
          "DELETE FROM attachment_files WHERE file_id = ? AND state IN ('deleting', 'missing')",
        )
        .run(id).changes > 0;
    db.query("DELETE FROM attachment_receipts WHERE file_id = ?").run(id);
    if (gone)
      for (const table of [
        "attachment_reads",
        "photo_sets",
        "photo_set_photos",
        "photo_set_sheets",
      ])
        db.query(`DELETE FROM ${table} WHERE file_id = ?`).run(id);
  }
}

/**
 * Remove a deleted chat's `message` references, starting the seven-day clock
 * of each original nothing else references, and its read records.
 */
export function releaseMessageRefs(db: Database, sessionId: string, at: number): void {
  setRefs(db, "message", sessionId, [], at);
  db.query("DELETE FROM attachment_reads WHERE session_id = ?").run(sessionId);
}

/** One recorded `read_attachment` call (#3154). Internal and UI data only; never provider context. */
export interface AttachmentReadRecord {
  fileId: string;
  sessionId: string;
  turnId: string;
  outcome: Exclude<AttachmentReadOutcome, "refused">;
  scope: AttachmentReadResult["scope"] | null;
}

/** The client-facing shape of one recorded read (#3589): no session, since the caller asked for one. */
export function toAttachmentReadEntry(
  read: AttachmentReadRecord & { at: number },
): import("@schlessera/brain-ui-sdk/protocol").AttachmentReadEntry {
  return {
    fileId: read.fileId,
    turnId: read.turnId,
    outcome: read.outcome,
    scope: read.scope ?? null,
    at: read.at,
  };
}

export function insertAttachmentRead(db: Database, read: AttachmentReadRecord, at: number): void {
  db.query(
    "INSERT INTO attachment_reads (file_id, session_id, turn_id, outcome, scope_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    read.fileId,
    read.sessionId,
    read.turnId,
    read.outcome,
    read.scope ? JSON.stringify(read.scope) : null,
    at,
  );
}

/**
 * The recorded reads of one session's originals, oldest first: only of files a
 * `message` reference of that same session still names, so a read never shows
 * on a chat that was not sent the file.
 */
export function listAttachmentReads(
  db: Database,
  sessionId: string,
): Array<AttachmentReadRecord & { at: number }> {
  const rows = db
    .query(`SELECT a.file_id, a.session_id, a.turn_id, a.outcome, a.scope_json, a.created_at FROM attachment_reads a
     WHERE a.session_id = ?1 AND EXISTS (SELECT 1 FROM attachment_refs r WHERE r.file_id = a.file_id AND r.owner = 'message' AND r.owner_id = ?1)
     ORDER BY a.rowid`)
    .all(sessionId) as Array<{
    file_id: string;
    session_id: string;
    turn_id: string;
    outcome: AttachmentReadRecord["outcome"];
    scope_json: string | null;
    created_at: number;
  }>;
  return rows.map((r) => {
    let scope: AttachmentReadRecord["scope"] = null;
    try {
      scope = r.scope_json ? (JSON.parse(r.scope_json) as AttachmentReadRecord["scope"]) : null;
    } catch {
      /* A corrupt row claims no scope. */
    }
    return {
      fileId: r.file_id,
      sessionId: r.session_id,
      turnId: r.turn_id,
      outcome: r.outcome,
      scope,
      at: r.created_at,
    };
  });
}
