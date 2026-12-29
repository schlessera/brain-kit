/**
 * What the host web tools keep of one conversation's results (#2766), in the
 * UI database (`web_results`, `web_result_objects`, migration 140), written on
 * the write worker and read on the reader. It is operational state with a
 * finite life: never `brain.db`, never the provider-facing conversation.
 *
 * - Every handle the broker issues has a row, owned by exactly one principal
 *   and session. A read names that owner; a row of any other owner is
 *   answered as if it did not exist.
 * - A result past its retention, dropped for a quota, made under another web
 *   configuration or credential, or never small enough to keep is told apart
 *   for its own owner only. None of these is ever searched for again here.
 * - Quotas evict oldest first: a session's own, then the host's. A row that
 *   lost its result stays for a day, so its owner is told why.
 *
 * Decision: docs/decisions/web-result-retention.md.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";

export interface WebResultOwner {
  principalId: string;
  sessionId: string;
}

export interface WebResultLimits {
  /** How long a stored result stays readable, from when the executor made it. */
  retentionMs: number;
  /** Stored bytes one conversation may hold. */
  sessionBytes: number;
  /** Stored bytes the host holds for every conversation together. */
  totalBytes: number;
  /** Results one conversation keeps; the oldest is dropped first. */
  handles: number;
}

/**
 * The most a result may be retained: the pinned extension refuses to restore
 * anything an hour old, and the host never rewrites a result's own time.
 */
export const WEB_RESULT_MAX_RETENTION_MS = 60 * 60 * 1000;

export const WEB_RESULT_LIMITS: Readonly<WebResultLimits> = Object.freeze({
  retentionMs: WEB_RESULT_MAX_RETENTION_MS,
  sessionBytes: 16 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024,
  handles: 64,
});

/** How long a row outlives its result, so its owner is told what became of it. */
const TOMBSTONE_MS = 24 * 60 * 60 * 1000;
/** Rows one conversation has at most, with and without a result. */
const SESSION_ROWS = 256;

const entry = z.strictObject({
  handle: z.string().min(1).max(200),
  upstream: z.string().min(1).max(200),
  tool: z.string().min(1).max(64),
  turnId: z.string().min(1).max(2048),
  toolCallId: z.string().min(1).max(2048),
  revision: z.string().min(1).max(200),
  /** When the executor made it. */
  madeAt: z.number().int().nonnegative(),
  /** The executor's record as JSON; null when only the live executor holds it. */
  data: z.string().min(2).nullable(),
});
export type WebResultEntry = z.infer<typeof entry>;

/** A handle as its own owner may know it; undefined is any handle that is not theirs. */
export type WebResultState = "kept" | "live" | "expired" | "evicted" | "changed";

export interface StoredWebResult {
  handle: string;
  upstream: string;
  data: string;
}

export const url = import.meta.url;
export function setup(db: Database, limits: WebResultLimits) {
  const drop = db.query("UPDATE web_results SET state = ?, object_id = NULL WHERE rowid = ?");
  const bytesOf = db.query(
    `SELECT COALESCE(SUM(bytes), 0) AS bytes FROM web_result_objects WHERE id IN
       (SELECT object_id FROM web_results WHERE principal_id = ? AND session_id = ?)`,
  );
  const totalBytes = db.query("SELECT COALESCE(SUM(bytes), 0) AS bytes FROM web_result_objects");
  const oldestOf = db.query(
    `SELECT rowid AS id FROM web_results
     WHERE principal_id = ? AND session_id = ? AND object_id IS NOT NULL ORDER BY created_at, rowid LIMIT 1`,
  );
  const oldest = db.query(
    "SELECT rowid AS id FROM web_results WHERE object_id IS NOT NULL ORDER BY created_at, rowid LIMIT 1",
  );
  const evictWhile = (over: () => boolean, next: () => { id: number } | null) => {
    while (over()) {
      const row = next();
      if (!row) return;
      drop.run("evicted", row.id);
    }
  };
  const clean = (when: number) => {
    db.query(
      "UPDATE web_results SET state = 'expired', object_id = NULL WHERE expires_at <= ? AND state IN ('kept', 'live')",
    ).run(when);
    db.query("DELETE FROM web_results WHERE expires_at <= ?").run(when - TOMBSTONE_MS);
  };
  const bound = (owner: WebResultOwner) => {
    const { principalId, sessionId } = owner;
    db.query(
      `UPDATE web_results SET state = 'evicted', object_id = NULL WHERE rowid IN
         (SELECT rowid FROM web_results WHERE principal_id = ? AND session_id = ? AND state IN ('kept', 'live')
          ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
    ).run(principalId, sessionId, limits.handles);
    db.query(
      `DELETE FROM web_results WHERE rowid IN
         (SELECT rowid FROM web_results WHERE principal_id = ? AND session_id = ?
          ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
    ).run(principalId, sessionId, SESSION_ROWS);
    evictWhile(
      () => (bytesOf.get(principalId, sessionId) as { bytes: number }).bytes > limits.sessionBytes,
      () => oldestOf.get(principalId, sessionId) as { id: number } | null,
    );
    evictWhile(
      () => (totalBytes.get() as { bytes: number }).bytes > limits.totalBytes,
      () => oldest.get() as { id: number } | null,
    );
  };
  return {
    /**
     * Records issued handles, each with its result where the executor reported
     * one, then applies expiry and the quotas. A handle recorded as `live` is
     * completed by a later save that has the result. A retired chat refuses.
     */
    save(owner: WebResultOwner, input: WebResultEntry[], when: number): void {
      const entries = z.array(entry).max(64).parse(input);
      db.transaction(() => {
        assertLive(db, [["session", owner.sessionId]]);
        clean(when);
        for (const value of entries) {
          const expires = Math.min(value.madeAt, when) + limits.retentionMs;
          const bytes = value.data === null ? 0 : Buffer.byteLength(value.data);
          // One result larger than a whole quota would only evict everything else for nothing.
          const keep =
            value.data !== null &&
            expires > when &&
            bytes <= Math.min(limits.sessionBytes, limits.totalBytes);
          const known = db
            .query(
              "SELECT state FROM web_results WHERE principal_id = ? AND session_id = ? AND handle = ?",
            )
            .get(owner.principalId, owner.sessionId, value.handle) as { state: string } | null;
          if (known && (known.state !== "live" || !keep)) continue;
          const object = keep
            ? (
                db
                  .query("INSERT INTO web_result_objects (bytes, data) VALUES (?, ?) RETURNING id")
                  .get(bytes, value.data) as { id: number }
              ).id
            : null;
          if (known)
            db.query(
              "UPDATE web_results SET state = 'kept', object_id = ? WHERE principal_id = ? AND session_id = ? AND handle = ?",
            ).run(object, owner.principalId, owner.sessionId, value.handle);
          else
            db.query(
              `INSERT INTO web_results (principal_id, session_id, handle, upstream_id, tool, turn_id, tool_call_id,
                 revision, state, object_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              owner.principalId,
              owner.sessionId,
              value.handle,
              value.upstream,
              value.tool,
              value.turnId,
              value.toolCallId,
              value.revision,
              object === null ? "live" : "kept",
              object,
              when,
              expires,
            );
        }
        bound(owner);
      }).immediate();
    },
    /** Removes every result past its retention, and rows a day past it. */
    sweep(when: number): void {
      db.transaction(() => clean(when)).immediate();
    },
  };
}

export interface WebResultStore {
  /** What this owner's handle is now; undefined when it is not theirs. */
  state(owner: WebResultOwner, handle: string, revision: string): WebResultState | undefined;
  /** This owner's readable results made under `revision`, oldest first. */
  load(owner: WebResultOwner, revision: string): StoredWebResult[];
  save(owner: WebResultOwner, entries: WebResultEntry[]): Promise<void>;
  sweep(): Promise<void>;
}

export function createWebResultStore(
  db: Database,
  options: { limits?: Partial<WebResultLimits>; writer?: SqliteWriter; now?: () => number } = {},
): WebResultStore {
  const limits: WebResultLimits = { ...WEB_RESULT_LIMITS, ...options.limits };
  limits.retentionMs = Math.min(limits.retentionMs, WEB_RESULT_MAX_RETENTION_MS);
  const now = options.now ?? Date.now;
  const call = procedureCaller(db, { url, setup }, limits, options.writer);
  return {
    state(owner, handle, revision) {
      const row = db
        .query(
          "SELECT state, revision, expires_at FROM web_results WHERE principal_id = ? AND session_id = ? AND handle = ?",
        )
        .get(owner.principalId, owner.sessionId, handle) as {
        state: Exclude<WebResultState, "changed">;
        revision: string;
        expires_at: number;
      } | null;
      if (!row) return undefined;
      if (row.state === "evicted") return "evicted";
      if (row.state === "expired" || row.expires_at <= now()) return "expired";
      return row.revision === revision ? row.state : "changed";
    },
    load(owner, revision) {
      return db
        .query(
          `SELECT r.handle, r.upstream_id AS upstream, o.data FROM web_results r
           JOIN web_result_objects o ON o.id = r.object_id
           WHERE r.principal_id = ? AND r.session_id = ? AND r.revision = ? AND r.expires_at > ?
           ORDER BY r.created_at, r.rowid`,
        )
        .all(owner.principalId, owner.sessionId, revision, now()) as StoredWebResult[];
    },
    save: (owner, entries) =>
      call("save", { principalId: owner.principalId, sessionId: owner.sessionId }, entries, now()),
    sweep: () => call("sweep", now()),
  };
}
