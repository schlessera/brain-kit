/** Session-owned Google state. These concrete ui.db procedures settle after commit;
 * neither an audit failure nor an inverse failure changes the safety projection. */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  GOOGLE_OPERATIONS,
  GMAIL_DRAFT_ID_PATTERN,
} from "@schlessera/brain-common/internal/google-operations";
import {
  recordGmailMessageChange,
  isGmailMessageOperation,
  settledGmailInverse,
  storedRecord,
  unknownGmailMessagesInverse,
} from "@schlessera/brain-common/internal/google-ledger";
import { procedureCaller, type SqliteWriter } from "../db/write-worker.js";
import { assertLive } from "../ws/chat-lifecycle.js";
import { calendarTargetVerified } from "./calendar-evidence.js";
import { leaseLapsed } from "./host-lease.js";
import {
  governanceEventRow,
  insertGovernanceEvent,
  type GovernanceEventInput,
} from "../governance/events.js";
import { writerFenced, type GovernanceWriterGeneration } from "../governance/writer-fence.js";

// A damaged operation must not hide an event's newer write or keep its
// expired snapshot. Use the record's Calendar fields as independent evidence.
// This only selects possible records. It never authorizes acting on one.
export const CALENDAR_INVERSE_SQL = `(operation IN ('calendar.event.create','calendar.event.update','calendar.event.delete','calendar.event.respond')
  OR CASE WHEN json_valid(inverse_json) THEN EXISTS (
    SELECT 1 FROM json_each(inverse_json)
    WHERE key IN ('calendar','eventId') OR (key='kind' AND value IN ('calendar.remove','calendar.restore','calendar.receipt'))
  ) ELSE 0 END
  OR CASE WHEN json_valid(precondition_json) THEN
    json_type(precondition_json,'$.binding') IS NOT NULL AND
    (json_type(precondition_json,'$.target') IS NOT NULL OR json_type(precondition_json,'$.snapshot') IS NOT NULL)
  ELSE 0 END)`;

// Keep conflicting records visible without guessing an executable operation.
// The original operation and record stay intact in storage.
export const INVERSE_OPERATION_SQL = `CASE
  WHEN operation IN ('calendar.event.create','calendar.event.update','calendar.event.delete','calendar.event.respond') THEN operation
  WHEN ${CALENDAR_INVERSE_SQL} THEN 'calendar.unknown'
  WHEN typeof(operation)='text' THEN operation ELSE 'unknown' END`;

// A failed local settlement can leave this independent digest even if
// the claim lost its dispatch marker. Never restore eligibility over it.
const unsettledTarget = `CASE WHEN json_valid(precondition_json)
  THEN json_type(precondition_json,'$.unsettledTarget') IS NOT NULL ELSE 0 END`;

// A confirmed Calendar record never carries a compensation claim. A
// completed one carries exactly one successful settlement. Treat conflicting
// evidence as unresolved for lookup, journal display and expiry alike.
export const INVERSE_STATE_SQL = `CASE
  WHEN state IN ('confirmed','undone') AND ${CALENDAR_INVERSE_SQL} AND (
    set_aside_reason IS NOT NULL OR ${unsettledTarget} OR CASE WHEN json_valid(inverse_json) THEN
      -- A target and digest can survive an unverified reply. Only
      -- verified replies also have the membership and zone evidence.
      EXISTS (SELECT 1 FROM json_each(inverse_json) GROUP BY key HAVING count(*) > 1)
      OR json_type(inverse_json,'$.calendar') IS NOT 'text'
      OR length(trim(json_extract(inverse_json,'$.calendar'))) = 0
      OR length(json_extract(inverse_json,'$.calendar')) > 2048
      OR typeof(decision_event_id) <> 'integer' OR decision_event_id NOT BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
      -- Only creation has no prior event ID. Every other operation,
      -- including a receipt-only cancellation or RSVP, must name the reply's target.
      OR CASE WHEN operation='calendar.event.create' THEN
        json_type(inverse_json,'$.eventId') IS NOT 'null'
      ELSE json_extract(inverse_json,'$.eventId') IS NOT json_extract(inverse_json,'$.result.id') END
      OR CASE json_extract(inverse_json,'$.kind')
        WHEN 'calendar.receipt' THEN state <> 'confirmed'
          OR operation NOT IN ('calendar.event.create','calendar.event.update','calendar.event.delete','calendar.event.respond')
          OR json_extract(inverse_json,'$.operation') IS NOT operation
        WHEN 'calendar.remove' THEN operation <> 'calendar.event.create'
        WHEN 'calendar.restore' THEN operation <> 'calendar.event.update'
        ELSE 1 END
      OR json_type(inverse_json,'$.result') IS NOT 'object'
      OR json_type(inverse_json,'$.result.id') IS NOT 'text'
      OR length(json_extract(inverse_json,'$.result.id')) NOT BETWEEN 1 AND 2048
      OR json_type(inverse_json,'$.result.fingerprint') IS NOT 'text'
      OR length(json_extract(inverse_json,'$.result.fingerprint')) <> 64
      OR json_extract(inverse_json,'$.result.fingerprint') GLOB '*[^0-9a-f]*'
      OR coalesce(json_type(inverse_json,'$.result.calendarSelfAttendee'),'') NOT IN ('true','false')
      OR coalesce(json_type(inverse_json,'$.result.calendarNamedZone'),'') NOT IN ('true','false')
      OR (SELECT count(*) FROM json_each(inverse_json,'$.result')) <> 4
      OR CASE WHEN state='confirmed' THEN EXISTS (
        SELECT 1 FROM json_each(inverse_json) WHERE key='undo'
      ) ELSE (
        (SELECT count(*) FROM json_each(inverse_json) WHERE key='undo') <> 1
        OR json_type(inverse_json,'$.undo') IS NOT 'object'
        OR EXISTS (SELECT 1 FROM json_each(inverse_json,'$.undo') GROUP BY key HAVING count(*) > 1)
        OR json_extract(inverse_json,'$.undo.outcome') IS NOT 'done'
        OR json_type(inverse_json,'$.undo.dispatching') IS NOT 'true'
        OR json_type(inverse_json,'$.undo.partial') IS NOT 'false'
        -- A Calendar settlement names a single event through the original
        -- record. Only Gmail can have batch targets or answered undo reads.
        OR json_type(inverse_json,'$.undo.unknown') IS NOT 'array'
        OR json_array_length(inverse_json,'$.undo.unknown') <> 0
        OR json_type(inverse_json,'$.undo.restored') IS NOT 'array'
        OR json_array_length(inverse_json,'$.undo.restored') <> 0
        OR json_type(inverse_json,'$.undo.unchanged') IS NOT 'array'
        OR json_array_length(inverse_json,'$.undo.unchanged') <> 0
        OR json_type(inverse_json,'$.undo.call_id') IS NOT 'text'
        OR length(json_extract(inverse_json,'$.undo.call_id')) NOT BETWEEN 1 AND 2048
        OR json_type(inverse_json,'$.undo.started_at') IS NOT 'integer'
        OR json_extract(inverse_json,'$.undo.started_at') NOT BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
        OR json_type(inverse_json,'$.undo.at') IS NOT 'integer'
        OR json_extract(inverse_json,'$.undo.at') NOT BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
        -- Like calendarEvidence, require a later decision for both actions.
        -- A restoration has a new live fingerprint. A removal has none.
        OR json_type(inverse_json,'$.undo.calendarDecisionId') IS NOT 'integer'
        OR json_extract(inverse_json,'$.undo.calendarDecisionId') <= decision_event_id
        OR json_extract(inverse_json,'$.undo.calendarDecisionId') > ${Number.MAX_SAFE_INTEGER}
        OR CASE operation
          WHEN 'calendar.event.create' THEN json_type(inverse_json,'$.undo.calendarFingerprint') IS NOT NULL
          WHEN 'calendar.event.update' THEN
            json_type(inverse_json,'$.undo.calendarFingerprint') IS NOT 'text'
            OR length(json_extract(inverse_json,'$.undo.calendarFingerprint')) <> 64
            OR json_extract(inverse_json,'$.undo.calendarFingerprint') GLOB '*[^0-9a-f]*'
          ELSE 1 END
        OR EXISTS (
          SELECT 1 FROM json_each(inverse_json,'$.undo')
          WHERE key NOT IN ('call_id','started_at','dispatching','outcome','at','partial',
            'restored','unchanged','unknown','calendarDecisionId','calendarFingerprint')
        )
      ) END
    ELSE 1 END
  ) THEN 'unknown'
  ELSE state END`;

const id = z.string().min(1).max(2048);
const clock = z.number().int().nonnegative();
const scope = { sessionId: id, turnId: id, principalId: id, brainId: id };
const sendLockSchema = z
  .strictObject({
    ...scope,
    cardId: id,
    account: id,
    draftId: z.string().regex(GMAIL_DRAFT_ID_PATTERN),
    hostEpoch: id,
    createdAt: clock,
    expiresAt: clock,
  })
  .refine((value) => value.expiresAt > value.createdAt, "lock must expire after creation");
export type GoogleSendLock = z.infer<typeof sendLockSchema>;
/**
 * How long a draft save's or draft undo's reservation of its draft lasts (#5604 item 72), when its call does not end
 * it first: well past the requests it covers, each of which the transport stops after 60 seconds
 * (`packages/common/src/google/mcp/request.ts`). Only a call that stopped without ending it waits this long, and a
 * running host's own calls always end theirs; a stopped host's lapses with its lease sooner.
 */
export const GOOGLE_DRAFT_MUTATION_TTL_MS = 10 * 60_000;
const draftIdSchema = z.string().regex(GMAIL_DRAFT_ID_PATTERN);
/** Storage envelope only. Operation implementations construct and validate concrete
 * inverse/precondition objects. A prepared record never executes, and no unknown one
 * executes what was prepared: an unknown modify or trash keeps only the inverse of the calls
 * it recorded as changed, with the rest in `unknown_message_ids` (#5520). No record
 * executes once its `expires_at` has passed, whatever its state; undo (#4217) refuses
 * it. An unknown one is kept past its expiry as the record of what may have changed
 * (#5577), until its chat is deleted or the account's Google data is purged. */
const inverseSchema = z
  .strictObject({
    ...scope,
    inverseId: z.string().min(1).max(128),
    callId: z.string().min(1).max(128),
    accountIdentity: id,
    operation: z.enum(GOOGLE_OPERATIONS),
    inverse: z.record(z.string(), z.unknown()),
    precondition: z.record(z.string(), z.unknown()),
    snapshot: z.instanceof(Uint8Array).nullable(),
    createdAt: clock,
    expiresAt: clock,
  })
  .refine(
    (value) =>
      value.expiresAt > value.createdAt && value.expiresAt <= value.createdAt + 604_800_000,
    "inverse lifetime exceeded",
  );
export type GoogleInversePrepared = z.infer<typeof inverseSchema>;
const inverseResultSchema = z.strictObject({
  id,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  // Only verified Calendar replies establish the audience of a later removal.
  calendarSelfAttendee: z.boolean().optional(),
  calendarNamedZone: z.boolean().optional(),
  // Store the target outside the result record. Losing the returned ID
  // must not erase the identity of a later compensating deletion.
  returnedTarget: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type GoogleInverseResult = z.infer<typeof inverseResultSchema>;
const targets = z.array(id).max(25);
/**
 * At most this many of an undo's answered reads are kept: a modify's 25 targets and their 25 threads, twice, or a
 * trash's 25 targets, their threads and their read-backs with room for some asked twice (#6003).
 */
export const GOOGLE_UNDO_READS_KEPT = 100;
/**
 * The Google read requests an undo answered (#5774), as its inverse keeps them and the listing returns them: the
 * tool, the id it named, the answer and the host's reason token. Ids and tokens only: never Google's dialog text.
 */
export const googleUndoReadsSchema = z
  .array(
    z.strictObject({
      tool: z.enum(["get_message", "get_thread", "get_draft", "search_threads", "list_labels"]),
      target: id.nullable(),
      answer: z.enum(["allowed_once", "declined"]),
      reason: z
        .string()
        .regex(/^[a-z0-9_]{1,64}$/)
        .nullable(),
      withheld: z.literal(true).optional(),
    }),
  )
  .max(GOOGLE_UNDO_READS_KEPT);
/**
 * An undo's outcome as its inverse keeps it (#4217): `done` once Google
 * confirmed it, `unknown` once a request that may have run lost its answer.
 * The targets restored, those left unchanged, and those that may have
 * changed, and, when Google asked it to approve any, the reads it answered
 * (#5774). Ids only: no label names, no draft text, no Google dialog.
 */
const settlementSchema = z.strictObject({
  outcome: z.enum(["done", "unknown"]),
  restored: targets,
  unchanged: targets,
  unknown: targets,
  /** The undo reached Google but was stopped before every target was restored. */
  partial: z.boolean(),
  reads: googleUndoReadsSchema.optional(),
  /** An earlier write can be compensated after a later one. */
  calendarDecisionId: z.int().positive().optional(),
  /** An uncertain compensation can name a different event than the requested target. */
  calendarEventId: id.optional(),
  calendarTarget: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /** A confirmed restoration sets the baseline. An uncertain reply can only block changes. */
  calendarFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type GoogleUndoSettlement = z.infer<typeof settlementSchema>;
/**
 * The undo record an inverse carries under `inverse_json.undo` (#4217): the
 * claiming call, when it started and whether a request may have left.
 * Only these three fields exist while a claim is running. Settlement
 * evidence on an active claim contradicts its state, even when dispatching
 * is false. Do not remove or overwrite it on release, recovery or retry.
 */
const claimSchema = z.strictObject({
  call_id: id,
  started_at: clock,
  dispatching: z.boolean(),
});
const undoSchema = claimSchema.extend({ ...settlementSchema.shape, at: clock });
/**
 * The code a procedure's failure carries when that failure is the stored record itself: it reads two ways or none
 * (`storedRecord`). No retry can mend it, so a caller stops retrying (#5599 item 52); host start sets the row aside.
 * Own fields survive the write worker, so the code reaches a caller through it.
 */
const GOOGLE_RECORD_UNREADABLE = "record_unreadable";
const unreadableRecord = () =>
  Object.assign(new Error("Google inverse record is unreadable"), {
    code: GOOGLE_RECORD_UNREADABLE,
  });
/** Whether a procedure failed on its stored record itself (`GOOGLE_RECORD_UNREADABLE`), which no retry can mend. */
export const failedOnRecord = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { code?: unknown }).code === GOOGLE_RECORD_UNREADABLE;
/**
 * The undo claim a stored record holds, read as the one object both JSON readers agree on (`storedRecord`); null when
 * the record is unreadable, reads two ways, or holds no claim that is one. Every reader of a claim reads it so (#5599).
 */
function claimOf(text: string): z.infer<typeof claimSchema> | null {
  const claim = claimSchema.safeParse(storedRecord(text)?.undo);
  return claim.success ? claim.data : null;
}
/**
 * Why host start set a row aside (#5604): the record of a write, or of an undo, a stopped host left could not be
 * read or settled, so the row became unknown with its record kept as stored. Kept beside the row with the time.
 */
export type GoogleSetAsideReason = "write_record_unreadable" | "undo_record_unreadable";
export type GoogleDecisionEvent =
  | GovernanceEventInput<"outward_action">
  | GovernanceEventInput<"google_reversible_action">;
export const url = import.meta.url;

export function setup(db: Database) {
  // The rows the last statement itself wrote. Bun 1.4.2's run().changes adds
  // what the `google_inverse_keys` triggers wrote (#6947).
  const written = () => (db.query("SELECT changes() AS n").get() as { n: number }).n;
  const live = (sessionId: string) => {
    id.parse(sessionId);
    assertLive(db, [["session", sessionId]]);
    if (!db.query("SELECT 1 FROM sessions WHERE id=?").get(sessionId))
      throw new Error("Google state requires a persisted session");
  };
  /** The call that claimed a running undo, read from its record one way (`claimOf`); null when none can be read. */
  const claimedBy = (sessionId: string, inverseId: string): string | null => {
    const row = db
      .query(
        `SELECT inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='undoing' AND NOT (${unsettledTarget})`,
      )
      .get(sessionId, inverseId) as { inverse_json: string } | null;
    return row ? (claimOf(row.inverse_json)?.call_id ?? null) : null;
  };
  /**
   * Whether a draft save's or undo's reservation of the draft is live at `now` (#5604 item 72): unexpired, and taken by
   * `hostEpoch`'s own host or one whose lease is live. A stopped host's reservation confers nothing, as its send
   * lock does not; one that names no host holds until it expires.
   */
  const draftMutationLive = (brainId: string, draftId: string, hostEpoch: string, now: number) =>
    !!db
      .query(
        `SELECT 1 FROM google_draft_mutations WHERE brain_id=? AND draft_id=? AND expires_at>?
        AND (host_epoch IS NULL OR host_epoch=? OR NOT ${leaseLapsed("host_epoch")}) LIMIT 1`,
      )
      .get(brainId, draftId, now, hostEpoch, now);
  return {
    /**
     * Takes the draft's send lock for this card, or answers `draft_locked` when another card holds it. An expired
     * lock is replaced, and so is another host's once that host's lease lapsed, or it never had one (#5604 item 31):
     * a running host's lock holds the draft against every host's cards. A live draft save's or undo's reservation of
     * the draft (`reserveDraftMutation`) refuses it too (#5604 item 72): that call's request may be on its way.
     */
    acquireSendLock: (input: GoogleSendLock): "acquired" | "draft_locked" =>
      db
        .transaction(() => {
          const lock = sendLockSchema.parse(input);
          live(lock.sessionId);
          // Expiry is evaluated on the writer's clock, never on a caller's old card time.
          const now = Date.now();
          if (lock.expiresAt <= now) throw new Error("Google send lock already expired");
          db.query(`DELETE FROM google_send_locks WHERE brain_id=? AND account=? AND draft_id=?
        AND (expires_at<=? OR (host_epoch<>? AND ${leaseLapsed("host_epoch")}))`).run(
            lock.brainId,
            lock.account,
            lock.draftId,
            now,
            lock.hostEpoch,
            now,
          );
          const existing = db
            .query(
              "SELECT session_id,card_id FROM google_send_locks WHERE brain_id=? AND account=? AND draft_id=?",
            )
            .get(lock.brainId, lock.account, lock.draftId) as {
            session_id: string;
            card_id: string;
          } | null;
          if (existing)
            return existing.session_id === lock.sessionId && existing.card_id === lock.cardId
              ? "acquired"
              : "draft_locked";
          if (draftMutationLive(lock.brainId, lock.draftId, lock.hostEpoch, now))
            return "draft_locked";
          db.query(`INSERT INTO google_send_locks
        (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,created_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
            lock.sessionId,
            lock.cardId,
            lock.turnId,
            lock.principalId,
            lock.brainId,
            lock.account,
            lock.draftId,
            lock.hostEpoch,
            lock.createdAt,
            lock.expiresAt,
          );
          return "acquired";
        })
        .immediate(),
    // Owner-matched cleanup also runs for a retired chat, so a card that ends with its chat never leaves a retry loop.
    releaseSendLock: (sessionId: string, cardId: string, requireLive = false): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(cardId);
          if (
            requireLive &&
            !db
              .query(
                "SELECT 1 FROM google_send_locks WHERE session_id=? AND card_id=? AND expires_at>?",
              )
              .get(sessionId, cardId, Date.now())
          )
            throw new Error("Google send card lost its live lock");
          db.query("DELETE FROM google_send_locks WHERE session_id=? AND card_id=?").run(
            sessionId,
            cardId,
          );
        })
        .immediate(),
    /**
     * Reserves `draftId` for one draft save's or draft undo's request (#5604 item 72), or answers `draft_locked` when a
     * send card holds the draft against this host (`isDraftSendLocked`). The check and the reservation are one
     * immediate transaction, and `acquireSendLock` refuses while the reservation is live, so no card on any host takes
     * the draft between the call's last lock check and its request. The call ends it once its request settles
     * (`releaseDraftMutation`); one it never ends lapses at its expiry, evaluated on this writer's clock, or with its
     * host's lease.
     */
    reserveDraftMutation: (
      reservationId: string,
      brainId: string,
      account: string,
      draftId: string,
      hostEpoch: string | null,
    ): "reserved" | "draft_locked" =>
      db
        .transaction(() => {
          id.parse(reservationId);
          id.parse(brainId);
          id.parse(account);
          draftIdSchema.parse(draftId);
          id.nullable().parse(hostEpoch);
          const now = Date.now();
          if (isDraftSendLocked(db, brainId, account, draftId, hostEpoch, now))
            return "draft_locked";
          db.query(`INSERT INTO google_draft_mutations
        (reservation_id,brain_id,draft_id,host_epoch,created_at,expires_at) VALUES (?,?,?,?,?,?)`).run(
            reservationId,
            brainId,
            draftId,
            hostEpoch,
            now,
            now + GOOGLE_DRAFT_MUTATION_TTL_MS,
          );
          return "reserved";
        })
        .immediate(),
    /** Ends a draft save's or undo's reservation once its request settled; one already gone is no error. */
    releaseDraftMutation: (reservationId: string): void => {
      id.parse(reservationId);
      db.query("DELETE FROM google_draft_mutations WHERE reservation_id=?").run(reservationId);
    },
    // Cleanup is intentionally allowed for retired sessions too, like chat cleanup. Only a lock whose host's
    // lease lapsed at `now`, or that names no leased host, is a stopped host's (#5604). A stopped host's draft
    // reservations, and any that expired, go too (#5604 item 72).
    clearSendLocksAtHostStart: (now: number = Date.now()): void =>
      db
        .transaction(() => {
          clock.parse(now);
          db.query(`DELETE FROM google_send_locks WHERE ${leaseLapsed("host_epoch")}`).run(now);
          db.query(
            `DELETE FROM google_draft_mutations WHERE expires_at<=? OR (host_epoch IS NOT NULL AND ${leaseLapsed("host_epoch")})`,
          ).run(now, now);
        })
        .immediate(),
    /**
     * `hostEpoch` is the host whose write it is (#5604): host start settles its prepared row only once that host's lease lapsed.
     * `generation` names the fence epoch the deciding call was admitted in (#5974): once a disconnect's purge fenced it,
     * the decision is refused here, in the procedure that would insert it, so neither its receipt nor its inverse lands
     * behind the purge, and its write, which needs the decision committed, never leaves.
     */
    commitGoogleDecision: (
      event: GoogleDecisionEvent,
      rawInverse: GoogleInversePrepared | null,
      hostEpoch: string | null = null,
      generation: GovernanceWriterGeneration | null = null,
    ) =>
      db
        .transaction(() => {
          id.nullable().parse(hostEpoch);
          if (generation && writerFenced(db, generation))
            throw new Error(
              "Google decision refused: a disconnect purged after its call was admitted",
            );
          if (
            event.kind !== "google_reversible_action" &&
            !(event.kind === "outward_action" && event.payload.action === "google_write")
          ) {
            throw new Error("Expected a Google decision");
          }
          if (!event.sessionId || !event.turnId)
            throw new Error("Google decision requires session and turn");
          live(event.sessionId);
          const row = governanceEventRow(event);
          const inverse = rawInverse === null ? null : inverseSchema.parse(rawInverse);
          const required =
            event.kind === "google_reversible_action" &&
            ["allowed", "approved"].includes(event.payload.decision);
          const approvedSnapshot =
            event.kind === "outward_action" &&
            event.payload.decision === "approved" &&
            [
              "gmail.draft.save",
              "calendar.event.create",
              "calendar.event.update",
              "calendar.event.delete",
              "calendar.event.respond",
            ].includes(event.payload.google?.operation ?? "");
          if ((required && !inverse) || (inverse && !required && !approvedSnapshot))
            throw new Error("Google decision inverse mismatch");
          if (
            inverse &&
            (inverse.sessionId !== event.sessionId ||
              inverse.turnId !== event.turnId ||
              (event.kind === "google_reversible_action"
                ? inverse.callId !== event.payload.callId ||
                  inverse.inverseId !== event.payload.inverseId ||
                  inverse.operation !== event.payload.operation
                : inverse.callId !== event.payload.google?.callId ||
                  inverse.operation !== event.payload.google?.operation))
          ) {
            throw new Error("Google inverse attribution mismatch");
          }
          // Even a deduplicated event is not permission to repeat a dispatch.
          const stored = insertGovernanceEvent(db, row);
          if (!stored.recorded) throw new Error("Google decision already committed");
          if (inverse)
            db.query(`INSERT INTO google_inverses
        (session_id,inverse_id,call_id,turn_id,principal_id,brain_id,account_identity,operation,decision_event_id,state,
         inverse_json,precondition_json,snapshot,created_at,expires_at,host_epoch) VALUES (?,?,?,?,?,?,?,?,?,'prepared',?,?,?,?,?,?)`).run(
              inverse.sessionId,
              inverse.inverseId,
              inverse.callId,
              inverse.turnId,
              inverse.principalId,
              inverse.brainId,
              inverse.accountIdentity,
              inverse.operation,
              stored.id,
              JSON.stringify(inverse.inverse),
              JSON.stringify(inverse.precondition),
              inverse.snapshot,
              inverse.createdAt,
              inverse.expiresAt,
              hostEpoch,
            );
          return { eventId: stored.id, inverseId: inverse?.inverseId ?? null };
        })
        .immediate(),
    confirmInverse: (sessionId: string, inverseId: string, rawResult?: GoogleInverseResult): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          const result = rawResult === undefined ? null : inverseResultSchema.parse(rawResult);
          const row = db
            .query(
              "SELECT operation,state,inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=?",
            )
            .get(sessionId, inverseId) as {
            operation: string;
            state: string;
            inverse_json: string;
          } | null;
          if (!result && !isGmailMessageOperation(row?.operation)) {
            throw new Error(
              "Google create/update confirmation requires its returned identity and fingerprint",
            );
          }
          // A prepared record reads one way before it is confirmed or edited (#5599 item 50): one that reads two ways,
          // or none, is never confirmed and stays prepared as stored, for its caller's unknown marking or host start.
          if (row?.state === "prepared" && storedRecord(row.inverse_json) === null)
            throw unreadableRecord();
          // A confirmed modify or trash keeps its whole inverse and drops its record of the calls (#5520).
          const { returnedTarget, ...reply } = result ?? {};
          db.query(`UPDATE google_inverses SET state='confirmed',
        precondition_json=CASE WHEN ? IS NULL THEN precondition_json ELSE json_set(precondition_json,'$.returnedTarget',?) END,
        inverse_json=CASE WHEN ? IS NULL THEN json_remove(inverse_json,'$.changed_message_ids') ELSE json_set(inverse_json,'$.result',json(?)) END
        WHERE session_id=? AND inverse_id=? AND state='prepared' AND expires_at>?`).run(
            returnedTarget ?? null,
            returnedTarget ?? null,
            result === null ? null : JSON.stringify(reply),
            JSON.stringify(reply),
            sessionId,
            inverseId,
            Date.now(),
          );
          if (written() !== 1) throw new Error("Google inverse is not prepared and live");
        })
        .immediate(),
    /**
     * The state an inverse has now, read back after its confirmation failed
     * (#5592): a confirmation can commit before its reply is lost. Null when
     * there is no such row. A confirmed record is this write's only when it
     * keeps this write's own result, a draft's id and fingerprint, or none for
     * a modify or trash (#5604): any other is no match, and reads `unknown`, never
     * `confirmed`. So does a confirmed record that reads two ways (it names a
     * key twice) or none, whatever result it keeps (#5599 item 47).
     */
    inverseState: (
      sessionId: string,
      inverseId: string,
      rawResult?: GoogleInverseResult,
    ): "prepared" | "confirmed" | "unknown" | "undoing" | "undone" | null => {
      id.parse(sessionId);
      id.parse(inverseId);
      const result = rawResult === undefined ? null : inverseResultSchema.parse(rawResult);
      const row = db
        .query(
          `SELECT ${INVERSE_STATE_SQL} AS state,${CALENDAR_INVERSE_SQL} AS calendar,account_identity,inverse_json,precondition_json FROM google_inverses WHERE session_id=? AND inverse_id=?`,
        )
        .get(sessionId, inverseId) as {
        state: "prepared" | "confirmed" | "unknown" | "undoing" | "undone";
        calendar: number;
        account_identity: string;
        inverse_json: string;
        precondition_json: string;
      } | null;
      if (!row) return null;
      if (
        row.calendar &&
        (row.state === "confirmed" || row.state === "undone") &&
        !calendarTargetVerified(row)
      )
        return "unknown";
      if (row.state !== "confirmed") return row.state;
      // The whole record, read one way (#5599 item 47), before its result is.
      const record = storedRecord(row.inverse_json);
      if (record === null) return "unknown";
      const stored = (record.result ?? null) as Partial<GoogleInverseResult> | null;
      const own =
        result === null
          ? stored === null
          : typeof stored === "object" &&
            stored !== null &&
            stored.id === result.id &&
            stored.fingerprint === result.fingerprint &&
            stored.calendarSelfAttendee === result.calendarSelfAttendee &&
            stored.calendarNamedZone === result.calendarNamedZone &&
            (!result.returnedTarget ||
              storedRecord(row.precondition_json)?.returnedTarget === result.returnedTarget);
      return own ? "confirmed" : "unknown";
    },
    /**
     * A modify or trash that stopped at a failed call (#4213, #6003): its
     * inverse names exactly the messages that changed. It is confirmed
     * only when no message is unknown; a failed call that may have run leaves
     * its message in `unknown_message_ids`, and the inverse unknown, kept past
     * its expiry (#5577). Only a prepared, live inverse of either narrows, to one of its own kind, and
     * only one whose record reads one way (#5599 item 50): one that reads two
     * ways, or none, is never replaced, and stays prepared as stored, for its
     * caller's unknown marking or host start.
     */
    narrowInverse: (
      sessionId: string,
      inverseId: string,
      rawInverse: Record<string, unknown>,
    ): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          const inverse = z.record(z.string(), z.unknown()).parse(rawInverse);
          const row = db
            .query(
              "SELECT operation,inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared'",
            )
            .get(sessionId, inverseId) as { operation: string; inverse_json: string } | null;
          if (!isGmailMessageOperation(row?.operation) || inverse.kind !== row?.operation)
            throw new Error("Only a prepared modify or trash inverse narrows, to its own kind");
          if (storedRecord(row.inverse_json) === null) throw unreadableRecord();
          // Anything but an absent or empty list of unknown messages is unresolved.
          const unknown = inverse.unknown_message_ids;
          const resolved =
            unknown === undefined || (Array.isArray(unknown) && unknown.length === 0);
          db.query(
            `UPDATE google_inverses SET state=?, inverse_json=? WHERE session_id=? AND inverse_id=? AND state='prepared' AND expires_at>?`,
          ).run(
            resolved ? "confirmed" : "unknown",
            JSON.stringify(inverse),
            sessionId,
            inverseId,
            Date.now(),
          );
          if (written() !== 1) throw new Error("Google inverse is not prepared and live");
        })
        .immediate(),
    /**
     * A modify's or trash's call Google confirmed (#5520, #6003): its message is recorded as
     * changed in the prepared inverse before the next call goes. Only the next
     * planned message of a prepared, live inverse of either records. A record
     * that reads two ways (it names a key twice) or none records nothing and
     * stays as stored (#5599 item 47).
     */
    recordInverseChange: (sessionId: string, inverseId: string, messageId: string): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          id.parse(messageId);
          const row = db
            .query(
              "SELECT inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared' AND operation IN ('gmail.modify','gmail.trash') AND expires_at>?",
            )
            .get(sessionId, inverseId, Date.now()) as { inverse_json: string } | null;
          if (!row)
            throw new Error("Only a prepared, live modify or trash inverse records a change");
          const record = storedRecord(row.inverse_json);
          if (record === null) throw unreadableRecord();
          db.query(
            "UPDATE google_inverses SET inverse_json=? WHERE session_id=? AND inverse_id=? AND state='prepared'",
          ).run(JSON.stringify(recordGmailMessageChange(record, messageId)), sessionId, inverseId);
        })
        .immediate(),
    /**
     * Host start runs this before Google writes are ready, so no write of this
     * process has a row yet: every prepared row of a stopped host (below)
     * belongs to a write it left (#5520), and becomes unknown. A modify's or trash's inverse is limited
     * to the recorded messages, every other planned message reported unknown,
     * one with no recorded call included, whose first call may have run. A
     * draft save keeps the identity, provenance and snapshot it recorded, and
     * gains no draft id Google may have answered with (#5577). Nothing is run
     * again. Expired rows are settled too, before the prune, which keeps them
     * (#5577). Like send-lock cleanup, it covers retired chats too. A row
     * whose record is unreadable, a prepared write's (#5592) or an
     * interrupted undo's (#5599), becomes unknown with its record and
     * snapshot kept as stored, and stops no other row: a record that is not
     * JSON or not an object, one that names a key twice (it reads two ways),
     * one SQLite's JSON functions or the table's checks refuse, and an
     * undo's whose claim is not one. Such a row keeps why and when beside it
     * (`set_aside_reason`, `set_aside_at`, #5604), which a later start, which
     * skips it, keeps too. Returns how many settled, how many of those were
     * interrupted undos (#5599 item 48), the inverse ids of the unreadable
     * ones, and the places in that list of those that were an interrupted
     * undo's, so the host log names each as what it was, even where two
     * chats' rows share an id (#5599 item 37). The optional Calendar
     * counts and unreadable positions are subsets of the totals above.
     * An interrupted Calendar compensation occupies an undo slot.
     *
     * Another host sharing the database keeps its rows (#5604): only a row
     * whose `host_epoch` holds no lease live at `now` is a stopped host's, one
     * written before the lease (no host) included (`leaseLapsed`,
     * `packages/ui-server/src/google/host-lease.ts`).
     */
    settleInterruptedInversesAtHostStart: (
      now: number = Date.now(),
    ): {
      settled: number;
      settledUndos: number;
      unreadable: string[];
      unreadableUndos: number[];
      calendar?: { writes: number; compensations: number; unreadable: number[] };
      unreadableOperations?: number[];
    } =>
      db
        .transaction(() => {
          clock.parse(now);
          const unreadable: string[] = [],
            unreadableUndos: number[] = [];
          const unreadableOperations: number[] = [];
          const calendar = { writes: 0, compensations: 0, unreadable: [] as number[] };
          /**
           * Settles each row in a savepoint of its own (#5599). `settle` answers
           * whether the row's record was readable. A row whose record is not, or
           * whose own write fails (its savepoint then rolls back that row
           * alone), has only its state and why it was set aside, and when, set
           * (#5604), so its record and snapshot stay as stored, and is named; it
           * stops no other row (#5592).
           */
          const settleEach = <
            Row extends { session_id: string; inverse_id: string; operation: string },
          >(
            rows: readonly Row[],
            from: "prepared" | "undoing",
            settle: (row: Row) => boolean,
          ) => {
            for (const row of rows) {
              let readable = false;
              try {
                // Isolate unreadable or conflicting operations without
                // acting on the record or changing its bytes.
                if (row.operation !== "unknown" && row.operation !== "calendar.unknown")
                  readable = db.transaction(() => settle(row))();
              } catch {
                /* Its own write failed: unreadable, as stored. */
              }
              if (readable) continue;
              if (row.operation === "unknown") unreadableOperations.push(unreadable.length);
              else if (row.operation.startsWith("calendar."))
                calendar.unreadable.push(unreadable.length);
              if (from === "undoing") unreadableUndos.push(unreadable.length);
              unreadable.push(row.inverse_id);
              const reason: GoogleSetAsideReason =
                from === "prepared" ? "write_record_unreadable" : "undo_record_unreadable";
              db.query(
                "UPDATE google_inverses SET state='unknown', set_aside_reason=?, set_aside_at=? WHERE session_id=? AND inverse_id=? AND state=?",
              ).run(reason, now, row.session_id, row.inverse_id, from);
            }
          };
          // Only a row whose host's lease lapsed at `now`, or that names no host, is a stopped host's (#5604).
          const rows = db
            .query(
              `SELECT session_id,inverse_id,${INVERSE_OPERATION_SQL} AS operation,inverse_json FROM google_inverses WHERE state='prepared' AND ${leaseLapsed("host_epoch")}`,
            )
            .all(now) as {
            session_id: string;
            inverse_id: string;
            operation: string;
            inverse_json: string;
          }[];
          // A write a stopped process left never executes as prepared (#5592).
          settleEach(rows, "prepared", (row) => {
            // A record that names a key twice is unreadable to it too (`ambiguousJson`, #5599).
            const { inverse, unreadable: unread } = settledGmailInverse(
              row.operation,
              row.inverse_json,
            );
            if (unread) return false;
            if (inverse)
              db.query(
                "UPDATE google_inverses SET state='unknown', inverse_json=? WHERE session_id=? AND inverse_id=? AND state='prepared'",
              ).run(JSON.stringify(inverse), row.session_id, row.inverse_id);
            else
              db.query(
                "UPDATE google_inverses SET state='unknown' WHERE session_id=? AND inverse_id=? AND state='prepared'",
              ).run(row.session_id, row.inverse_id);
            return true;
          });
          // An undo a stopped process left (#4217): one that may have sent a request is unknown, never done, and keeps
          // no snapshot; one that never reached its first request is confirmed again, exactly as it was.
          // Its record is read raw and parsed here, as `settledGmailInverse` does (#5599).
          const undos = db
            .query(
              `SELECT session_id,inverse_id,${INVERSE_OPERATION_SQL} AS operation,inverse_json,${unsettledTarget} AS unsettled FROM google_inverses WHERE state='undoing' AND ${leaseLapsed("host_epoch")}`,
            )
            .all(now) as ((typeof rows)[number] & { unsettled: number })[];
          const isCalendar = (row: (typeof rows)[number]) => row.operation.startsWith("calendar.");
          calendar.writes = rows.filter(isCalendar).length;
          calendar.compensations = undos.filter(isCalendar).length;
          let confirmedAgain = 0;
          settleEach(undos, "undoing", (row) => {
            const claim = claimOf(row.inverse_json);
            // An unreadable record, or a claim that is not one, may have sent: nothing in it is replaced.
            if (!claim) return false;
            if (!claim.dispatching) {
              if (row.unsettled) return false;
              db.query(
                "UPDATE google_inverses SET state='confirmed', inverse_json=json_remove(inverse_json,'$.undo') WHERE session_id=? AND inverse_id=? AND state='undoing'",
              ).run(row.session_id, row.inverse_id);
              if (isCalendar(row)) calendar.compensations--;
              confirmedAgain++;
              return true;
            }
            const undo = {
              ...claim,
              dispatching: true,
              interrupted: true,
              outcome: "unknown",
              restored: [],
              unchanged: [],
              unknown: [],
              partial: false,
              at: now,
            };
            db.query(
              "UPDATE google_inverses SET state='unknown', snapshot=NULL, inverse_json=json_set(inverse_json,'$.undo',json(?)) WHERE session_id=? AND inverse_id=? AND state='undoing'",
            ).run(JSON.stringify(undo), row.session_id, row.inverse_id);
            return true;
          });
          return {
            settled: rows.length + undos.length - confirmedAgain,
            settledUndos: undos.length - confirmedAgain,
            ...(calendar.writes || calendar.compensations ? { calendar } : {}),
            ...(unreadableOperations.length ? { unreadableOperations } : {}),
            unreadable,
            unreadableUndos,
          };
        })
        .immediate(),
    /** A recorded admission whose write never reached dispatch leaves nothing to undo. */
    withdrawInverse: (sessionId: string, inverseId: string): number =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          db.query(
            "DELETE FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared'",
          ).run(sessionId, inverseId);
          return written();
        })
        .immediate(),
    // A failed settlement may leave only the original target visible.
    // Preserve the returned target separately before releasing the account
    // lock. Never overwrite the original create receipt or an ambiguous field.
    retainCalendarTarget: (
      sessionId: string,
      inverseId: string,
      target: string,
      callId: string | null,
    ) =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          inverseResultSchema.shape.returnedTarget.unwrap().parse(target);
          const row = db
            .query(
              "SELECT precondition_json,inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND state=?",
            )
            .get(sessionId, inverseId, callId === null ? "prepared" : "undoing") as {
            precondition_json: string;
            inverse_json: string;
          } | null;
          if (!row || (callId !== null && claimOf(row.inverse_json)?.call_id !== callId)) return;
          const precondition = storedRecord(row.precondition_json);
          if (!precondition || "unsettledTarget" in precondition) return;
          db.query(`UPDATE google_inverses SET precondition_json=json_set(precondition_json,'$.unsettledTarget',?)
          WHERE session_id=? AND inverse_id=?`).run(target, sessionId, inverseId);
        })
        .immediate(),
    // Downgrade only: it cannot resurrect a retired chat's rows, so its retry never loops on one.
    // A prepared modify keeps only the inverse of the calls it recorded (#5520), and of every message
    // `confirmed` names: Google confirmed it changed, though its own record may be missing (#5592).
    // A modify that stopped at a failed call and could not be narrowed keeps exactly `partial`, the
    // inverse of what it changed with its own unknown set, which already holds what Google confirmed (#5604).
    // A prepared record that reads two ways (it names a key twice) or none is marked with its record as stored,
    // `partial` included (#5599 items 47 and 50): nothing is derived from it, and nothing replaces it. A marking that
    // keeps the record changes only the state and never names the record, so one the table's checks refuse is
    // marked too (#5599 item 51), as host start's settlement marks it.
    markInverseUnknown: (
      sessionId: string,
      inverseId: string,
      confirmed: readonly string[] | GoogleInverseResult = [],
      partial?: Record<string, unknown>,
    ): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          // A Calendar create has no event ID until Google answers.
          // An unverifiable effect or a failed local confirmation can
          // still leave evidence of which event might have changed.
          // Never repair or replace an ambiguous record.
          if (!Array.isArray(confirmed)) {
            const { returnedTarget, ...result } = inverseResultSchema.parse(confirmed);
            const row = db
              .query(
                "SELECT inverse_json,precondition_json FROM google_inverses WHERE session_id=? AND inverse_id=?",
              )
              .get(sessionId, inverseId) as {
              inverse_json: string;
              precondition_json: string;
            } | null;
            if (!row) return;
            // Keep each readable source independently, in this transaction.
            // Even naming a malformed column in SET re-runs its CHECK.
            db.query(
              "UPDATE google_inverses SET state='unknown' WHERE session_id=? AND inverse_id=?",
            ).run(sessionId, inverseId);
            if (returnedTarget && storedRecord(row.precondition_json) !== null)
              db.query(`UPDATE google_inverses SET precondition_json=json_set(precondition_json,'$.returnedTarget',?)
                WHERE session_id=? AND inverse_id=?`).run(returnedTarget, sessionId, inverseId);
            if (storedRecord(row.inverse_json) !== null)
              db.query(`UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.result',json(?))
                WHERE session_id=? AND inverse_id=?`).run(
                JSON.stringify(result),
                sessionId,
                inverseId,
              );
            return;
          }
          const known = z.array(id).max(25).parse(confirmed);
          const exact =
            partial === undefined ? undefined : z.record(z.string(), z.unknown()).parse(partial);
          const prepared = db
            .query(
              "SELECT inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND state='prepared' AND operation IN ('gmail.modify','gmail.trash')",
            )
            .get(sessionId, inverseId) as { inverse_json: string } | null;
          const record = prepared ? storedRecord(prepared.inverse_json) : null;
          const unknown =
            record === null ? null : (exact ?? unknownGmailMessagesInverse(record, known));
          if (unknown)
            db.query(
              "UPDATE google_inverses SET state='unknown', inverse_json=? WHERE session_id=? AND inverse_id=?",
            ).run(JSON.stringify(unknown), sessionId, inverseId);
          else
            db.query(
              "UPDATE google_inverses SET state='unknown' WHERE session_id=? AND inverse_id=?",
            ).run(sessionId, inverseId);
        })
        .immediate(),
    /**
     * A draft write Google answered with an id whose draft could not be verified
     * (#4213), or one Google confirmed whose confirmation here failed (#5577):
     * unknown, so never executable, with that id kept as its known target.
     * Downgrade only, like `markInverseUnknown`. A confirmed record stays only
     * when it keeps this write's own result (`own`, a draft's id and
     * fingerprint): one whose confirmation committed another result before its
     * reply was lost leaves `confirmed` too, as a prepared one does, so its undo
     * is never offered under a fingerprint this write did not leave (#5604
     * item 35). Without `own`, no confirmed record is this write's. The whole
     * record reads one way first (#5599 item 50): one that reads two ways, or
     * none, is no write's own, and is marked with only its state changed, its
     * record as stored (#5599 item 51).
     */
    markInverseUnverified: (
      sessionId: string,
      inverseId: string,
      draftId: string,
      rawOwn?: GoogleInverseResult,
    ): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          const target = z.string().regex(GMAIL_DRAFT_ID_PATTERN).parse(draftId);
          const own = rawOwn === undefined ? null : inverseResultSchema.parse(rawOwn);
          const row = db
            .query(
              "SELECT state,inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=? AND operation='gmail.draft.save'",
            )
            .get(sessionId, inverseId) as { state: string; inverse_json: string } | null;
          if (!row) return;
          const record = storedRecord(row.inverse_json);
          const stored = (record?.result ?? null) as { id?: unknown; fingerprint?: unknown } | null;
          if (
            row.state === "confirmed" &&
            own !== null &&
            typeof stored === "object" &&
            stored !== null &&
            stored.id === own.id &&
            stored.fingerprint === own.fingerprint
          )
            return;
          if (record === null) {
            db.query(
              "UPDATE google_inverses SET state='unknown' WHERE session_id=? AND inverse_id=? AND operation='gmail.draft.save'",
            ).run(sessionId, inverseId);
            return;
          }
          db.query(`UPDATE google_inverses SET state='unknown', inverse_json=json_set(inverse_json,'$.result',json(?))
        WHERE session_id=? AND inverse_id=? AND operation='gmail.draft.save'`).run(
            JSON.stringify({ id: target, verified: false }),
            sessionId,
            inverseId,
          );
        })
        .immediate(),
    pruneExpiredInverses: (now: number): number =>
      db
        .transaction(() => {
          clock.parse(now);
          // Removal cannot resurrect authority or content; it also cleans retired leftovers. An unknown
          // row is the record that a change may have happened, so expiry ends only its undo (#5577). A
          // running undo settles its own row first (#4217), and so does a write still in flight: on a
          // running host a prepared row is that write's, since start-up settled every one a stopped
          // process left (#5128).
          // Keep the event text out of expired Calendar records, even when
          // inconsistent target evidence means the warning has to survive.
          db.query(
            `UPDATE google_inverses SET snapshot=NULL WHERE expires_at<=? AND snapshot IS NOT NULL AND state IN ('confirmed','undone','unknown') AND ${CALENDAR_INVERSE_SQL}`,
          ).run(now);
          db.query(
            `DELETE FROM google_inverses WHERE expires_at<=? AND state IN ('confirmed','undone') AND NOT ${CALENDAR_INVERSE_SQL}`,
          ).run(now);
          let removed = written();
          const calendar = db.query<
            {
              rowid: string;
              account_identity: string;
              inverse_json: string;
              precondition_json: string;
            },
            [number]
          >(
            `SELECT CAST(rowid AS TEXT) AS rowid,account_identity,inverse_json,precondition_json FROM google_inverses
             WHERE expires_at<=? AND ${CALENDAR_INVERSE_SQL} AND ${INVERSE_STATE_SQL} IN ('confirmed','undone')`,
          );
          const expired: string[] = [];
          for (const row of calendar.iterate(now))
            if (calendarTargetVerified(row)) expired.push(row.rowid);
          const drop = db.query("DELETE FROM google_inverses WHERE rowid=?");
          for (const rowid of expired) {
            drop.run(rowid);
            removed += written();
          }
          return removed;
        })
        .immediate(),
    /**
     * Undo (#4217): one undo call claims a confirmed, live inverse. Exactly one
     * of two concurrent claims wins; the other, and a claim of an inverse that
     * is used, unknown, running or expired, answers false. A claimed inverse is
     * never offered or claimed again until the undo releases it. The claim
     * records the claiming host (`hostEpoch`, #5604), so another host's start
     * leaves a running undo alone. A record that reads two ways (it names a
     * key twice) or none is never claimed: it answers false, as stored
     * (#5599 item 47), and the undo then refuses it `record_unreadable`.
     */
    claimInverseUndo: (
      sessionId: string,
      inverseId: string,
      callId: string,
      hostEpoch: string | null = null,
    ): boolean =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          id.nullable().parse(hostEpoch);
          const undo = claimSchema.parse({
            call_id: callId,
            started_at: Date.now(),
            dispatching: false,
          });
          const row = db
            .query(
              `SELECT inverse_json,precondition_json,account_identity,${CALENDAR_INVERSE_SQL} AS calendar FROM google_inverses WHERE session_id=? AND inverse_id=? AND ${INVERSE_STATE_SQL}='confirmed' AND expires_at>?`,
            )
            .get(sessionId, inverseId, Date.now()) as {
            inverse_json: string;
            precondition_json: string;
            account_identity: string;
            calendar: number;
          } | null;
          if (
            !row ||
            storedRecord(row.inverse_json) === null ||
            (row.calendar && !calendarTargetVerified(row))
          )
            return false;
          db.query(`UPDATE google_inverses SET state='undoing', host_epoch=?, inverse_json=json_set(inverse_json,'$.undo',json(?))
        WHERE session_id=? AND inverse_id=? AND state='confirmed'`).run(
            hostEpoch,
            JSON.stringify(undo),
            sessionId,
            inverseId,
          );
          return written() === 1;
        })
        .immediate(),
    /**
     * Durable before the undo's first request: from here, a process that stops leaves it unknown (#4217). Only the
     * claiming call's claim, read from a record that reads one way, is marked (#5599 item 47): any other throws, as
     * stored.
     */
    markUndoDispatching: (sessionId: string, inverseId: string, callId: string): void =>
      db
        .transaction(() => {
          live(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          if (claimedBy(sessionId, inverseId) !== callId)
            throw new Error("Google undo is not claimed by this call");
          db.query(`UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.undo.dispatching',json('true'))
        WHERE session_id=? AND inverse_id=? AND state='undoing'`).run(sessionId, inverseId);
        })
        .immediate(),
    /**
     * An undo that sent Google nothing that can have run: the inverse is
     * confirmed again, exactly as it was. Only the claiming call releases, and,
     * like send-lock cleanup, a retired chat's row too. A claim read from a
     * record that reads two ways (it names a key twice) or none is no one's:
     * nothing is released, the row stays as stored, and host start sets it
     * aside (#5599 item 47).
     */
    releaseInverseUndo: (sessionId: string, inverseId: string, callId: string): number =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          if (claimedBy(sessionId, inverseId) !== callId) return 0;
          db.query(`UPDATE google_inverses SET state='confirmed', inverse_json=json_remove(inverse_json,'$.undo')
        WHERE session_id=? AND inverse_id=? AND state='undoing'`).run(sessionId, inverseId);
          return written();
        })
        .immediate(),
    /**
     * An undo that reached Google settles its inverse as used, never to run
     * again (#4217): `undone` when Google confirmed it (a partial one keeps
     * which targets were and were not restored), or `unknown` when a request
     * that may have run lost its answer, kept past its expiry as the record of
     * what may have changed (#5577). The snapshot goes either way: nothing
     * will restore it. A row its chat's deletion already removed leaves
     * nothing to settle. A claim read from a record that reads two ways (it
     * names a key twice) or none is no one's: the settlement throws, the row
     * stays as stored, and host start sets it aside (#5599 item 47). That
     * failure carries `GOOGLE_RECORD_UNREADABLE`, so its caller stops
     * retrying it (#5599 item 52).
     */
    settleInverseUndo: (
      sessionId: string,
      inverseId: string,
      callId: string,
      rawOutcome: GoogleUndoSettlement,
    ): void =>
      db
        .transaction(() => {
          id.parse(sessionId);
          id.parse(inverseId);
          id.parse(callId);
          const outcome = settlementSchema.parse(rawOutcome);
          const row = db
            .query(
              "SELECT state,inverse_json FROM google_inverses WHERE session_id=? AND inverse_id=?",
            )
            .get(sessionId, inverseId) as { state: string; inverse_json: string } | null;
          if (!row) return;
          if (row.state !== "undoing") throw new Error("Google undo is not claimed by this call");
          // A claim its record cannot give is the record's own failure, which no retry mends (#5599 item 52).
          const claim = claimOf(row.inverse_json);
          if (!claim) throw unreadableRecord();
          if (claim.call_id !== callId) throw new Error("Google undo is not claimed by this call");
          const undo = undoSchema.parse({ ...claim, ...outcome, at: Date.now() });
          db.query(
            `UPDATE google_inverses SET state=?, snapshot=NULL, inverse_json=json_set(inverse_json,'$.undo',json(?)) WHERE session_id=? AND inverse_id=?`,
          ).run(
            outcome.outcome === "done" ? "undone" : "unknown",
            JSON.stringify(undo),
            sessionId,
            inverseId,
          );
        })
        .immediate(),
  };
}

/**
 * `hostEpoch` is this host's (#5604): every prepared inverse it commits and
 * every undo it claims carries it, so another host's start leaves the row
 * while this host's lease is live. Without one a row names no host, and any
 * host start settles it.
 */
export function createGoogleStateWrites(db: Database, writer?: SqliteWriter, hostEpoch?: string) {
  const call = procedureCaller(db, { url, setup }, undefined, writer);
  const host = hostEpoch ?? null;
  // Even the independent digest write can fail. Keep the affected event
  // unavailable on this host until the local retry commits or the row goes.
  const pending = new Map<string, { sessionId: string; inverseId: string; target: string }>();
  const settle = async (
    sessionId: string,
    inverseId: string,
    target: string | undefined,
    callId: string | null,
    commit: () => Promise<void>,
  ) => {
    if (!target) return commit();
    const key = JSON.stringify([sessionId, inverseId]);
    pending.set(key, { sessionId, inverseId, target });
    try {
      await commit();
      pending.delete(key);
    } catch (cause) {
      // Preserve the settlement error for the normal local retry policy.
      await call("retainCalendarTarget", sessionId, inverseId, target, callId).catch(() => {});
      throw cause;
    }
  };
  return {
    calendarTargetPending(target: string) {
      for (const [key, entry] of pending) {
        if (entry.target !== target) continue;
        if (
          db
            .query("SELECT 1 FROM google_inverses WHERE session_id=? AND inverse_id=?")
            .get(entry.sessionId, entry.inverseId)
        )
          return true;
        pending.delete(key);
      }
      return false;
    },
    clearCalendarTargets: () => pending.clear(),
    /**
     * Whether a send card holds `draftId` against this host's draft write now, read synchronously on this connection
     * (`isDraftSendLocked`): a draft undo checks it as its request leaves and as it answers Google (#5604 item 63).
     */
    draftSendLocked: (brainId: string, account: string, draftId: string, now: number): boolean =>
      isDraftSendLocked(db, brainId, account, draftId, host, now),
    /** Whether a send card's own lock still holds its draft, read synchronously (`holdsSendLock`, #5604 I1 D10). */
    holdsSendLock: (sessionId: string, cardId: string, draftId: string, now: number): boolean =>
      holdsSendLock(db, sessionId, cardId, draftId, now),
    acquireSendLock: (lock: GoogleSendLock) => call("acquireSendLock", lock),
    releaseSendLock: (sessionId: string, cardId: string, requireLive = false) =>
      call("releaseSendLock", sessionId, cardId, requireLive),
    /**
     * Reserves a draft for one draft save's or undo's request, with the last send-lock check, as this host
     * (`reserveDraftMutation`, #5604 item 72); `reservationId` is the call's own id, which ends it.
     */
    reserveDraftMutation: (
      reservationId: string,
      brainId: string,
      account: string,
      draftId: string,
    ) => call("reserveDraftMutation", reservationId, brainId, account, draftId, host),
    releaseDraftMutation: (reservationId: string) => call("releaseDraftMutation", reservationId),
    clearSendLocksAtHostStart: (now?: number) => call("clearSendLocksAtHostStart", now),
    commitGoogleDecision: (
      event: GoogleDecisionEvent,
      inverse: GoogleInversePrepared | null,
      generation?: GovernanceWriterGeneration,
    ) => call("commitGoogleDecision", event, inverse, host, generation ?? null),
    confirmInverse: (sessionId: string, inverseId: string, result?: GoogleInverseResult) =>
      call("confirmInverse", sessionId, inverseId, result),
    inverseState: (sessionId: string, inverseId: string, result?: GoogleInverseResult) =>
      call("inverseState", sessionId, inverseId, result),
    narrowInverse: (sessionId: string, inverseId: string, inverse: Record<string, unknown>) =>
      call("narrowInverse", sessionId, inverseId, inverse),
    recordInverseChange: (sessionId: string, inverseId: string, messageId: string) =>
      call("recordInverseChange", sessionId, inverseId, messageId),
    settleInterruptedInversesAtHostStart: (now?: number) =>
      call("settleInterruptedInversesAtHostStart", now),
    withdrawInverse: (sessionId: string, inverseId: string) =>
      call("withdrawInverse", sessionId, inverseId),
    markInverseUnknown: (
      sessionId: string,
      inverseId: string,
      confirmed?: readonly string[] | GoogleInverseResult,
      partial?: Record<string, unknown>,
    ) =>
      settle(
        sessionId,
        inverseId,
        confirmed && "returnedTarget" in confirmed ? confirmed.returnedTarget : undefined,
        null,
        () => call("markInverseUnknown", sessionId, inverseId, confirmed, partial),
      ),
    markInverseUnverified: (
      sessionId: string,
      inverseId: string,
      draftId: string,
      own?: GoogleInverseResult,
    ) => call("markInverseUnverified", sessionId, inverseId, draftId, own),
    pruneExpiredInverses: (now: number) => call("pruneExpiredInverses", now),
    claimInverseUndo: (sessionId: string, inverseId: string, callId: string) =>
      call("claimInverseUndo", sessionId, inverseId, callId, host),
    markUndoDispatching: (sessionId: string, inverseId: string, callId: string) =>
      call("markUndoDispatching", sessionId, inverseId, callId),
    releaseInverseUndo: (sessionId: string, inverseId: string, callId: string) =>
      call("releaseInverseUndo", sessionId, inverseId, callId),
    settleInverseUndo: (
      sessionId: string,
      inverseId: string,
      callId: string,
      outcome: GoogleUndoSettlement,
    ) =>
      settle(sessionId, inverseId, outcome.calendarTarget, callId, () =>
        call("settleInverseUndo", sessionId, inverseId, callId, outcome),
      ),
  };
}

/**
 * Only a current, live card owns a draft: whether a send card holds the draft against a draft write of the host
 * `hostEpoch`, by a live lock of this host's or of another host whose lease is live at `now` (#5604 item 31). A
 * stopped host's lock confers nothing; the next host start deletes it. A caller that names no host (`null`) cannot
 * tell its own lock from a stopped host's, so every unexpired lock holds the draft against it.
 */
export function isDraftSendLocked(
  db: Database,
  brainId: string,
  account: string,
  draftId: string,
  hostEpoch: string | null,
  now: number,
): boolean {
  return !!db
    .query(
      `SELECT 1 FROM google_send_locks WHERE brain_id=? AND account=? AND draft_id=? AND expires_at>?
        AND (? IS NULL OR host_epoch=? OR NOT ${leaseLapsed("host_epoch")})`,
    )
    .get(brainId, account, draftId, now, hostEpoch, hostEpoch, now);
}

/**
 * Whether the send card `cardId` of `sessionId` still holds its own lock on `draftId` at `now` (#5604 I1 D10): its
 * own row, unexpired. A lock another card took once this card's expired, or once another host's start deleted it,
 * is that card's, never this one's.
 */
export function holdsSendLock(
  db: Database,
  sessionId: string,
  cardId: string,
  draftId: string,
  now: number,
): boolean {
  return !!db
    .query(
      "SELECT 1 FROM google_send_locks WHERE session_id=? AND card_id=? AND draft_id=? AND expires_at>?",
    )
    .get(sessionId, cardId, draftId, now);
}
