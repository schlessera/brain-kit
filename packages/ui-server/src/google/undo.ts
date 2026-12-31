/**
 * Undo of a reversible Gmail write from the turn journal (#4217, plan §7).
 *
 * The owner asks, on screen, to run one recorded inverse. Undo is an owner
 * action, not a model's: nothing it reads or writes returns to a model, so it
 * raises no approval card and passes no training gate. The owner's Undo click
 * is the consent for exactly that undo: when Google asks to confirm the
 * undo's own write (the same tool and arguments the undo sends), Allow once
 * answers it, once (`googleUndoConfirmations`); when Google asks to approve a
 * precondition read of the undo's own targets, Allow once answers it, once
 * each, and so does each read-back the undo makes of its own target: a draft
 * update's draft, and each message a trash's undo took out of Trash (#6003,
 * `answerUndoRead`). Anything else Google asks during the undo is
 * declined. It passes, in order:
 *
 * 1. Owner authority, before anything is read: the principal is the brain's
 *    Google owner (`principal`), and is again as each request leaves (the
 *    live checks below). The undo routes (`createGoogleUndoRoutes`,
 *    `../routes/google-undo.ts`) check, at entry and again after the body is
 *    read, that the request is authenticated, its principal that owner, and
 *    the chat that principal's own and not retired.
 * 2. The inverse: in this chat and brain, `confirmed`, unexpired and unused.
 *    An `unknown` one, expired or not, refuses and lists what may have
 *    changed; a used, running or expired one refuses; a draft create's
 *    refuses because Google's Gmail MCP server cannot delete a draft.
 *    One call then claims it (`claimInverseUndo`): of two concurrent
 *    requests exactly one runs.
 * 3. Google admitted through the credential and transport the model's writes
 *    use: the host's `resolveAccount` (which refuses a connection without the
 *    Gmail write scope, #5518) and its MCP client (`transportFor`,
 *    `./host.ts`), under the write engine's account lock.
 * 4. The account still the inverse's account.
 * 5. The current policy's write scope for the inverse's operation: the undo
 *    is decided as the write it is (a modify of exactly those messages, or a
 *    draft update sending the snapshot back), before its reads and again
 *    with what they found (hidden labels included). An `ask` mode, or a class
 *    a card would show, is met by the owner's own request; a `deny` refuses.
 *
 * Then it reads the precondition through the same transport
 * (`prepareGmailUndo`), refusing and saying what changed when it fails, marks
 * itself as dispatching, durably, and runs the inverse once. Each request it
 * sends, every read's and every answer to Google included, passes the live
 * checks synchronously at its final admission (`admitUndoRead` for reads, the
 * write hooks' `admit` and `answer` for writes): once they fail, nothing
 * further leaves, and a read they stopped ends the undo as a revoked one
 * before its write does. It settles
 * the inverse as used: `undone`, or `unknown` when a request that may have run
 * lost its answer (never done, #5577 discipline). One that sent nothing that
 * can have run gives the inverse back as it was.
 *
 * The used row is kept, without its snapshot, until it expires, so the
 * journal can say the change was undone rather than show nothing: the record
 * holds ids only. The host records every request as a `google_call` audit
 * line (`tool` `gmail_undo`, `actor` `user`).
 */
import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { compensationOf } from "./calendar-compensation.js";
import {
  calendarJournalKey,
  calendarTargetDigest,
  calendarPreconditionMatches,
  calendarTargetVerified,
} from "./calendar-evidence.js";
import {
  GMAIL_UNDO_CONFIRMATION_DECLINED,
  gmailHiddenLabels,
  gmailUndoCall,
  prepareGmailUndo,
  type GmailPreparedUndo,
  type GmailUndoTarget,
  type GoogleMcpClient,
  type McpApproval,
  type McpInput,
  type McpReadOperation,
  type McpWriteConfirmation,
  type McpWriteHooks,
} from "@schlessera/brain-common/internal/google-mcp";
import { storedRecord } from "@schlessera/brain-common/internal/google-ledger";
import {
  decideGoogleCall,
  decideGoogleCallBeforePreReads,
  GooglePreparationError,
  type GoogleDecisionFacts,
  type GoogleError,
  type GooglePolicy,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import type { GoogleUndoAnsweredRead } from "@schlessera/brain-ui-sdk/protocol";
import type { GoogleCallAudit } from "./host.js";
import type { GoogleReadApprovalAudit } from "./read-approvals.js";
import {
  failedOnRecord,
  GOOGLE_UNDO_READS_KEPT,
  googleUndoReadsSchema,
  type createGoogleStateWrites,
  type GoogleSetAsideReason,
  type GoogleUndoSettlement,
  CALENDAR_INVERSE_SQL,
  INVERSE_OPERATION_SQL,
  INVERSE_STATE_SQL,
} from "./state-writes.js";
import { GOOGLE_UNDO_LOCK_WAIT_MS, withholdConfirmation } from "./write-engine.js";
import { googleFailureClass, googleRefusalFrom } from "./call-log.js";

/** Why an inverse offers no Undo now. */
const GOOGLE_UNDO_REASONS = [
  "undo_running",
  "undone",
  "undone_partly",
  "outcome_unknown",
  "undo_outcome_unknown",
  "expired",
  "write_in_progress",
  "draft_cannot_be_deleted",
  "undo_would_clear",
  "snapshot_not_restorable",
  "nothing_to_undo",
  "record_unreadable",
  "separate_approval",
] as const;
type GoogleUndoReason = (typeof GOOGLE_UNDO_REASONS)[number];

/** One recorded inverse of this chat, for the owner's journal. */
interface GoogleUndoEntry {
  compensation?: boolean;
  inverseId: string;
  /** The write it reverses: the journal row's `callId`. */
  callId: string;
  turnId: string;
  operation: string;
  createdAt: number;
  expiresAt: number;
  /** Whether Undo runs now, and why not when it does not. */
  undo: { available: boolean; reason: GoogleUndoReason | null };
  /** The reads its used undo answered, when Google asked any (#5774). */
  reads?: GoogleUndoAnsweredRead[];
}

/** A write, or an undo, whose outcome is unknown: what may have changed. */
interface GoogleUnknownChange {
  inverseId: string;
  callId: string;
  turnId: string;
  operation: string;
  /** `write`: the change's own outcome is unknown; `undo`: an undo of it may have run. */
  cause: "write" | "undo";
  /** Past its seven days: kept as the record, never executable (#5577). */
  expired: boolean;
  messageIds: string[];
  draftIds: string[];
  /** A draft create Google may have run without its id coming back: a draft may exist that cannot be named. */
  unnamedDraft: boolean;
  /** Messages and drafts, the unnamed one included. */
  count: number;
  /** Present when host start set the row aside, its record unreadable and kept as stored: why, and when (#5604). */
  setAside?: { reason: GoogleSetAsideReason; at: number };
  /** The reads its undo answered, when Google asked any (#5774). */
  reads?: GoogleUndoAnsweredRead[];
}

export interface GoogleUndoListing {
  inverses: GoogleUndoEntry[];
  /** The newest 1,000 are listed; more remain. */
  truncated: boolean;
  /** Every unknown change of the chat, expired ones included, until its chat is deleted or disconnect purges it. */
  unknown: { count: number; changes: GoogleUnknownChange[] };
  /** Present only while an undo or a Calendar review is held back, Google being disconnected or not known to be connected (#5974). */
  withheld?: true;
}

/** `reads`: each read request Google asked this undo to approve, and its answer (#5774); absent when it asked none. */
export type GoogleUndoResult =
  | {
      ok: true;
      inverseId: string;
      operation: string;
      restored: string[];
      reads?: GoogleUndoAnsweredRead[];
    }
  | {
      ok: false;
      inverseId: string;
      reads?: GoogleUndoAnsweredRead[];
      error: GoogleError;
      /** Reached Google, then stopped: what it restored and what it left. The inverse is used. */
      partial?: { restored: string[]; unchanged: string[] };
      /** The outcome is unknown, the change's or this undo's: what may have changed. */
      mayHaveChanged?: GoogleUnknownChange;
    };

interface InverseRow {
  inverse_id: string;
  call_id: string;
  turn_id: string;
  account_identity: string;
  operation: string;
  state: string;
  precondition_json: string;
  inverse_json: string;
  snapshot: Uint8Array | null;
  created_at: number;
  expires_at: number;
  set_aside_reason: GoogleSetAsideReason | null;
  set_aside_at: number | null;
  compensation_evidence: number;
}

// Inspect every claim, including duplicate keys. This marker can only
// label an unknown change, never authorize one. A dispatch marker can
// survive a lost outcome, and a reply can survive a lost dispatch marker.
const columns = (snapshot: boolean) => `inverse_id,call_id,turn_id,account_identity,
   CASE WHEN json_valid(inverse_json) THEN EXISTS (
     SELECT 1 FROM json_each(inverse_json) AS claim
     WHERE CASE WHEN claim.key='undo' AND claim.type='object' THEN EXISTS (
       SELECT 1 FROM json_each(claim.value)
       WHERE (key IN ('dispatching','interrupted') AND type='true')
         OR key IN ('outcome','calendarDecisionId','calendarEventId','calendarTarget','calendarFingerprint')
     ) ELSE 0 END
   ) ELSE 0 END AS compensation_evidence,
   ${INVERSE_OPERATION_SQL} AS operation,
   ${INVERSE_STATE_SQL} AS state,precondition_json,inverse_json,${snapshot ? "snapshot" : "NULL AS snapshot"},created_at,expires_at,set_aside_reason,set_aside_at`;

function checkedRow(row: InverseRow): InverseRow {
  if (
    (row.state === "confirmed" || row.state === "undone") &&
    row.operation.startsWith("calendar.") &&
    !calendarTargetVerified(row)
  )
    return { ...row, state: "unknown" };
  return row;
}

/** Reads this chat's inverses; never a write. */
export function createGoogleInverseReader(db: Database) {
  return {
    row(sessionId: string, brainId: string, inverseId: string) {
      const row = db
        .query<InverseRow, [string, string, string]>(
          `SELECT ${columns(true)} FROM google_inverses WHERE session_id=? AND brain_id=? AND inverse_id=?`,
        )
        .get(sessionId, brainId, inverseId);
      return row && checkedRow(row);
    },
    /** Any unresolved effect blocks this event. Otherwise compare the most
     * recent confirmed change across chats, including later compensations. */
    calendarEvidence(
      brainId: string,
      account: string,
      calendar: string,
      eventId: string,
      fingerprint: string,
    ) {
      // json_extract takes the first occurrence of a key. Match every
      // occurrence so storedRecord can reject ambiguous evidence for
      // either target without blocking an unrelated event. A matching
      // event id with no usable calendar cannot rule out this calendar.
      const key = calendarJournalKey(calendar);
      // Also search the independent precondition. A lost reply leaves no
      // result id, and damage to the inverse can remove its target entirely.
      // For a compensating delete the create had no preassigned id. Its
      // full result fingerprint can still identify an unresolved change.
      // Check the compensation's own reply as well as the original result.
      const target = calendarTargetDigest(account, calendar, eventId);
      // A create has no event ID yet. Its target digest identifies only
      // the calendar, so it needs an independent event ID match below.
      const createTarget = calendarTargetDigest(account, calendar, null);
      type Evidence = Pick<
        InverseRow,
        "inverse_json" | "precondition_json" | "state" | "operation"
      > & {
        decision_event_id: number;
        digest_match: number;
        create_calendar_match: number;
        account_match: number;
      };
      const rows = db
        .query<Evidence, string[]>(`WITH journal AS (
          -- Only records that hold one of the compared values, or one too odd
          -- to list (migration 147). Every condition below still decides.
          SELECT google_inverses.rowid AS recorded,
            inverse_json,precondition_json,state AS stored_state,${INVERSE_STATE_SQL} AS state,operation,decision_event_id,
            account_identity=? AS account_match
          FROM (SELECT DISTINCT session_id,inverse_id FROM google_inverse_keys WHERE brain_id=? AND key IN (?,?,?,'')) AS held
          CROSS JOIN google_inverses USING (session_id,inverse_id)
        ), candidates AS (
          SELECT *,
          CASE WHEN json_valid(precondition_json) THEN EXISTS (
            SELECT 1 FROM json_each(precondition_json)
            WHERE (key IN ('target','returnedTarget','unsettledTarget') AND value=?) OR (account_match AND key='snapshot' AND value=?)
          ) ELSE 0 END
          OR (${CALENDAR_INVERSE_SQL} AND state <> 'confirmed' AND CASE WHEN json_valid(inverse_json) THEN
          -- A confirmed write with conflicting IDs names every candidate
          -- explicitly below. Fall back to the snapshot for missing IDs,
          -- unresolved requests and separate compensation evidence.
          (stored_state <> 'confirmed' OR json_type(inverse_json,'$.undo') IS NOT NULL
            OR json_type(inverse_json,'$.result.id') IS NOT 'text'
            OR length(json_extract(inverse_json,'$.result.id')) NOT BETWEEN 1 AND 2048)
          AND EXISTS (
            SELECT 1 FROM json_each(inverse_json) AS field
            WHERE CASE WHEN field.key IN ('result','undo') AND field.type='object' THEN
              EXISTS (SELECT 1 FROM json_each(field.value) WHERE (account_match AND key=CASE field.key WHEN 'result' THEN 'fingerprint' ELSE 'calendarFingerprint' END AND value=?) OR (field.key='undo' AND key='calendarTarget' AND value=?))
            ELSE 0 END
          ) ELSE 0 END) AS digest_match,
          CASE WHEN json_valid(precondition_json) THEN EXISTS (
            SELECT 1 FROM json_each(precondition_json) WHERE key='target' AND value=?
          ) ELSE 0 END AS create_calendar_match,
          ${CALENDAR_INVERSE_SQL} AND CASE WHEN json_valid(inverse_json) THEN EXISTS (
            SELECT 1 FROM json_each(inverse_json) AS field
            WHERE (field.key='eventId' AND field.value=?)
              OR CASE WHEN field.key IN ('result','undo') AND field.type='object' THEN
                EXISTS (SELECT 1 FROM json_each(field.value) WHERE key=CASE field.key WHEN 'result' THEN 'id' ELSE 'calendarEventId' END AND value=?)
              ELSE 0 END
          ) ELSE 0 END AS id_match
          FROM journal
        ) SELECT * FROM candidates WHERE digest_match OR (account_match AND id_match) ORDER BY recorded`)
        .all(
          account,
          brainId,
          target,
          fingerprint,
          eventId,
          target,
          fingerprint,
          fingerprint,
          target,
          createTarget,
          eventId,
          eventId,
        );
      // A compensation changes the original row in place. Its own decision
      // orders that effect. An unknown or in-flight change has no safe order.
      let latest = 0;
      let baseline: unknown;
      for (const row of rows) {
        // Only a digest of the account, calendar and event can contradict
        // the stored account. It can block, never grant access to this row.
        if (!row.account_match) return null;
        const record = storedRecord(row.inverse_json);
        // SQLite cannot normalize internationalized domains. Only an
        // unambiguous other calendar can exclude an event-ID match.
        // Never discard independent evidence from the target or snapshot.
        const id = record?.calendar;
        if (typeof id !== "string" || !id.trim() || id.length > 2048) return null;
        if (calendarJournalKey(id) !== key) {
          if (row.digest_match || row.create_calendar_match) return null;
          continue;
        }
        if (row.state !== "confirmed" && row.state !== "undone") return null;
        // An update names its target twice. Match either id above so a
        // contradiction cannot hide the latest write behind an older one.
        const result = record?.result as { id?: unknown; fingerprint?: unknown } | undefined;
        const create = row.operation === "calendar.event.create";
        // A receipt-only change can establish a baseline, never a compensation.
        const receipt = record?.kind === "calendar.receipt" && record.operation === row.operation;
        if (
          !record ||
          (!receipt &&
            ((!create && row.operation !== "calendar.event.update") ||
              record.kind !== (create ? "calendar.remove" : "calendar.restore"))) ||
          (receipt &&
            (row.state !== "confirmed" ||
              ![
                "calendar.event.create",
                "calendar.event.update",
                "calendar.event.respond",
                "calendar.event.delete",
              ].includes(row.operation))) ||
          record.eventId !== (create ? null : eventId) ||
          result?.id !== eventId ||
          !calendarPreconditionMatches(
            row.precondition_json,
            account,
            calendar,
            create ? null : eventId,
            eventId,
            record.binding,
          )
        )
          return null;
        let decision = row.decision_event_id;
        let after: unknown = row.operation === "calendar.event.delete" ? null : result.fingerprint;
        if (!Number.isSafeInteger(decision) || decision <= 0) return null;
        if (row.state === "undone") {
          const undo = record.undo as
            | { outcome?: unknown; calendarDecisionId?: number; calendarFingerprint?: unknown }
            | undefined;
          const id = undo?.calendarDecisionId;
          if (undo?.outcome !== "done" || !id || !Number.isSafeInteger(id) || id <= decision)
            return null;
          decision = id;
          // A confirmed removal has no live snapshot that can match.
          after = create ? null : undo.calendarFingerprint;
        }
        if (decision === latest) return null;
        if (decision > latest) {
          latest = decision;
          baseline = after;
        }
      }
      if (!latest) return { decision: 0, fingerprint: null };
      // A deletion has no live baseline. Nor can an unreadable restoration
      // receipt establish the event that the journal last confirmed.
      if (typeof baseline !== "string" || !/^[a-f0-9]{64}$/.test(baseline)) return null;
      return { decision: latest, fingerprint: baseline };
    },
    /** Compensation must match the recorded event. Ordinary requests can
     * instead seek fresh approval of a new, fully verified snapshot. */
    calendarChanged(
      brainId: string,
      account: string,
      calendar: string,
      eventId: string,
      fingerprint: string,
    ) {
      const evidence = this.calendarEvidence(brainId, account, calendar, eventId, fingerprint);
      return !evidence || (evidence.fingerprint !== null && evidence.fingerprint !== fingerprint);
    },
    /** The newest `limit` + 1, and every unknown one. */
    rows(sessionId: string, brainId: string, limit: number) {
      const recent = db
        .query<InverseRow, [string, string, number]>(
          `SELECT ${columns(true)} FROM google_inverses WHERE session_id=? AND brain_id=? ORDER BY decision_event_id DESC LIMIT ?`,
        )
        .all(sessionId, brainId, limit + 1)
        .map(checkedRow);
      // A damaged target may be older than the visible page. Stream only
      // the metadata needed to decide whether it belongs in the warning list.
      const candidates = db.query<InverseRow, [string, string]>(
        `SELECT ${columns(false)} FROM google_inverses WHERE session_id=? AND brain_id=?
         AND (state='unknown' OR (state IN ('confirmed','undone') AND ${CALENDAR_INVERSE_SQL}))
         ORDER BY decision_event_id`,
      );
      const unknown: InverseRow[] = [];
      for (const candidate of candidates.iterate(sessionId, brainId)) {
        const row = checkedRow(candidate);
        if (row.state === "unknown") unknown.push(row);
      }
      return { recent, unknown };
    },
  };
}
export type GoogleInverseReader = ReturnType<typeof createGoogleInverseReader>;

const ids = z.array(z.string().min(1).max(2048)).max(25);
const modifyInverse = z.looseObject({
  kind: z.literal("gmail.modify"),
  changes: z
    .array(
      z.looseObject({
        message_id: z.string().min(1).max(2048),
        add_label_ids: ids,
        remove_label_ids: ids,
      }),
    )
    .max(25),
  unknown_message_ids: ids.optional(),
});
/** A trash's (#6003): each message it moved, with the labels the message held before. */
const trashInverse = z.looseObject({
  kind: z.literal("gmail.trash"),
  changes: z
    .array(
      z.looseObject({
        message_id: z.string().min(1).max(2048),
        label_ids: z.array(z.string().min(1).max(2048)).max(25),
      }),
    )
    .max(25),
  unknown_message_ids: ids.optional(),
});
const draftInverse = z.looseObject({
  kind: z.enum(["gmail.draft.delete", "gmail.draft.restore"]),
  draft_id: z.string().max(2048).optional(),
  created_by_brain_kit: z.boolean().optional(),
  undo_unavailable: z
    .looseObject({ reason: z.enum(["undo_would_clear", "snapshot_not_restorable"]) })
    .optional(),
  result: z
    .looseObject({ id: z.string().max(2048).optional(), fingerprint: z.string().optional() })
    .optional(),
});
const snapshotSchema = z.strictObject({
  to: z.array(z.string()).max(50),
  cc: z.array(z.string()).max(50),
  bcc: z.array(z.string()).max(50),
  subject: z.string(),
  body: z.string(),
});
const undoRecord = z.looseObject({
  outcome: z.enum(["done", "unknown"]).optional(),
  partial: z.boolean().optional(),
});

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
/**
 * Its undo record, when it has a readable one. The undo acts on a record's one reading (`storedRecord`), none when it
 * is not JSON, not an object, or names a key twice (#5599 items 40 and 53): `JSON.parse` keeps the last of such keys
 * and SQLite the first (`markUndoDispatching`, `releaseInverseUndo`, `./state-writes.ts`), so the undo refuses it
 * before offering or running it, as host start does.
 */
const undoOf = (row: InverseRow) => undoRecord.safeParse(storedRecord(row.inverse_json)?.undo).data;
/**
 * The reads a used undo answered (#5774), as its record keeps them, for display: none when it kept none, or when the
 * record or its reads cannot be read one way.
 */
function readsOf(row: InverseRow): { reads?: GoogleUndoAnsweredRead[] } {
  const reads = googleUndoReadsSchema.safeParse(
    (storedRecord(row.inverse_json)?.undo as { reads?: unknown } | undefined)?.reads,
  ).data;
  return reads?.length ? { reads } : {};
}
/**
 * Whether an undo of an unknown change may have run (#5599 item 41): host
 * start kept an interrupted undo as stored, whatever kept it (its record
 * unreadable or read two ways, refused, or its claim not one), since it may
 * have sent; or, for a row host start did not set aside, its undo record says
 * so. A row host start set aside is what its marker says: a write it kept as
 * stored is never an undo, whatever its record holds.
 */
const undoMayHaveRun = (row: InverseRow): boolean =>
  row.set_aside_reason !== null
    ? row.set_aside_reason === "undo_record_unreadable"
    : row.operation.startsWith("calendar.")
      ? !!row.compensation_evidence
      : undoOf(row)?.outcome === "unknown";
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

/** What a confirmed inverse would run, or why it cannot. */
function targetOf(row: InverseRow): { target: GmailUndoTarget } | { reason: GoogleUndoReason } {
  const inverse = storedRecord(row.inverse_json);
  if (row.operation === "gmail.modify") {
    const parsed = modifyInverse.safeParse(inverse);
    if (!parsed.success) return { reason: "record_unreadable" };
    if (parsed.data.changes.length === 0) return { reason: "nothing_to_undo" };
    return {
      target: {
        kind: "gmail.modify",
        changes: parsed.data.changes.map((change) => ({
          message_id: change.message_id,
          add_label_ids: [...change.add_label_ids],
          remove_label_ids: [...change.remove_label_ids],
        })),
      },
    };
  }
  if (row.operation === "gmail.trash") {
    const parsed = trashInverse.safeParse(inverse);
    if (!parsed.success) return { reason: "record_unreadable" };
    if (parsed.data.changes.length === 0) return { reason: "nothing_to_undo" };
    return {
      target: {
        kind: "gmail.trash",
        changes: parsed.data.changes.map((change) => ({
          message_id: change.message_id,
          label_ids: [...change.label_ids],
        })),
      },
    };
  }
  if (row.operation === "gmail.draft.save") {
    const parsed = draftInverse.safeParse(inverse);
    if (!parsed.success) return { reason: "record_unreadable" };
    if (parsed.data.kind === "gmail.draft.delete") return { reason: "draft_cannot_be_deleted" };
    if (parsed.data.undo_unavailable) return { reason: parsed.data.undo_unavailable.reason };
    if (row.snapshot === null) return { reason: "snapshot_not_restorable" };
    const snapshot = snapshotSchema.safeParse(parse(new TextDecoder().decode(row.snapshot)));
    const { draft_id: draftId, result } = parsed.data;
    if (
      !snapshot.success ||
      !draftId ||
      result?.id !== draftId ||
      typeof result.fingerprint !== "string"
    )
      return { reason: "record_unreadable" };
    return {
      target: {
        kind: "gmail.draft.restore",
        draft_id: draftId,
        created_by_brain_kit: parsed.data.created_by_brain_kit === true,
        fingerprint: result.fingerprint,
        snapshot: snapshot.data,
      },
    };
  }
  return { reason: "record_unreadable" };
}

/** Whether the inverse's undo runs now, and why not. */
function availability(
  row: InverseRow,
  now: number,
): { target: GmailUndoTarget } | { reason: GoogleUndoReason } {
  switch (row.state) {
    case "unknown":
      return { reason: undoMayHaveRun(row) ? "undo_outcome_unknown" : "outcome_unknown" };
    case "undoing":
      return { reason: "undo_running" };
    case "undone":
      return { reason: undoOf(row)?.partial ? "undone_partly" : "undone" };
    case "prepared":
      return { reason: "write_in_progress" };
    case "confirmed": {
      if (row.operation.startsWith("calendar.")) {
        if (row.expires_at <= now) return { reason: "expired" };
        const record = storedRecord(row.inverse_json);
        if (record?.kind === "calendar.receipt" && record.operation === row.operation)
          return { reason: "snapshot_not_restorable" };
        const proposal = compensationOf(row);
        if (proposal === "snapshot_not_restorable") return { reason: proposal };
        return { reason: proposal ? "separate_approval" : "record_unreadable" };
      }
      const target = targetOf(row);
      // A permanent reason says more than expiry does.
      if ("reason" in target) return target;
      return row.expires_at <= now ? { reason: "expired" } : target;
    }
    default:
      return { reason: "record_unreadable" };
  }
}

/**
 * What an unknown change may have touched: every message its record names, and its draft. A record read two ways
 * still names what `JSON.parse` reads: listing acts on nothing, and naming none would hide what may have changed.
 * The one reader of a stored record that does not go through `storedRecord`, as it only displays (#5599 item 54).
 */
function unknownChange(row: InverseRow, now: number): GoogleUnknownChange {
  const inverse = parse(row.inverse_json);
  let messageIds: string[] = [],
    draftIds: string[] = [],
    unnamedDraft = false;
  if (row.operation === "gmail.modify" || row.operation === "gmail.trash") {
    const parsed = (row.operation === "gmail.trash" ? trashInverse : modifyInverse).safeParse(
      inverse,
    );
    if (parsed.success)
      messageIds = sorted([
        ...parsed.data.changes.map((change) => change.message_id),
        ...(parsed.data.unknown_message_ids ?? []),
      ]);
  } else if (row.operation === "gmail.draft.save") {
    const parsed = draftInverse.safeParse(inverse);
    if (parsed.success) {
      draftIds = sorted(
        [parsed.data.draft_id, parsed.data.result?.id].filter(
          (value): value is string => typeof value === "string" && value.length > 0,
        ),
      );
      unnamedDraft = parsed.data.kind === "gmail.draft.delete" && draftIds.length === 0;
    }
  }
  return {
    inverseId: row.inverse_id,
    callId: row.call_id,
    turnId: row.turn_id,
    operation: row.operation,
    cause: undoMayHaveRun(row) ? "undo" : "write",
    expired: row.expires_at <= now,
    messageIds,
    draftIds,
    unnamedDraft,
    count:
      row.operation === "unknown" || row.operation.startsWith("calendar.")
        ? 1
        : messageIds.length + draftIds.length + (unnamedDraft ? 1 : 0),
    ...(row.set_aside_reason !== null && row.set_aside_at !== null
      ? { setAside: { reason: row.set_aside_reason, at: row.set_aside_at } }
      : {}),
    ...readsOf(row),
  };
}

const refusal = (
  reason: string,
  message: string,
  code: GoogleError["code"] = "policy_denied",
): GoogleError => ({ code, reason, message });
/** What a refusal of an undo that has none says. */
const REASON_ERRORS: Record<GoogleUndoReason, GoogleError> = {
  undo_running: refusal(
    "undo_running",
    "An undo of this change is already running. Nothing else was changed.",
  ),
  undone: refusal("undone", "This change was already undone. Nothing was changed."),
  undone_partly: refusal(
    "undone_partly",
    "This change was already undone as far as Gmail allowed, and an undo runs only once. Nothing was changed.",
  ),
  outcome_unknown: refusal(
    "outcome_unknown",
    "Whether this change happened is unknown, so it has no undo. Check the messages and drafts it names in Gmail. Nothing was changed.",
  ),
  undo_outcome_unknown: refusal(
    "undo_outcome_unknown",
    "An earlier undo of this change may have run, and an undo runs only once. Check the messages and drafts it names in Gmail. Nothing was changed.",
  ),
  expired: refusal(
    "expired",
    "This change's undo expired: an undo lasts seven days. Nothing was changed.",
  ),
  write_in_progress: refusal(
    "write_in_progress",
    "This change has not settled yet; its undo is available once it has. Nothing was changed.",
  ),
  draft_cannot_be_deleted: refusal(
    "draft_cannot_be_deleted",
    "A new draft cannot be undone: Gmail gives Brain no way to delete a draft. Delete it in Gmail if you do not want it. Nothing was changed.",
  ),
  undo_would_clear: refusal(
    "undo_would_clear",
    "This update filled a draft field that was empty, and Gmail cannot empty it again, so it cannot be undone. Nothing was changed.",
  ),
  snapshot_not_restorable: refusal(
    "snapshot_not_restorable",
    "Gmail would not take this draft's earlier text back, so this update cannot be undone. Nothing was changed.",
  ),
  nothing_to_undo: refusal(
    "nothing_to_undo",
    "This change changed nothing in Gmail, so there is nothing to undo. Nothing was changed.",
  ),
  separate_approval: refusal(
    "separate_approval",
    "Request a separate Calendar change and approve its exact card.",
  ),
  record_unreadable: refusal(
    "record_unreadable",
    "This change's undo record cannot be read, so it cannot run. Nothing was changed.",
    "unavailable",
  ),
};
const NOT_OWNER = refusal("not_owner", "Undo is the brain's owner's only. Nothing was changed.");
const NO_SUCH_UNDO = refusal(
  "no_such_undo",
  "This chat has no such undo. Nothing was changed.",
  "not_found",
);
const STATE_UNAVAILABLE = refusal(
  "state_unavailable",
  "Google write state is unavailable, so the undo did not run. Nothing was changed.",
  "unavailable",
);
const ACCOUNT_CHANGED = refusal(
  "account_changed",
  "The connected Google account is not the one this change was made in, so its undo cannot run. Nothing was changed.",
  "unavailable",
);
const ACCOUNT_BUSY = refusal(
  "account_busy",
  "Another Google change on this account is still running. Try the undo again in a moment. Nothing was changed.",
  "unavailable",
);
const POLICY_CHANGED = refusal(
  "policy_changed",
  "The Google policy changed while the undo was being checked. Nothing was changed; try again.",
);
const ADMISSION_CLOSED = refusal(
  "admission_closed",
  "This undo's admission closed when it ended. Nothing was changed.",
);
const ALREADY_DISPATCHED = refusal("already_dispatched", "This undo already used its admission.");
/** A send card holds the draft this undo would write (#5604 item 63), as it holds a draft save. */
const UNDO_DRAFT_LOCKED = refusal(
  "draft_locked",
  "This draft is waiting on an open send card, so its undo did not run. Nothing was changed; try again once the card is answered.",
  "draft_locked",
);
const UNDO_UNKNOWN: GoogleError = {
  code: "outcome_unknown",
  reason: "undo_outcome_unknown",
  message:
    "The undo may or may not have run in Gmail. Check the messages and drafts it names before doing anything else; it will not run again.",
};
/** The host's disconnect stopped the undo before its write could leave (#5756). */
const UNDO_DISCONNECTED = refusal(
  "disconnected",
  "Google was disconnected on this host, so the undo did not run. Nothing was changed.",
  "unavailable",
);
const UNDO_UNRECORDED: GoogleError = {
  code: "recording_unavailable",
  reason: "recording_unavailable",
  message: "Gmail made this undo, but its record could not be kept. It will not run again.",
};

/** Sorted-key JSON: an equal policy compares equal whatever its key order. */
const canonical = (value: unknown): string =>
  JSON.stringify(value ?? null, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

/** One confirmation Google asked for an undo's write, as the audit keeps it. */
type ConfirmationAudit = NonNullable<GoogleCallAudit["confirmations"]>[number];
/** One write request of an undo, as it sends it. */
type UndoRequest = GmailPreparedUndo["requests"][number];
/**
 * At most this many confirmations are kept with one undo's audit: one per call of a trash's undo, two for each of its
 * 25 messages (#6003), and one asked again.
 */
const CONFIRMATIONS_AUDITED = 51;
/** At most this many read approvals are kept with one undo's audit line (`approvals`, `../governance/events.ts`). */
const APPROVALS_AUDITED = 128;
const NO_PENDING_CONFIRMATION = refusal(
  "missing_confirmation",
  "No allowed confirmation is waiting for its answer. Nothing was changed.",
);

/**
 * Google's confirmation of an undo's writes (#4217): the owner's Undo click is
 * the consent for exactly the undo's own requests. Allow once goes only for
 * the request in flight, when Google names the same tool and the same
 * arguments the undo sent for it, at most once for that request, and only
 * while the live checks pass, again immediately before the answer leaves.
 * Anything else is declined, and the write does not run. Every request is
 * kept with the audit as metadata: `answeredBy: "undo"` once Allow once was
 * sent, `none` with why when it was declined, and an Allow once decided and
 * never sent withheld (`withholdConfirmation`, #5599 item 49).
 */
export function googleUndoConfirmations(options: {
  /** The undo's own request in flight, by its dispatch, or null when none is. */
  current(): { index: number; request: UndoRequest } | null;
  /** The live checks; null lets the answer go. */
  live(): GoogleError | null;
  /** Where each confirmation is kept, at most 51. */
  audit: ConfirmationAudit[];
}): Pick<McpWriteHooks, "confirm" | "answer" | "unanswered" | "unsent"> {
  let pending: ConfirmationAudit | null = null;
  /** The dispatches an Allow once was decided for: each request is confirmed at most once. */
  const allowed = new Set<number>();
  const entry = (request: Pick<McpWriteConfirmation, "tool" | "choices">): ConfirmationAudit => {
    const item: ConfirmationAudit = {
      tool: request.tool,
      choices: request.choices.slice(0, 16).map((choice) => choice.slice(0, 128)),
      answeredBy: "none",
      choice: null,
      reason: null,
    };
    if (options.audit.length < CONFIRMATIONS_AUDITED) options.audit.push(item);
    return item;
  };
  const live = (): GoogleError | null => {
    try {
      return options.live();
    } catch {
      return STATE_UNAVAILABLE;
    }
  };
  return {
    confirm: (request) => {
      pending = null;
      const item = entry(request);
      const own = options.current();
      if (
        !own ||
        allowed.has(own.index) ||
        request.tool !== own.request.tool ||
        canonical(request.arguments) !== canonical(own.request.arguments)
      ) {
        item.reason = "not_undo_request";
        return GMAIL_UNDO_CONFIRMATION_DECLINED;
      }
      if (!request.choices.includes("ALLOW_ONCE")) {
        item.reason = "allow_once_not_offered";
        return GMAIL_UNDO_CONFIRMATION_DECLINED;
      }
      const failure = live();
      if (failure) {
        item.reason = failure.reason ?? failure.code;
        return failure;
      }
      // Decided, not yet sent: recorded as answered only once its last check passes.
      allowed.add(own.index);
      pending = item;
      return null;
    },
    answer: () => {
      const item = pending;
      pending = null;
      if (!item) return NO_PENDING_CONFIRMATION;
      const failure = live();
      if (failure) {
        withholdConfirmation(item, "undo", failure);
        return failure;
      }
      item.answeredBy = "undo";
      item.choice = "ALLOW_ONCE";
      return null;
    },
    unanswered: (request) => {
      entry(request).reason = request.reason;
    },
    // An allowed answer that failed before it left is withheld with the failure's reason; nothing was sent.
    unsent: (failure) => {
      const item = pending;
      pending = null;
      if (item) withholdConfirmation(item, "undo", failure);
    },
  };
}

/**
 * One undo's own reads (#4217): while it reads its precondition, the owner's
 * Undo click approves the precondition read of each of the undo's own targets
 * (the messages or the draft its inverse names, and a target's own thread,
 * which the precondition reads while the policy hides labels), once each.
 * While it runs, it approves a draft update's read-back of its own draft
 * (#5599), or a trash's undo's of each of its own messages (#6003), once each. Before, between and after, and for anything else, Google's
 * approval is declined.
 * Nothing read this way reaches a model. Every request of every read the
 * undo sends, an approval's answer included, passes the undo's live checks
 * immediately before it leaves (`admitUndoRead`).
 */
export interface GoogleUndoReads {
  /**
   * Open while the precondition is read, and while a draft update's or a trash's undo runs: each read still approvable by its key,
   * with how many times. `threads`: a target's own read names its thread, which becomes approvable (the precondition's).
   */
  open: { remaining: Map<string, number>; threads: boolean } | null;
  /** The undo's live checks, once it has them; until then no read of it leaves. */
  live: (() => GoogleError | null) | null;
  /** What stopped one of its reads at its final admission, the first time one did: the undo ends with it. */
  stopped: GoogleError | null;
  /**
   * Each approval Google asked of the undo's reads, in order, with the id it named (#5774): the audit entry its
   * answer is recorded in, and whether Allow once was chosen for it. Shown to the owner (`undoAnsweredReads`).
   */
  answered: GoogleUndoAnswer[];
}
/** One approval an undo answered: its audit entry, the id the read named, and whether Allow once was chosen. */
interface GoogleUndoAnswer {
  entry: GoogleReadApprovalAudit;
  tool: GoogleUndoAnsweredRead["tool"];
  target: string | null;
  chosen: boolean;
}
export const googleUndoReads = (): GoogleUndoReads => ({
  open: null,
  live: null,
  stopped: null,
  answered: [],
});

/** The argument naming what each read tool reads: the read's target. */
const TARGET_ARGUMENT: Partial<Record<McpApproval["tool"], string>> = {
  get_message: "messageId",
  get_thread: "threadId",
  get_draft: "draftId",
};
/** The id a read's approval names, from its own arguments: the only Google value an answered read keeps. */
function readTarget(request: McpApproval): string | null {
  const name = TARGET_ARGUMENT[request.tool];
  const value = name === undefined ? undefined : request.arguments[name];
  return typeof value === "string" && value.length > 0 && value.length <= 2048 ? value : null;
}
const REASON_TOKEN = /^[a-z0-9_]{1,64}$/;

/**
 * The reads an undo answered (#5774), for its owner: each read's tool, the id it named, its answer and the host's
 * reason, in order, at most `GOOGLE_UNDO_READS_KEPT`. Allow once that left is `allowed_once`; one chosen and never
 * sent is `allowed_once` and `withheld`; anything else was declined, and Google ran no read.
 */
export function undoAnsweredReads(reads: GoogleUndoReads): GoogleUndoAnsweredRead[] {
  return reads.answered.map(({ entry, tool, target, chosen }): GoogleUndoAnsweredRead => {
    const reason = entry.reason !== null && REASON_TOKEN.test(entry.reason) ? entry.reason : null;
    if (entry.answeredBy === "undo" && entry.choice === "ALLOW_ONCE" && !entry.withheld)
      return { tool, target, answer: "allowed_once", reason: null };
    // Chosen and never sent: withheld, whether its request recorded why or ended before it could.
    if (chosen || entry.withheld)
      return { tool, target, answer: "allowed_once", reason, withheld: true };
    return { tool, target, answer: "declined", reason };
  });
}

/**
 * One read of an undo, as the host sends it: the approval answer decided for
 * it and not yet sent. The answer is recorded only once it leaves, or as
 * withheld when it never does (`withholdUndoAnswer`).
 */
export interface GoogleUndoRead {
  pending: GoogleReadApprovalAudit | null;
}
export const googleUndoRead = (): GoogleUndoRead => ({ pending: null });

const undoLive = (reads: GoogleUndoReads): GoogleError | null => {
  try {
    return reads.live ? reads.live() : STATE_UNAVAILABLE;
  } catch {
    return STATE_UNAVAILABLE;
  }
};

/** A read's identity as Google's approval names it: its operation, tool and every argument, key order aside. */
const readKey = (operation: string, tool: string, args: Readonly<Record<string, unknown>>) =>
  canonical([operation, tool, args]);
const count = (remaining: Map<string, number>, key: string) => {
  remaining.set(key, (remaining.get(key) ?? 0) + 1);
};

/**
 * Google's approval of one of an undo's reads (#4217): Allow once for a
 * precondition read of the undo's own target that is still approvable, while
 * the live checks pass; null declines, recorded `none` with why. Each request
 * is kept in the undo's audit line; an Allow once decided for `read` is
 * recorded as answered (`answeredBy: "undo"`, the owner by the Undo click)
 * only once it is sent (`admitUndoRead`), and one that never leaves as
 * withheld under the same rule as a turn's (#5576, #5599 item 7). Without the
 * read it belongs to, nothing can send it, so it is declined.
 */
export function answerUndoRead(
  reads: GoogleUndoReads,
  request: McpApproval,
  audit: GoogleReadApprovalAudit[],
  read: GoogleUndoRead | undefined,
): string | null {
  const entry: GoogleReadApprovalAudit = {
    tool: request.tool,
    answeredBy: "none",
    choice: null,
    reason: null,
  };
  if (audit.length < APPROVALS_AUDITED) audit.push(entry);
  const tool = googleUndoReadsSchema.element.shape.tool.safeParse(request.tool);
  if (!tool.success) {
    entry.reason = "not_undo_target";
    return null;
  }
  // Shown to the owner with the id the read named (#5774), whatever the answer.
  const answer: GoogleUndoAnswer = {
    entry,
    tool: tool.data,
    target: readTarget(request),
    chosen: false,
  };
  if (reads.answered.length < GOOGLE_UNDO_READS_KEPT) reads.answered.push(answer);
  const decline = (reason: string) => {
    entry.reason = reason;
    return null;
  };
  const open = reads.open;
  if (!open || !read) return decline("undo_reads_closed");
  const key = readKey(request.operation, request.tool, request.arguments);
  const left = open.remaining.get(key) ?? 0;
  if (left < 1) return decline("not_undo_target");
  if (!request.choices.includes("ALLOW_ONCE")) return decline("allow_once_not_offered");
  const failure = undoLive(reads);
  if (failure) return decline(failure.reason ?? failure.code);
  if (left === 1) open.remaining.delete(key);
  else open.remaining.set(key, left - 1);
  // Decided, not yet sent: its request still waits for its token.
  read.pending = entry;
  answer.chosen = true;
  return "ALLOW_ONCE";
}

/**
 * An approval answer the Undo click chose that never left (#5599 item 7): one
 * rule with a turn's (#5576), so it keeps the `answeredBy` that chose it,
 * `undo`, with `withheld: true`, no choice, and why.
 */
function withholdUndoAnswer(answer: GoogleReadApprovalAudit, failure: GoogleError): void {
  answer.answeredBy = "undo";
  answer.choice = null;
  answer.reason = failure.reason ?? failure.code;
  answer.withheld = true;
}

/**
 * The final admission of each request of an undo's read (#4217): called
 * synchronously immediately before the request leaves, after every wait, the
 * token included, for the read, its retry and its approval answer alike. It
 * passes the undo's live checks; one that fails stops the read, nothing is
 * sent, and the undo ends with it. An approval answer decided for the read is
 * recorded as answered here, as it leaves, or as withheld, with what withheld it.
 */
export function admitUndoRead(reads: GoogleUndoReads, read: GoogleUndoRead): GoogleError | null {
  const answer = read.pending;
  read.pending = null;
  const failure = undoLive(reads);
  if (failure) {
    reads.stopped ??= failure;
    if (answer) withholdUndoAnswer(answer, failure);
    return failure;
  }
  if (answer) {
    answer.answeredBy = "undo";
    answer.choice = "ALLOW_ONCE";
  }
  return null;
}

/** A read that failed with an approval answer decided and never sent (its token failed, or it was cancelled): the answer is withheld, with why. */
export function unsentUndoRead(read: GoogleUndoRead, failure: GoogleError): void {
  const answer = read.pending;
  read.pending = null;
  if (answer) withholdUndoAnswer(answer, failure);
}

/**
 * Opens an undo's reads for its precondition: the reads it makes of its own
 * targets, as `prepareGmailUndo` sends them, each approvable once: each
 * changed message (`MINIMAL`), or the updated draft (`FULL_CONTENT`). A
 * target's thread becomes approvable only once that target's own read names
 * it (`namingTargetThreads`).
 */
export function openUndoReads(reads: GoogleUndoReads, target: GmailUndoTarget): void {
  const remaining = new Map<string, number>();
  if (target.kind !== "gmail.draft.restore") {
    for (const change of target.changes) count(remaining, messageRead(change.message_id));
  } else count(remaining, draftRead(target.draft_id));
  reads.open = { remaining, threads: true };
}

/** A message's read as the undo sends it, for its precondition and a trash's read-back alike. */
const messageRead = (messageId: string) =>
  readKey("gmail.message.get", "get_message", { messageId, messageFormat: "MINIMAL" });

/** A draft's read as the undo sends it, for its precondition and its read-back alike. */
const draftRead = (draftId: string) =>
  readKey("gmail.draft.get", "get_draft", { draftId, messageFormat: "FULL_CONTENT" });

/**
 * Opens an undo's reads while it runs (#5599): a draft update's undo reads its
 * own draft back once its write went, and a trash's undo reads each message
 * back once its untrash went (#6003); each such read is approvable once. A
 * modify's undo reads nothing while it runs, so nothing is approvable. No
 * thread becomes approvable.
 */
export function openUndoReadBack(reads: GoogleUndoReads, target: GmailUndoTarget): void {
  const remaining = new Map<string, number>();
  if (target.kind === "gmail.draft.restore") count(remaining, draftRead(target.draft_id));
  else if (target.kind === "gmail.trash")
    for (const change of target.changes) count(remaining, messageRead(change.message_id));
  reads.open = { remaining, threads: false };
}

/**
 * The undo's client: while labels are hidden, a target's own read during its
 * precondition names the thread the precondition reads next, which becomes
 * approvable once for that read; a read-back names none (#5599). Everything
 * else passes through unchanged.
 */
export function namingTargetThreads(
  client: GoogleMcpClient,
  reads: GoogleUndoReads,
  target: GmailUndoTarget,
  hidden: boolean,
): GoogleMcpClient {
  const isTarget = (operation: McpReadOperation, input: unknown): boolean => {
    const args = input as Record<string, unknown>;
    return target.kind !== "gmail.draft.restore"
      ? operation === "gmail.message.get" &&
          target.changes.some((change) => change.message_id === args.messageId)
      : operation === "gmail.draft.get" && args.draftId === target.draft_id;
  };
  return {
    start: (signal) => client.start(signal),
    write: (tool, input, signal, hooks) => client.write(tool, input, signal, hooks),
    async execute<O extends McpReadOperation>(
      operation: O,
      input: McpInput<O>,
      signal?: AbortSignal,
      hiddenLabels?: readonly string[],
      hooks?: Parameters<GoogleMcpClient["execute"]>[4],
    ) {
      const answer = await client.execute(operation, input, signal, hiddenLabels, hooks);
      const threadId = answer.ok ? (answer.value as { threadId?: unknown }).threadId : undefined;
      if (
        hidden &&
        reads.open?.threads &&
        typeof threadId === "string" &&
        isTarget(operation, input)
      )
        count(
          reads.open.remaining,
          readKey("gmail.thread.get", "get_thread", { threadId, messageFormat: "MINIMAL" }),
        );
      return answer;
    },
  };
}

interface GoogleUndoOptions {
  brainId: string;
  inverses: GoogleInverseReader;
  state: ReturnType<typeof createGoogleStateWrites>;
  /** Whether host start made Google writes ready. */
  ready(): boolean;
  /** The identity Gmail writes run as (`GoogleCredential.resolveAccount`): it refuses a connection without the write scope. */
  resolveAccount(
    alias: string,
  ): Promise<{ ok: true; value: string } | { ok: false; error: GoogleError }>;
  /** The host's current `google` policy block. */
  currentPolicy(): GooglePolicy | null | undefined;
  principal(principalId: string): GooglePrincipalKind;
  /** The account's MCP client, as the host's writes open it (`transportFor`, `./host.ts`). */
  transport(
    alias: string,
  ): Promise<{ ok: true; client: GoogleMcpClient } | { ok: false; error: GoogleError }>;
  /** The write engine's account lock. */
  accountLock(
    account: string,
    opts: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<() => void>;
  report(message: string): void;
  now(): number;
  /**
   * How long an undo waits for the account's lock. Default {@link GOOGLE_UNDO_LOCK_WAIT_MS}, which a write's waits out
   * of holds under that lock stay well below (`GOOGLE_HELD_UNDER_LOCK_MS`, `./write-engine.ts`, #6061).
   */
  lockTimeoutMs?: number;
}

export function createGoogleUndo(options: GoogleUndoOptions) {
  const { state, now } = options;
  const controllers = new Set<AbortController>();
  const retries = new Set<ReturnType<typeof setTimeout>>();
  let closed = false;
  /**
   * A line names a failure by its class only (`googleFailureClass`, #6073), never its text, which can carry an id or
   * an address; the route then writes its one fixed line for the undo's refusal.
   */
  const report = (message: string) => {
    try {
      options.report(message);
    } catch {
      /* A failing log changes nothing. */
    }
  };
  /**
   * Idempotent state cleanup only, never a Google request: retried with capped backoff until it lands or the host
   * closes. A failure that is the stored record itself (`failedOnRecord`: it reads two ways or none) is logged once
   * and never retried, since no retry can read it (#5599 item 52): host start sets the row aside.
   */
  const cleanup = async (
    label: string,
    work: () => Promise<unknown>,
    delay = 1_000,
  ): Promise<void> => {
    try {
      await work();
    } catch (cause) {
      if (failedOnRecord(cause)) {
        report(
          `${label} failed: its record is unreadable, so it is not retried; host start sets it aside.`,
        );
        return;
      }
      report(`${label} failed: ${googleFailureClass(cause)}`);
      if (closed) return;
      const timer = setTimeout(() => {
        retries.delete(timer);
        void cleanup(label, work, Math.min(30_000, delay * 2));
      }, delay);
      timer.unref?.();
      retries.add(timer);
    }
  };

  /**
   * `connected` false, the host's Google being disconnected or that not known (#5974): nothing is offered, and
   * `withheld` says so. An Undo that would be is left out. A Calendar change whose review would be is still listed,
   * without the review: its row is what says the change was confirmed, which this host's own record knows either way.
   * What was used, or may have changed, is listed as ever.
   */
  function list(sessionId: string, connected = true): GoogleUndoListing {
    const at = now();
    const { recent, unknown } = options.inverses.rows(sessionId, options.brainId, 1000);
    let withheld = false;
    const inverses = recent
      .slice(0, 1000)
      .reverse()
      .flatMap((row): GoogleUndoEntry[] => {
        const verdict = availability(row, at);
        const review = "reason" in verdict && verdict.reason === "separate_approval";
        if (!connected && (review || !("reason" in verdict))) {
          withheld = true;
          if (!review) return [];
        }
        const entry: GoogleUndoEntry = {
          inverseId: row.inverse_id,
          callId: row.call_id,
          turnId: row.turn_id,
          operation: row.operation,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
          ...(row.operation.startsWith("calendar.") ? { compensation: review && connected } : {}),
          undo:
            "reason" in verdict
              ? { available: false, reason: verdict.reason }
              : { available: true, reason: null },
          ...readsOf(row),
        };
        return [entry];
      });
    const changes = unknown.map((row) => unknownChange(row, at));
    return {
      inverses,
      truncated: recent.length > 1000,
      unknown: { count: changes.reduce((sum, change) => sum + change.count, 0), changes },
      ...(withheld ? { withheld: true as const } : {}),
    };
  }

  /**
   * Runs one inverse for its owner. `audit` collects the audit line's
   * fields; the host records it whatever the answer. `reads` is this undo's
   * own (`googleUndoReads`): the host answers Google's read approvals within
   * the undo with it (`answerUndoRead`), and admits each request of each of
   * its reads with it (`admitUndoRead`); the undo opens it for approvals only
   * while it reads its precondition. `signal`: the host's disconnect fence
   * (#5756), which ends every read, write and wait of the undo; one it stops
   * before its write can have left refuses `disconnected`. `purged`: whether
   * the disconnect's purge began after the fence that took this undo (#5604
   * item 20); from then on the undo writes nothing more to its claim.
   */
  async function undo(
    principalId: string,
    sessionId: string,
    inverseId: string,
    audit: Partial<GoogleCallAudit>,
    reads: GoogleUndoReads = googleUndoReads(),
    signal?: AbortSignal,
    purged?: () => boolean,
  ): Promise<GoogleUndoResult> {
    const callId = randomUUID();
    Object.assign(audit, { callId, effect: "reversible", target: null });
    let dispatching = false;
    /** The reads Google asked this undo to approve so far, and its answers (#5774): none when it asked none. */
    const answeredReads = (): { reads?: GoogleUndoAnsweredRead[] } => {
      const answered = undoAnsweredReads(reads);
      return answered.length ? { reads: answered } : {};
    };
    // Each refusal is its own copy: the shared constants above never reach a caller that could change them.
    /**
     * The undo's refusal: `error`, made from `from` (#6112), the failure it answers for, so the route's line names what
     * the HTTP answer of the undo's own request showed (`googleRefusalFrom`, `./call-log.ts`).
     */
    const refuse = (
      error: GoogleError,
      extra: Pick<Extract<GoogleUndoResult, { ok: false }>, "partial" | "mayHaveChanged"> = {},
      from: GoogleError = error,
    ): GoogleUndoResult => ({
      ok: false,
      inverseId,
      error:
        signal?.aborted && !dispatching
          ? { ...UNDO_DISCONNECTED }
          : googleRefusalFrom({ ...error }, from),
      ...extra,
      ...answeredReads(),
    });
    let principal: GooglePrincipalKind = "none";
    try {
      principal = options.principal(principalId);
    } catch {
      /* Unknown is nobody. */
    }
    // 1. Owner authority, before anything is read.
    if (principal !== "owner") return refuse(NOT_OWNER);
    if (!options.ready()) return refuse(STATE_UNAVAILABLE);
    let row: InverseRow | null;
    try {
      row = options.inverses.row(sessionId, options.brainId, inverseId);
    } catch {
      return refuse(STATE_UNAVAILABLE);
    }
    if (!row) return refuse(NO_SUCH_UNDO);
    Object.assign(audit, { operation: row.operation, target: row.call_id });
    // 2. Only a confirmed, live, unused inverse runs.
    const verdict = availability(row, now());
    if (row.operation.startsWith("calendar.")) {
      audit.effect = "irreversible";
      const reason = "reason" in verdict ? verdict.reason : "record_unreadable";
      if (row.state === "unknown")
        return refuse(
          refusal(
            reason,
            "This Calendar change may have happened. Check Calendar before requesting another change. Direct undo is unavailable.",
          ),
          { mayHaveChanged: unknownChange(row, now()) },
        );
      return refuse(
        reason === "separate_approval"
          ? REASON_ERRORS.separate_approval
          : refusal(reason, "Calendar changes have no direct undo. No change was made."),
      );
    }
    if ("reason" in verdict)
      return refuse(
        REASON_ERRORS[verdict.reason],
        row.state === "unknown" ? { mayHaveChanged: unknownChange(row, now()) } : {},
      );
    const target = verdict.target,
      expiresAt = row.expires_at,
      inverseAccount = row.account_identity;
    let claimed: boolean;
    try {
      claimed = await state.claimInverseUndo(sessionId, inverseId, callId);
    } catch (cause) {
      report(`Google undo claim failed: ${googleFailureClass(cause)}`);
      return refuse(STATE_UNAVAILABLE);
    }
    if (!claimed) {
      // Another undo claimed it, or it changed since it was read: say what it is now.
      let current: InverseRow | null = null;
      try {
        current = options.inverses.row(sessionId, options.brainId, inverseId);
      } catch {
        /* Unreadable: running is the safe answer. */
      }
      const again = current ? availability(current, now()) : null;
      return refuse(
        again && "reason" in again ? REASON_ERRORS[again.reason] : REASON_ERRORS.undo_running,
      );
    }
    const controller = new AbortController();
    controllers.add(controller);
    // The host's fence ends the undo's own signal, and with it every read, write and wait (#5756).
    const stop = () => controller.abort();
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) controller.abort();
    let release: (() => void) | undefined,
      settled = false,
      // Whether this undo asked for its draft's reservation (#5604 item 72): its `finally` ends it once.
      reserved = false;
    // The disconnect waits for an undo its fence took, so its release or settlement lands before the purge. Once the
    // purge began after that fence (#5604 item 20: past the drain bound, or on a later retry), the claim is the purge's
    // to remove, and none is written: it would land after the purge. Were the purge to fail, host start settles the
    // claim by itself (`settleInterruptedInversesAtHostStart`): offered again if it never reached its request,
    // unknown if it may have.
    const gone = () => purged?.() === true;
    const free = () =>
      cleanup("Google undo release", async () => {
        if (!gone()) await state.releaseInverseUndo(sessionId, inverseId, callId);
      });
    // The used inverse keeps the reads its undo answered with its outcome (#5774), so a journal opened later shows them.
    const settle = async (outcome: GoogleUndoSettlement) => {
      if (!gone())
        await state.settleInverseUndo(sessionId, inverseId, callId, {
          ...outcome,
          ...answeredReads(),
        });
    };
    const unknownAfter = (restored: string[], unchanged: string[], unknown: string[]) =>
      cleanup("Google undo unknown marking", () =>
        settle({ outcome: "unknown", restored, unchanged, unknown, partial: false }),
      );
    /** What an unknown undo may have changed, read back once it is recorded. */
    const mayHaveChanged = (): GoogleUnknownChange | undefined => {
      try {
        const stored = options.inverses.row(sessionId, options.brainId, inverseId);
        return stored ? unknownChange(stored, now()) : undefined;
      } catch {
        return undefined;
      }
    };
    try {
      const policy = options.currentPolicy();
      const alias = policy?.account ?? "";
      const facts: GoogleDecisionFacts = {
        principal,
        posture: "interactive",
        tainted: false,
        card_available: true,
        routing: "allowed",
        turn_reversible_items: 0,
        remembered_approvals: [],
        session_allowances: [],
      };
      const call = gmailUndoCall(target);
      // A policy that names no account, or no Google at all, cannot name the credential either: its own refusal says why.
      const unnamed = !alias ? decideGoogleCallBeforePreReads(policy, call, facts) : null;
      if (unnamed) {
        await free();
        return refuse(unnamed.error);
      }
      // 3. Google admitted through the credential the writes use, with its write scope.
      const identity = await options.resolveAccount(alias);
      if (!identity.ok) {
        await free();
        return refuse(identity.error);
      }
      // 4. The account the inverse was recorded in.
      if (identity.value !== inverseAccount) {
        await free();
        return refuse(ACCOUNT_CHANGED);
      }
      // 5. The policy's write scope, with every fact but what the reads give.
      const early = decideGoogleCallBeforePreReads(policy, call, facts);
      if (early) {
        await free();
        return refuse(early.error);
      }
      const policyHash = hash(policy);
      /** The live checks every request passes, synchronously, immediately before it leaves. */
      const live = (): GoogleError | null => {
        if (controller.signal.aborted) return STATE_UNAVAILABLE;
        try {
          if (options.principal(principalId) !== "owner") return NOT_OWNER;
        } catch {
          return NOT_OWNER;
        }
        if (!options.ready()) return STATE_UNAVAILABLE;
        if (now() >= expiresAt) return REASON_ERRORS.expired;
        try {
          if (hash(options.currentPolicy()) !== policyHash) return POLICY_CHANGED;
        } catch {
          return POLICY_CHANGED;
        }
        return null;
      };
      // Every read of this undo, and every answer to Google's approval of one, passes them as it leaves (`admitUndoRead`).
      reads.live = live;
      /**
       * A draft's undo also needs no send card holding its draft (#5604 item 63), as a draft save does: read
       * synchronously as its request leaves and as it answers Google, so a lock any host's card takes before then
       * refuses it, and a lock store that cannot be read refuses it too. Nothing is sent, and the undo is offered again.
       */
      const lockedDraft = "draft_id" in target ? target.draft_id : null;
      const admitted = (): GoogleError | null => {
        const failure = live();
        if (failure || !lockedDraft) return failure;
        try {
          return state.draftSendLocked(options.brainId, identity.value, lockedDraft, now())
            ? UNDO_DRAFT_LOCKED
            : null;
        } catch {
          return STATE_UNAVAILABLE;
        }
      };
      try {
        release = await options.accountLock(identity.value, {
          signal: controller.signal,
          timeoutMs: options.lockTimeoutMs ?? GOOGLE_UNDO_LOCK_WAIT_MS,
        });
      } catch {
        await free();
        return refuse(ACCOUNT_BUSY);
      }
      let failure = live();
      if (failure) {
        await free();
        return refuse(failure);
      }
      const opened = await options.transport(alias);
      if (!opened.ok) {
        await free();
        return refuse(opened.error);
      }
      const hiddenLabels = gmailHiddenLabels(policy!);
      let prepared: GmailPreparedUndo;
      // The owner's Undo click approves its own targets' precondition reads, once each, only while they are read.
      openUndoReads(reads, target);
      try {
        prepared = await prepareGmailUndo(
          {
            client: namingTargetThreads(opened.client, reads, target, hiddenLabels.length > 0),
            account: identity.value,
            hiddenLabels,
            signal: controller.signal,
          },
          target,
        );
      } catch (cause) {
        if (!(cause instanceof GooglePreparationError)) throw cause;
        await free();
        // A read its live checks stopped ends the undo as they would have before its write, whatever the reader made of the stop.
        return refuse(reads.stopped ?? cause.error);
      } finally {
        reads.open = null;
      }
      // The final decision, with the labels the reads found.
      const decision = decideGoogleCall(
        policy,
        { operation: call.operation, input: call.input, facts: prepared.classificationFacts },
        {
          ...facts,
          items: prepared.facts.items,
          target_label_ids: prepared.facts.target_label_ids,
        },
      );
      if (decision.outcome === "refused") {
        await free();
        return refuse(decision.error);
      }
      failure = live();
      if (failure) {
        await free();
        return refuse(failure);
      }
      // A draft's undo takes the draft's reservation with its last send-lock check, in one transaction (#5604 item 72):
      // until the undo settles, no host's send card takes the draft, so none opens between that check and its request.
      // A reservation that cannot be written refuses the undo, which stays offered; nothing was sent.
      if (lockedDraft) {
        reserved = true;
        let reservation: "reserved" | "draft_locked";
        try {
          reservation = await state.reserveDraftMutation(
            callId,
            options.brainId,
            identity.value,
            lockedDraft,
          );
        } catch (cause) {
          report(`Google undo draft reservation failed: ${googleFailureClass(cause)}`);
          await free();
          return refuse(STATE_UNAVAILABLE);
        }
        if (reservation !== "reserved") {
          await free();
          return refuse(UNDO_DRAFT_LOCKED);
        }
      }
      // Durable before the first request: from here a process that stops leaves this undo unknown, never done.
      try {
        await state.markUndoDispatching(sessionId, inverseId, callId);
      } catch (cause) {
        report(`Google undo dispatch marking failed: ${googleFailureClass(cause)}`);
        await free();
        return refuse(STATE_UNAVAILABLE);
      }
      dispatching = true;
      let dispatches = 0;
      const confirmations: ConfirmationAudit[] = [];
      const hooks: McpWriteHooks = {
        admit: () => {
          if (settled) return ADMISSION_CLOSED;
          if (dispatches >= prepared.dispatches) return ALREADY_DISPATCHED;
          const refused = admitted();
          if (refused) return refused;
          dispatches++;
          return null;
        },
        // The owner's Undo click confirms exactly the request in flight, once: the one this dispatch sent.
        ...googleUndoConfirmations({
          live: admitted,
          audit: confirmations,
          current: () => {
            const request =
              settled || dispatches < 1 ? undefined : prepared.requests[dispatches - 1];
            return request ? { index: dispatches - 1, request } : null;
          },
        }),
      };
      let outcome: Awaited<ReturnType<GmailPreparedUndo["execute"]>>;
      // The owner's Undo click approves the undo's read-backs of its own targets, once each, only while the undo runs.
      openUndoReadBack(reads, target);
      try {
        outcome = await prepared.execute(hooks);
      } finally {
        reads.open = null;
        settled = true;
        if (confirmations.length) audit.confirmations = confirmations;
      }
      if (!outcome.ok && outcome.state === "unchanged") {
        // Nothing that can have run: the inverse is offered again exactly as it was.
        dispatching = false;
        await free();
        return refuse(outcome.error);
      }
      if (!outcome.ok && outcome.state === "unknown") {
        await unknownAfter(outcome.restored, outcome.unchanged, outcome.unknown);
        return refuse(UNDO_UNKNOWN, { mayHaveChanged: mayHaveChanged() }, outcome.error);
      }
      const partial = !outcome.ok;
      try {
        await settle({
          outcome: "done",
          restored: outcome.restored,
          unchanged: outcome.ok ? [] : outcome.unchanged,
          unknown: [],
          partial,
        });
      } catch (cause) {
        // Gmail confirmed it; only its record failed. It is kept unknown, never executable, never done.
        report(`Google undo not recorded: ${googleFailureClass(cause)}`);
        await unknownAfter(outcome.restored, outcome.ok ? [] : outcome.unchanged, []);
        return refuse(UNDO_UNRECORDED);
      }
      if (!outcome.ok)
        return refuse(outcome.error, {
          partial: { restored: outcome.restored, unchanged: outcome.unchanged },
        });
      return {
        ok: true,
        inverseId,
        operation: row.operation,
        restored: outcome.restored,
        ...answeredReads(),
      };
    } catch (cause) {
      report(`Google undo failed: ${googleFailureClass(cause)}`);
      if (dispatching) {
        await unknownAfter([], [], []);
        return refuse(UNDO_UNKNOWN, { mayHaveChanged: mayHaveChanged() });
      }
      await free();
      return refuse(STATE_UNAVAILABLE);
    } finally {
      settled = true;
      // The draft's reservation goes once the undo's request settled, or it was refused, retried until it lands. It
      // only deletes this undo's own row, so it runs whether or not a disconnect's purge began.
      if (reserved) {
        reserved = false;
        await cleanup("Google undo draft reservation release", () =>
          state.releaseDraftMutation(callId),
        );
      }
      release?.();
      signal?.removeEventListener("abort", stop);
      controllers.delete(controller);
    }
  }

  return {
    list,
    undo,
    cleanup,
    close: () => {
      closed = true;
      for (const controller of controllers) controller.abort();
      for (const timer of retries) clearTimeout(timer);
      retries.clear();
    },
  };
}
