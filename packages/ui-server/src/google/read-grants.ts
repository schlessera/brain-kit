/**
 * Session-only read authority. Deliberately independent of write allowances and taint.
 * The chat's Google read display state lives beside it, owned by the chat the same way:
 * the answered dialog, and the names its own Gmail results gave (#5268).
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  GOOGLE_READ_APPROVAL_ITEM_SCHEMA,
  GOOGLE_READ_OPERATIONS,
  GOOGLE_CALENDAR_ANSWERED_SCHEMA,
  type GoogleCalendarAnswered,
  GOOGLE_READ_ANSWERED_SCHEMA,
  type GoogleReadAnswered,
  type GoogleReadApprovalItem,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";
import { leaseLapsed } from "./host-lease.js";

export const GOOGLE_READ_GRANT_LIMITS = Object.freeze({
  lifetimeMs: 24 * 60 * 60_000,
  requests: 100,
});
const id = z.string().min(1).max(2048);
const contextSchema = z.strictObject({
  sessionId: id,
  principalId: id,
  brainId: id,
  accountIdentity: id,
  hostEpoch: id,
  policyHash: id,
  now: z.number().int().nonnegative(),
  authorized: z.boolean(),
});
export type GoogleReadGrantContext = z.infer<typeof contextSchema>;
type Operation = (typeof GOOGLE_READ_OPERATIONS)[number];
interface GrantRow {
  id: string;
  session_id: string;
  principal_id: string;
  brain_id: string;
  account_identity: string;
  operation: Operation;
  host_epoch: string;
  policy_hash: string;
  granted_at: number;
  expires_at: number;
  answered_count: number;
  /** The brain's policy count when it was issued (#5604 item 47). */
  policy_generation: number;
}
const scope = (c: GoogleReadGrantContext) =>
  [c.sessionId, c.principalId, c.brainId, c.accountIdentity] as const;

/** At most this many named items are kept per chat; the oldest go first (#5268). */
export const GOOGLE_READ_ITEM_LIMITS = Object.freeze({ perSession: 1000 });
const calendarScope = contextSchema.pick({
  sessionId: true,
  principalId: true,
  brainId: true,
  accountIdentity: true,
});
export type CalendarScope = z.infer<typeof calendarScope>;
const calendarRecord = z
  .strictObject({
    handle: z.string().regex(/^(?:cal|ev)_[A-Za-z0-9_-]{22}$/),
    calendarId: z.string().min(1).max(2048),
    eventId: z.string().min(1).max(2048).nullable(),
    item: GOOGLE_READ_APPROVAL_ITEM_SCHEMA.nullable(),
    refresh: z.literal(true).optional(),
  })
  .refine((row) => row.handle.startsWith("ev_") === (row.eventId !== null));
export type CalendarRecord = z.infer<typeof calendarRecord>;
const namedItem = GOOGLE_READ_APPROVAL_ITEM_SCHEMA.options[0];
export type GoogleReadNamedItem = z.infer<typeof namedItem>;
const itemKind = z.enum(["thread", "message"]);
const itemRecord = z.strictObject({
  kind: itemKind,
  id: z.string().min(1).max(256),
  item: namedItem,
});
/** One thread or message a chat's own successful Gmail result returned, with the names it gave. */
export type GoogleReadItemRecord = z.infer<typeof itemRecord>;
/**
 * Why a chat's record may lack a name one of its results gave (review F1): a write that failed, the per-chat
 * bound dropping the oldest, or a chat that began before the record. A gap is kept for the chat's life.
 */
export const GOOGLE_READ_ITEM_GAP_CAUSES = ["record_failed", "evicted", "predates_record"] as const;
export type GoogleReadItemGapCause = (typeof GOOGLE_READ_ITEM_GAP_CAUSES)[number];
const where = "session_id=? AND principal_id=? AND brain_id=? AND account_identity=?";
/**
 * The `code` of a select refused because no matching answer was pending (#5388). The refusal writes nothing,
 * and an error's own fields cross the write worker, so the caller can tell it from a lost reply.
 */
const NOT_PENDING = "google_read_answer_not_pending";
/** Why a selected answer never left (#5576), as its record carries it. */
export type GoogleReadWithheld = NonNullable<GoogleReadAnswered["withheld"]>;
const withheldMark = GOOGLE_READ_ANSWERED_SCHEMA.shape.withheld.unwrap();

function currentPrincipal(db: Database, c: GoogleReadGrantContext): boolean {
  return (
    c.authorized &&
    !!db
      .query(`SELECT 1 FROM principals WHERE id=? AND kind IN ('owner','ambient')
    AND revoked_at IS NULL AND expires_at>?`)
      .get(c.principalId, c.now)
  );
}

/** SQL for how many policy changes any host has seen for the brain bound at `?` (#5604 item 47): 0 before the first. */
const GENERATION =
  "COALESCE((SELECT generation FROM google_read_policy_changes WHERE brain_id=?),0)";
function currentGeneration(db: Database, brainId: string): number {
  return db
    .query<{ generation: number }, [string]>(`SELECT ${GENERATION} AS generation`)
    .get(brainId)!.generation;
}

export const url = import.meta.url;
export function setup(db: Database) {
  const insertGap = (
    sessionId: string,
    since: number,
    cause: GoogleReadItemGapCause,
    detail: string | null,
  ) =>
    db
      .query(
        "INSERT INTO google_read_item_gaps (session_id,since,cause,detail) VALUES(?,?,?,?) ON CONFLICT(session_id) DO NOTHING",
      )
      .run(sessionId, since, cause, detail);
  /**
   * The brain's policy changes so far, as every host has seen them (#5604 item 47). A host that sees the policy differ
   * from the one it last saw itself counts one more, so every grant issued before stops serving, another running
   * host's included. A host's first look, with no policy of its own to compare with, compares with the one each other
   * host saw last instead (#5604 item 72): the hash is the policy file's bytes, so any that differs is a change, and
   * with none that differs it is none. Answers the count, and how many grants the change this host saw voids (#5604
   * item 66): every host's issued under the count just before it.
   */
  function policyGeneration(c: GoogleReadGrantContext): { generation: number; voided: number } {
    const seen = db
      .query<{ policy_hash: string }, [string, string]>(
        "SELECT policy_hash FROM google_read_policy_views WHERE host_epoch=? AND brain_id=?",
      )
      .get(c.hostEpoch, c.brainId);
    const changed = seen
      ? seen.policy_hash !== c.policyHash
      : !!db
          .query<{ n: number }, [string, string, string]>(
            "SELECT 1 AS n FROM google_read_policy_views WHERE brain_id=? AND host_epoch<>? AND policy_hash<>? LIMIT 1",
          )
          .get(c.brainId, c.hostEpoch, c.policyHash);
    if (seen?.policy_hash !== c.policyHash) {
      if (changed)
        db.query(`INSERT INTO google_read_policy_changes (brain_id,generation,changed_at,host_epoch) VALUES (?,1,?,?)
          ON CONFLICT(brain_id) DO UPDATE SET generation=generation+1,changed_at=excluded.changed_at,
            host_epoch=excluded.host_epoch`).run(c.brainId, c.now, c.hostEpoch);
      db.query(`INSERT INTO google_read_policy_views (host_epoch,brain_id,policy_hash,seen_at) VALUES (?,?,?,?)
        ON CONFLICT(host_epoch,brain_id) DO UPDATE SET policy_hash=excluded.policy_hash,seen_at=excluded.seen_at`).run(
        c.hostEpoch,
        c.brainId,
        c.policyHash,
        c.now,
      );
    }
    const generation = currentGeneration(db, c.brainId);
    const voided = changed
      ? (
          db
            .query(
              "SELECT COUNT(*) AS voided FROM google_read_grants WHERE brain_id=? AND policy_generation=?",
            )
            .get(c.brainId, generation - 1) as { voided: number }
        ).voided
      : 0;
    return { generation, voided };
  }
  /**
   * This host's own grants that lost their authority go, and so do those issued before a policy change any host saw
   * (#5604 item 47). Another host's go only once its lease lapsed at `now`, or it never had one (#5604 item 30): a
   * running host checks its own, and none of them can serve this host's reads. Answers the brain's policy count, and
   * how many grants a policy change this host saw voided (#5604 item 66).
   */
  function reconcile(c: GoogleReadGrantContext): { generation: number; voided: number } {
    const seen = policyGeneration(c),
      generation = seen.generation;
    db.query(`DELETE FROM google_read_grants WHERE brain_id=? AND
      ((host_epoch=? AND (policy_hash<>? OR policy_generation<>? OR account_identity<>? OR expires_at<=?
      OR (principal_id=? AND ?=0) OR principal_id NOT IN
        (SELECT id FROM principals WHERE kind IN ('owner','ambient') AND revoked_at IS NULL AND expires_at>?)))
      OR (host_epoch<>? AND ${leaseLapsed("host_epoch")}))`).run(
      c.brainId,
      c.hostEpoch,
      c.policyHash,
      generation,
      c.accountIdentity,
      c.now,
      c.principalId,
      +c.authorized,
      c.now,
      c.hostEpoch,
      c.now,
    );
    return seen;
  }
  return {
    saveCalendarHandles(c: CalendarScope, rows: CalendarRecord[], now: number) {
      calendarScope.parse(c);
      z.array(calendarRecord).max(25).parse(rows);
      z.int().nonnegative().parse(now);
      db.transaction(() => {
        assertLive(db, [["session", c.sessionId]]);
        const insert = db.query(
          "INSERT INTO google_calendar_handles (session_id,principal_id,brain_id,account_identity,handle,calendar_id,event_id,item_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        );
        // An event may have appeared on several pages. Keep every surviving alias in this
        // chat current, without bringing back a handle purged or evicted during get_event.
        const refresh = db.query(
          `UPDATE google_calendar_handles SET item_json=? WHERE ${where} AND calendar_id=? AND event_id=?`,
        );
        const owner = [c.sessionId, c.principalId, c.brainId, c.accountIdentity] as const;
        for (const row of rows) {
          const item = row.item ? JSON.stringify(row.item) : null;
          if (row.refresh) refresh.run(item, ...owner, row.calendarId, row.eventId);
          else insert.run(...owner, row.handle, row.calendarId, row.eventId, item, now);
        }
        db.query(
          "DELETE FROM google_calendar_handles WHERE rowid IN (SELECT rowid FROM google_calendar_handles WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT -1 OFFSET ?)",
        ).run(c.sessionId, GOOGLE_READ_ITEM_LIMITS.perSession);
      }).immediate();
    },
    /**
     * Runs as the host starts, once it holds its lease (`initializeGoogleWrites`,
     * `packages/ui-server/src/google/startup.ts`). Another host's grants go only once its lease lapsed at `now`, or
     * it never had one (#5604). So does a read answer still waiting to be chosen (#5604 item 29): nothing in flight
     * survives its host, so one a stopped host left is a declined read's row whose delete failed (#5388), never
     * shown. A running host's stay, and so do this host's own, whose lease is live; one recorded before migration
     * 116 names no host and goes. So does the policy a stopped host last saw (#5604 item 47).
     */
    clearOldEpochs(epoch: string, now: number = Date.now()): void {
      id.parse(epoch);
      z.number().int().nonnegative().parse(now);
      db.query(
        `DELETE FROM google_read_grants WHERE host_epoch<>? AND ${leaseLapsed("host_epoch")}`,
      ).run(epoch, now);
      db.query(
        `DELETE FROM google_read_policy_views WHERE host_epoch<>? AND ${leaseLapsed("host_epoch")}`,
      ).run(epoch, now);
      db.query(
        `DELETE FROM google_read_answers WHERE selected=0 AND ${leaseLapsed("host_epoch")}`,
      ).run(now);
    },
    /** Deletes every grant of the brain but `keep`: a void sent again keeps the grants written after it (#5450). */
    invalidate(brainId: string, keep: string[] = []): void {
      id.parse(brainId);
      z.array(id).parse(keep);
      db.query(
        "DELETE FROM google_read_grants WHERE brain_id=? AND id NOT IN (SELECT value FROM json_each(?))",
      ).run(brainId, JSON.stringify(keep));
    },
    /** Answers how many grants a policy change this host saw voided (#5604 item 66). */
    reconcile(raw: GoogleReadGrantContext): number {
      const c = contextSchema.parse(raw);
      return db.transaction(() => reconcile(c).voided).immediate();
    },
    /**
     * A grant is unique per host (#5604 item 62, migration 118): granting it again replaces only this host's own row,
     * and the same grant on another running host stays that host's. A stopped host's goes in the reconcile before it
     * (#5604 item 30).
     */
    grant(raw: GoogleReadGrantContext, operation: Operation, grantId: string): number {
      const c = contextSchema.parse(raw);
      z.enum(GOOGLE_READ_OPERATIONS).parse(operation);
      id.parse(grantId);
      return db
        .transaction(() => {
          const { generation, voided } = reconcile(c);
          if (!currentPrincipal(db, c))
            throw new Error("Google read grant requires current owner authority");
          assertLive(db, [["session", c.sessionId]]);
          db.query(`INSERT INTO google_read_grants
          (id,session_id,principal_id,brain_id,account_identity,operation,host_epoch,policy_hash,granted_at,expires_at,answered_count,policy_generation)
          VALUES(?,?,?,?,?,?,?,?,?,?,0,?) ON CONFLICT(session_id,principal_id,brain_id,account_identity,operation,host_epoch)
          DO UPDATE SET id=excluded.id,policy_hash=excluded.policy_hash,
            granted_at=excluded.granted_at,expires_at=excluded.expires_at,answered_count=0,
            policy_generation=excluded.policy_generation`).run(
            grantId,
            ...scope(c),
            operation,
            c.hostEpoch,
            c.policyHash,
            c.now,
            c.now + GOOGLE_READ_GRANT_LIMITS.lifetimeMs,
            generation,
          );
          return voided;
        })
        .immediate();
    },
    /** The grant this read reserved, if any, and how many grants a policy change this host saw voided (#5604 item 66). */
    reserve(
      raw: GoogleReadGrantContext,
      operation: Operation,
    ): { grant: GrantRow | null; voided: number } {
      const c = contextSchema.parse(raw);
      z.enum(GOOGLE_READ_OPERATIONS).parse(operation);
      return db
        .transaction(() => {
          const { generation, voided } = reconcile(c);
          if (!currentPrincipal(db, c)) return { grant: null, voided };
          assertLive(db, [["session", c.sessionId]]);
          // One atomic reservation. A failed or uncertain send is never refunded. It takes only a grant issued under
          // the brain's policy count, itself, not only through the reconcile above (#5604 G1 fix round O2).
          const grant = db
            .query<
              GrantRow,
              (string | number)[]
            >(`UPDATE google_read_grants SET answered_count=answered_count+1
          WHERE ${where} AND operation=? AND host_epoch=? AND policy_hash=? AND policy_generation=? AND expires_at>?
            AND answered_count<? RETURNING *`)
            .get(
              ...scope(c),
              operation,
              c.hostEpoch,
              c.policyHash,
              generation,
              c.now,
              GOOGLE_READ_GRANT_LIMITS.requests,
            );
          return { grant, voided };
        })
        .immediate();
    },
    end(sessionId: string, principalId: string, brainId: string, grantId: string): boolean {
      for (const value of [sessionId, principalId, brainId, grantId]) id.parse(value);
      return (
        db
          .query(
            "DELETE FROM google_read_grants WHERE session_id=? AND principal_id=? AND brain_id=? AND id=?",
          )
          .run(sessionId, principalId, brainId, grantId).changes > 0
      );
    },
    discardAnswer(sessionId: string, answerId: string): void {
      id.parse(sessionId);
      id.parse(answerId);
      db.query("DELETE FROM google_read_answers WHERE session_id=? AND id=?").run(
        sessionId,
        answerId,
      );
    },
    /**
     * Recorded pending: nothing shows it to the owner until `selectAnswer` marks it selected (#5388). It names the
     * host whose read it is (#5604 item 29), so another host's start leaves it while that host's lease is live.
     */
    recordAnswer(
      raw: GoogleReadAnswered | GoogleCalendarAnswered,
      hostEpoch: string | null = null,
    ): void {
      const answer = raw.id.startsWith("calendar-write:")
        ? GOOGLE_CALENDAR_ANSWERED_SCHEMA.parse(raw)
        : GOOGLE_READ_ANSWERED_SCHEMA.parse(raw);
      id.nullable().parse(hostEpoch);
      assertLive(db, [["session", answer.sessionId]]);
      db.query(
        "INSERT INTO google_read_answers (id,session_id,turn_id,at,answer_json,selected,host_epoch) VALUES(?,?,?,?,?,0,?)",
      ).run(
        answer.id,
        answer.sessionId,
        answer.turnId,
        answer.at,
        JSON.stringify(answer),
        hostEpoch,
      );
    },
    /** Marks a pending answer selected. Unless exactly that pending row changed, throws with `NOT_PENDING`. */
    selectAnswer(sessionId: string, answerId: string): void {
      id.parse(sessionId);
      id.parse(answerId);
      assertLive(db, [["session", sessionId]]);
      if (
        db
          .query(
            "UPDATE google_read_answers SET selected=1 WHERE session_id=? AND id=? AND selected=0",
          )
          .run(sessionId, answerId).changes !== 1
      )
        throw Object.assign(new Error("Google read answer is not pending"), { code: NOT_PENDING });
    },
    /**
     * Marks a selected answer withheld (#5576): its request never left. A row the chat's deletion scrubbed
     * stays gone; the first mark stands.
     */
    withholdAnswer(sessionId: string, answerId: string, raw: GoogleReadWithheld): void {
      id.parse(sessionId);
      id.parse(answerId);
      const withheld = withheldMark.parse(raw);
      db.query(
        "UPDATE google_read_answers SET answer_json=json_set(answer_json,'$.withheld',json(?)) WHERE session_id=? AND id=? AND selected=1 AND json_extract(answer_json,'$.withheld') IS NULL",
      ).run(JSON.stringify(withheld), sessionId, answerId);
    },
    /**
     * What one successful result named; a newer result's names for the same id win. Display data only. `cut` is
     * how many of the result's records the bound left out: their gap commits with the records kept (round 3 F4).
     */
    recordItems(sessionId: string, raw: GoogleReadItemRecord[], at: number, cut = 0): void {
      id.parse(sessionId);
      z.number().int().nonnegative().parse(at);
      z.number().int().nonnegative().parse(cut);
      const records = z.array(itemRecord).max(GOOGLE_READ_ITEM_LIMITS.perSession).parse(raw);
      if (records.length === 0) return;
      db.transaction(() => {
        assertLive(db, [["session", sessionId]]);
        const upsert =
          db.query(`INSERT INTO google_read_items (session_id,kind,item_id,seen_at,item_json) VALUES(?,?,?,?,?)
          ON CONFLICT(session_id,kind,item_id) DO UPDATE SET seen_at=excluded.seen_at,item_json=excluded.item_json`);
        for (const record of records)
          upsert.run(sessionId, record.kind, record.id, at, JSON.stringify(record.item));
        const dropped = db
          .query(`DELETE FROM google_read_items WHERE session_id=? AND rowid NOT IN
          (SELECT rowid FROM google_read_items WHERE session_id=? ORDER BY seen_at DESC, rowid DESC LIMIT ?)`)
          .run(sessionId, sessionId, GOOGLE_READ_ITEM_LIMITS.perSession).changes;
        // In the same transaction: a dropped or cut name can never read as "not returned".
        if (cut > 0) insertGap(sessionId, at, "evicted", "result_over_bound");
        if (dropped > 0) insertGap(sessionId, at, "evicted", null);
      }).immediate();
    },
    /** Marks the chat's record incomplete; the first gap's time and cause are kept. */
    markItemGap(
      sessionId: string,
      since: number,
      cause: GoogleReadItemGapCause,
      detail: string | null,
    ): void {
      id.parse(sessionId);
      z.number().int().nonnegative().parse(since);
      z.enum(GOOGLE_READ_ITEM_GAP_CAUSES).parse(cause);
      z.string().max(64).nullable().parse(detail);
      assertLive(db, [["session", sessionId]]);
      insertGap(sessionId, since, cause, detail);
    },
  };
}

/** At most this many answered records are replayed per chat, the newest ones. */
export const GOOGLE_READ_ANSWER_REPLAY_LIMIT = 500;

/** A void whose delete has not succeeded yet (#5450): the grants written after it, and whether a retry has failed. */
type VoidMark = { after: Set<string>; retryFailed: boolean };

/**
 * An error's class and code, never its message, as `errorClass` (`read-items.ts`) does. Not imported from there:
 * the write worker loads this module, and that one would bring the Gmail item code into it.
 */
function failureClass(error: unknown): string {
  const name = error instanceof Error ? error.name : typeof error;
  const code = (error as { code?: unknown } | null)?.code;
  return `${name}${typeof code === "string" ? `:${code}` : ""}`.slice(0, 64);
}

/** How soon a withheld mark whose row write failed is written again (#5604 item 10); each failure doubles it, up to the cap. */
export const GOOGLE_READ_WITHHELD_RETRY_MS = 1_000;
const WITHHELD_RETRY_CAP_MS = 60_000;

/** A served answer's withheld mark (#5576) held in memory until its row write lands (#5604 item 10). */
interface WithheldMark {
  readonly sessionId: string;
  readonly mark: GoogleReadWithheld;
  /** The row write on its way, if any: a replay or the timer joins it rather than sending another. */
  writing?: Promise<void>;
  /** How many of its row writes failed; the first failure is reported, and so is the landing after one. */
  failures: number;
}

/**
 * `hostEpoch` is the host whose reads this store records (#5604 item 29): each answer it records names it, as
 * `createGoogleStateWrites` names it on a write. Without one an answer names no host, as one recorded before
 * migration 116.
 */
export function createGoogleReadGrants(
  db: Database,
  writer?: SqliteWriter,
  report?: (message: string) => void,
  options: { withheldRetryMs?: number; hostEpoch?: string } = {},
) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  const host = options.hostEpoch ?? null;
  // Every alias of one event sees the latest released display while the writer commits.
  // If even clearing the stale row fails, keep only a digest and an unavailable marker.
  const publishing = new Map<string, { item: GoogleReadApprovalItem | null }>();
  const displayKey = (c: CalendarScope, row: Pick<CalendarRecord, "calendarId" | "eventId">) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          c.sessionId,
          c.principalId,
          c.brainId,
          c.accountIdentity,
          row.calendarId,
          row.eventId,
        ]),
      )
      .digest("hex");
  /**
   * Answers this host has selected, or is selecting, but has not served (#5388). An id stays here from just
   * before its select until `serveAnswer`, or until a delete of its row succeeds. A select refused as not
   * pending leaves the set as it was, unless another select of the same id started after it. If the approval
   * declines the read and the delete fails, the id stays until the process ends. After a restart the selected
   * row is shown again, as an answered read.
   */
  const withheld = new Set<string>();
  /** The latest select started for each id while one is on its way, so a refusal undoes only its own hold. */
  const selecting = new Map<string, number>();
  let selects = 0;
  /**
   * Grants this host has withdrawn (#5433): written, but the approval that wrote them declined its read. Their
   * row can stay when its end fails, so `list` and `reserve` skip these ids for every caller of this store. An
   * id leaves once an end deletes its row. Otherwise it stays until the process ends: ids are never reused, so
   * one whose row is gone skips nothing. Even with every write working, a credential change during a grant's
   * write leaves one id here: the void deletes the row first, so the end finds none. Nothing removes those ids
   * before the process ends. After a restart the grant's old epoch keeps it unusable and unlisted. Host start
   * deletes the row, or the first reconcile after it does when that cleanup fails.
   */
  const withdrawn = new Set<string>();
  /**
   * Brains whose grants this host has voided, while no delete of them has succeeded yet (#5450). `list` and
   * `reserve` skip every grant of such a brain except those in `after`. A void is marked before its delete is
   * sent, and each grant write adds its id to `after` before it is sent. The write worker runs calls in the order
   * they are sent, so a grant sent before the void is written before its delete runs: the delete removes it, or it
   * stays hidden when the delete fails. A grant sent after the void is written after the delete and stays usable.
   * A failed void is sent again by the next `reconcile`, keeping `after`. The mark ends when a delete succeeds, or
   * with the process: after a restart the old epoch keeps the grants unusable and unlisted.
   */
  const voided = new Map<string, VoidMark>();
  /**
   * Served answers whose request never left (#5576), by id: not the unserved answers `withheld` hides, but ones
   * the owner was shown. Each is marked here before its row's mark is sent, so a replay draws it withheld while
   * that write is on its way, or after it failed; it leaves once the write succeeds. A failed write is reported
   * once and sent again (#5604 item 10) at each later replay of its chat that draws the item, and on a timer that
   * backs off from `withheldRetryMs` to a minute, until it lands. A restart before then loses the memory, and the
   * row replays as answered (the residual).
   */
  const withheldMarks = new Map<string, WithheldMark>();
  const retryFrom = options.withheldRetryMs ?? GOOGLE_READ_WITHHELD_RETRY_MS;
  let retryDelay = retryFrom,
    retryTimer: ReturnType<typeof setTimeout> | undefined,
    closed = false;
  const hidden = (brainId: string, grantId: string) => {
    const mark = voided.get(brainId);
    return !!mark && !mark.after.has(grantId);
  };
  /** A later void of the same brain replaces the mark, so only the latest one's success ends it. */
  const unmark = (brainId: string, mark: VoidMark) => {
    if (voided.get(brainId) === mark) voided.delete(brainId);
  };
  /** A report that fails changes nothing. */
  const tell = (message: string) => {
    try {
      report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  /** Grants a policy change this host saw voided, in the host log beside the credential's voids (#5604 item 66). */
  const tellVoided = (brainId: string, voided: number) => {
    if (voided > 0)
      tell(
        `Google read grants voided: a policy change was seen for brain ${brainId}; ${voided} grant${voided === 1 ? "" : "s"} issued before it no longer serve${voided === 1 ? "s" : ""}.`,
      );
  };
  /**
   * Writes a held withheld mark to its row (#5576), or joins the write already on its way. Lands: the mark leaves
   * memory, since the row now carries it, or the chat's deletion or a disconnect's purge already removed the row.
   * Fails: the failure is reported once, and the timer writes it again.
   */
  const land = (answerId: string, held: WithheldMark): Promise<void> => {
    if (held.writing) return held.writing;
    const writing = Promise.resolve()
      .then(() => call("withholdAnswer", held.sessionId, answerId, held.mark))
      .then(
        () => {
          if (withheldMarks.get(answerId) === held) withheldMarks.delete(answerId);
          if (![...withheldMarks.values()].some((other) => other.failures > 0))
            retryDelay = retryFrom;
          if (held.failures > 0)
            tell(
              `A Google read answer's withheld mark landed on its row after ${held.failures} failed write${held.failures === 1 ? "" : "s"}.`,
            );
        },
        (error: unknown) => {
          if (held.failures++ === 0)
            tell(
              `A Google read answer that never left could not be marked withheld on its row (${failureClass(error)}); it shows as withheld from memory, and the host writes the mark again until it lands. A restart before then replays it as answered.`,
            );
          retryLater();
          throw error;
        },
      )
      .finally(() => {
        if (held.writing === writing) held.writing = undefined;
      });
    held.writing = writing;
    return writing;
  };
  /** One timer for every mark still to land, backing off while the writes keep failing and starting over once all land. */
  const retryLater = () => {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retryDelay = Math.min(retryDelay * 2, WITHHELD_RETRY_CAP_MS);
      for (const [answerId, held] of withheldMarks)
        if (held.failures > 0)
          land(answerId, held).catch(() => {
            /* Reported once; the timer tries again. */
          });
    }, retryDelay);
    // The retry never holds the process open.
    (retryTimer as { unref?: () => void }).unref?.();
  };
  return {
    saveCalendarHandles: (c: CalendarScope, rows: CalendarRecord[], now: number) =>
      call("saveCalendarHandles", c, rows, now),
    publishCalendarItems(owner: CalendarScope, rows: CalendarRecord[], now: number) {
      const events = rows
        .filter((row) => row.eventId !== null)
        .map((row) => ({ ...row, refresh: true as const }));
      if (!events.length) return;
      const pending = events.map((row) => {
        const key = displayKey(owner, row);
        const display = { item: row.item };
        publishing.set(key, display);
        return { key, display, row };
      });
      // A newer release may already have queued a write for some of these events.
      // Never clear its details, in memory or on disk, when this earlier write settles.
      const current = () => pending.filter(({ key, display }) => publishing.get(key) === display);
      const publish = async () => {
        try {
          await call("saveCalendarHandles", owner, events, now);
        } catch (error) {
          tell(`Calendar approval details could not be refreshed: ${failureClass(error)}.`);
          const clear = current().map(({ display, row }) => {
            display.item = null;
            return { ...row, item: null };
          });
          if (!clear.length) return;
          try {
            await call("saveCalendarHandles", owner, clear, now);
          } catch (failure) {
            tell(
              `Calendar approval details could not be cleared: ${failureClass(failure)}. A restart may show older details.`,
            );
            return;
          }
        }
        for (const { key } of current()) publishing.delete(key);
      };
      void publish();
    },
    calendarHandle(c: CalendarScope, handle: string): CalendarRecord | null {
      calendarScope.parse(c);
      assertLive(db, [["session", c.sessionId]]);
      const row = db
        .query<{ calendarId: string; eventId: string | null; item: string | null }, string[]>(
          `SELECT calendar_id AS calendarId,event_id AS eventId,item_json AS item FROM google_calendar_handles WHERE ${where} AND handle=?`,
        )
        .get(c.sessionId, c.principalId, c.brainId, c.accountIdentity, handle);
      if (!row) return null;
      let item: GoogleReadApprovalItem | null = null;
      const display = publishing.get(displayKey(c, row));
      if (display) item = display.item;
      else if (row.item) {
        try {
          item = GOOGLE_READ_APPROVAL_ITEM_SCHEMA.parse(JSON.parse(row.item));
        } catch {
          item = { known: false, reason: "unavailable" };
        }
      }
      return calendarRecord.parse({ ...row, handle, item });
    },
    /** Stops writing held marks again; those still in memory are lost with the process (#5604 item 10). */
    close(): void {
      closed = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
    },
    clearOldEpochs: (epoch: string, now?: number) => call("clearOldEpochs", epoch, now),
    /** Hides the brain's grants before the delete is sent, so they stay hidden when it fails. */
    invalidate: async (brainId: string) => {
      const mark: VoidMark = { after: new Set<string>(), retryFailed: false };
      voided.set(brainId, mark);
      try {
        await call("invalidate", brainId);
      } catch (error) {
        tell(
          `Google read grants the host voided could not be deleted (${failureClass(error)}); they stay hidden, and the next check deletes them again.`,
        );
        throw error;
      }
      unmark(brainId, mark);
    },
    reconcile: async (c: GoogleReadGrantContext) => {
      const mark = voided.get(c.brainId);
      // A failed void is sent again. If it fails again, its grants stay hidden and the next check tries again.
      // That is said once per void, so a fault that lasts does not fill the log.
      if (mark) {
        await call("invalidate", c.brainId, [...mark.after]).then(
          () => unmark(c.brainId, mark),
          (error: unknown) => {
            if (mark.retryFailed) return;
            mark.retryFailed = true;
            tell(
              `Google read grants the host voided still could not be deleted (${failureClass(error)}); they stay hidden, and each check tries again.`,
            );
          },
        );
      }
      tellVoided(c.brainId, await call("reconcile", c));
    },
    grant: async (c: GoogleReadGrantContext, operation: Operation, grantId: string) => {
      voided.get(c.brainId)?.after.add(grantId);
      tellVoided(c.brainId, await call("grant", c, operation, grantId));
    },
    /**
     * How many policy changes any host has seen for the brain (#5604 item 47), read synchronously on this host's
     * connection: a reserved grant serves only while this still equals the `policy_generation` it was reserved under,
     * compared in the step that lets its answer go (#5604 G1 review F1). Throws when the count cannot be read.
     */
    policyGeneration(brainId: string): number {
      id.parse(brainId);
      return currentGeneration(db, brainId);
    },
    /** A withdrawn or voided grant answers nothing, even though its reservation was counted. */
    reserve: async (c: GoogleReadGrantContext, operation: Operation) => {
      const { grant, voided: count } = await call("reserve", c, operation);
      tellVoided(c.brainId, count);
      return grant && !withdrawn.has(grant.id) && !hidden(grant.brain_id, grant.id) ? grant : null;
    },
    /** Called before the end of a grant the approval declined, so the grant is skipped even if the end fails. */
    withdraw(grantId: string): void {
      withdrawn.add(grantId);
    },
    end: async (sessionId: string, principalId: string, brainId: string, grantId: string) => {
      const ended = await call("end", sessionId, principalId, brainId, grantId);
      // Only a delete proves the row is gone. An end that matched no row says nothing about a row elsewhere.
      if (ended) withdrawn.delete(grantId);
      return ended;
    },
    discardAnswer: async (sessionId: string, answerId: string) => {
      await call("discardAnswer", sessionId, answerId);
      withheld.delete(answerId);
    },
    recordAnswer: (answer: GoogleReadAnswered) => call("recordAnswer", answer, host),
    recordCalendarAnswer: (answer: GoogleCalendarAnswered) => call("recordAnswer", answer, host),
    /** Withheld from the owner until `serveAnswer`: its commit can succeed even when its reply is lost. */
    selectAnswer: async (sessionId: string, answerId: string) => {
      const held = withheld.has(answerId);
      const mine = ++selects;
      selecting.set(answerId, mine);
      withheld.add(answerId);
      try {
        await call("selectAnswer", sessionId, answerId);
      } catch (error) {
        // Refused, so this call selected nothing: an answer already served stays served. Any other failure may
        // follow a commit whose reply was lost, and a later select of the same id may have committed, so in
        // either case the answer stays withheld.
        if (
          (error as { code?: unknown } | null)?.code === NOT_PENDING &&
          !held &&
          selecting.get(answerId) === mine
        )
          withheld.delete(answerId);
        throw error;
      } finally {
        if (selecting.get(answerId) === mine) selecting.delete(answerId);
      }
    },
    /** The approval's last check passed after the select: the owner may now see the answer. */
    serveAnswer(answerId: string): void {
      withheld.delete(answerId);
    },
    /**
     * A served answer's request never left (#5576): marked in memory at once, then on its row. A write that fails
     * rejects, and the mark is written again until it lands (#5604 item 10). The first mark stands.
     */
    withholdAnswer: async (sessionId: string, answerId: string, mark: GoogleReadWithheld) => {
      let held = withheldMarks.get(answerId);
      if (!held) {
        held = { sessionId, mark, failures: 0 };
        withheldMarks.set(answerId, held);
      }
      await land(answerId, held);
    },
    recordItems: (sessionId: string, items: GoogleReadItemRecord[], at: number, cut = 0) =>
      call("recordItems", sessionId, items, at, cut),
    /**
     * The names this chat's own results gave `itemId` (#5268) from its saved record: `not_returned` when no saved
     * row names it and no gap is saved; `unavailable` when a saved gap exists (review F1). A gap still held in
     * memory is the caller's to add (`itemFor`). Throws when the record cannot be read (a retired chat, an
     * unreadable row): the caller then says it cannot name the mail.
     */
    item(sessionId: string, kind: "thread" | "message", itemId: string): GoogleReadApprovalItem {
      id.parse(sessionId);
      itemKind.parse(kind);
      assertLive(db, [["session", sessionId]]);
      const row = db
        .query<{ item_json: string }, [string, string, string]>(
          "SELECT item_json FROM google_read_items WHERE session_id=? AND kind=? AND item_id=?",
        )
        .get(sessionId, kind, itemId);
      if (row) return namedItem.parse(JSON.parse(row.item_json));
      // A missing row reads as not returned only while no gap is saved; `itemFor` adds the one held in memory.
      const gap = db
        .query<{ cause: string }, [string]>(
          "SELECT cause FROM google_read_item_gaps WHERE session_id=?",
        )
        .get(sessionId);
      return { known: false, reason: gap ? "unavailable" : "not_returned" };
    },
    markItemGap: (
      sessionId: string,
      since: number,
      cause: GoogleReadItemGapCause,
      detail: string | null,
    ) => call("markItemGap", sessionId, since, cause, detail),
    list(raw: GoogleReadGrantContext) {
      const c = contextSchema.parse(raw);
      if (!currentPrincipal(db, c)) return [];
      assertLive(db, [["session", c.sessionId]]);
      // A grant issued before a policy change any host saw is listed no more (#5604 item 47), even before this
      // host's next check deletes it. The count is read in the statement that reads the grants, so both come from one
      // snapshot: a change another host records meanwhile cannot fall between them (#5604 G1 review F2).
      return db
        .query<GrantRow, (string | number)[]>(`SELECT * FROM google_read_grants WHERE ${where}
        AND host_epoch=? AND policy_hash=? AND policy_generation=${GENERATION} AND expires_at>? AND answered_count<?
        ORDER BY granted_at,id`)
        .all(
          ...scope(c),
          c.hostEpoch,
          c.policyHash,
          c.brainId,
          c.now,
          GOOGLE_READ_GRANT_LIMITS.requests,
        )
        .filter((row) => !withdrawn.has(row.id) && !hidden(row.brain_id, row.id))
        .map((row) => ({
          id: row.id,
          operation: row.operation,
          grantedAt: row.granted_at,
          expiresAt: row.expires_at,
          answeredCount: row.answered_count,
          limit: GOOGLE_READ_GRANT_LIMITS.requests,
        }));
    },
    /** Same owner-only lifetime as read dialogs, with a separate replay
     * limit. A malformed receipt cannot hide another turn's answers. */
    calendarAnswers(sessionId: string): GoogleCalendarAnswered[] {
      id.parse(sessionId);
      assertLive(db, [["session", sessionId]]);
      const rows = db
        .query<{ id: string; turn_id: string; answer_json: string }, [string, number]>(
          `SELECT id,turn_id,answer_json FROM google_read_answers
         WHERE session_id=? AND selected=1 AND id GLOB 'calendar-write:*'
         ORDER BY at DESC,id DESC LIMIT ?`,
        )
        .all(sessionId, GOOGLE_READ_ANSWER_REPLAY_LIMIT);
      const answers: GoogleCalendarAnswered[] = [];
      for (const row of rows.reverse()) {
        try {
          const answer = GOOGLE_CALENDAR_ANSWERED_SCHEMA.parse(JSON.parse(row.answer_json));
          if (
            answer.id === row.id &&
            answer.sessionId === sessionId &&
            answer.turnId === row.turn_id
          ) {
            answers.push(answer);
            continue;
          }
        } catch {
          /* Skip just this display record. */
        }
        report?.("Unreadable Calendar confirmation receipt skipped for a chat");
      }
      return answers;
    },
    /**
     * The chat's newest answered records, oldest first. They are display data only, so a
     * record that no longer parses is skipped and reported rather than failing the chat.
     * Only selected answers this host does not withhold are served; both are filtered
     * before the limit, so a pending or withheld row never takes a served one's place.
     * A served answer whose request never left carries its mark (#5576), from its row or,
     * while that row's mark is on its way or failed, from memory; a failed one is written
     * again as it replays (#5604 item 10).
     */
    answers(sessionId: string): GoogleReadAnswered[] {
      id.parse(sessionId);
      assertLive(db, [["session", sessionId]]);
      const rows = db
        .query<
          { id: string; answer_json: string },
          [string, string, number]
        >(`SELECT id, answer_json FROM google_read_answers
        WHERE session_id=? AND selected=1 AND id NOT GLOB 'calendar-write:*' AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY at DESC, id DESC LIMIT ?`)
        .all(sessionId, JSON.stringify([...withheld]), GOOGLE_READ_ANSWER_REPLAY_LIMIT)
        .reverse();
      const answers: GoogleReadAnswered[] = [];
      let skipped = 0;
      for (const row of rows) {
        let parsed: ReturnType<typeof GOOGLE_READ_ANSWERED_SCHEMA.safeParse> | undefined;
        try {
          parsed = GOOGLE_READ_ANSWERED_SCHEMA.safeParse(JSON.parse(row.answer_json));
        } catch {
          parsed = undefined;
        }
        if (parsed?.success && parsed.data.id === row.id && parsed.data.sessionId === sessionId) {
          const held = withheldMarks.get(row.id);
          answers.push(
            held && !parsed.data.withheld ? { ...parsed.data, withheld: held.mark } : parsed.data,
          );
          // A mark whose row write failed is written again as its item replays (#5604 item 10).
          if (held && held.failures > 0)
            land(row.id, held).catch(() => {
              /* Reported once; the next replay or the timer tries again. */
            });
        } else skipped++;
      }
      if (skipped)
        try {
          report?.(`${skipped} unreadable Google read answer record(s) skipped for a chat`);
        } catch {
          /* Dropped. */
        }
      return answers;
    },
  };
}
export type GoogleReadGrants = ReturnType<typeof createGoogleReadGrants>;
