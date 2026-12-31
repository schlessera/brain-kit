import { CalendarReceipt } from "./calendar-receipt.js";
import {
  GOOGLE_OUTWARD_UNDO_NOTE,
  GOOGLE_UNDO_WORDS,
  GoogleJournalCalls,
  GoogleOutwardReceipt,
  GoogleUndoScope,
  type GoogleCallUndo,
  type GoogleJournalCall,
  type GoogleUndoReason,
} from "@schlessera/brain-ui-kit";
import type { JournalOutwardAction, TurnJournalDetails } from "@schlessera/brain-ui-sdk/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import { useBrainUiRoot } from "../../root-context.js";
import { undoGoogleInverse, unlistedUndo, useGoogleUndo } from "../../lib/google-undo.js";

/*
 * The turn journal's Google block (#4216, #4217): the reversible calls and the
 * outward receipts, the Google ones drawn by the kit. For a journal with
 * Google rows it reads the chat's recorded inverses
 * (`GET /api/sessions/:id/google/inverses`), through the chat's one record of
 * them (`useGoogleUndo`, shared with the chat's other journals and kept across
 * remounts, #5599), and joins each to its row by `callId`: a reversible call's
 * `callId`, or a Google receipt's `google.callId` (an update of a draft Brain
 * did not create is irreversible on its card, yet keeps the draft's earlier
 * text). Availability is the listing's word only;
 * `JournalGoogleAction.undoAvailable` stays false. Every Undo in the block
 * shares one hold (`GoogleUndoScope`), so one undo runs at a time across both
 * lists. The Gmail changes that may have happened are the chat's, drawn once
 * beside its read grants (`GoogleUnknownChangesPanel`), not in each journal.
 * The Google read requests an undo answered (#5774) are drawn under its row:
 * the listing's alone for a used inverse (#5968), or, for one its refusal gave
 * back, what this screen's last answer named.
 * A change the listing leaves out draws no undo, unless Undo was pressed for
 * it on this screen (#5974): its row then keeps that answer, and offers none.
 */

const KNOWN_REASONS = new Set<string>(Object.keys(GOOGLE_UNDO_WORDS));
/** A reason this kit has no words for (a newer host's) reads as a plain "No undo.". */
const reasonOf = (reason: string | null): GoogleUndoReason | null =>
  reason !== null && KNOWN_REASONS.has(reason) ? (reason as GoogleUndoReason) : null;

/** The reasons of an inverse an undo used, or is using: its reads are the listing's alone (#5968). */
const USED = new Set<string>(["undo_running", "undone", "undone_partly", "undo_outcome_unknown"]);

/** Shown once a read failed: every row keeps what it last said, and nothing offers Undo until a read succeeds. */
const UNDO_LIST_UNVERIFIED =
  "Brain couldn't check which Gmail changes can be undone, so none offers Undo. Close and reopen the journal to try again.";

/**
 * The undo for one journal, over the chat's shared record. A row's undo is
 * the listing's entry, with its last refusal on this screen. While the listing
 * cannot be read again, each row keeps what it last said and only Undo is
 * withheld (#5599). An undo running from this screen that this journal did
 * not start shows running here; the one it started keeps its own Undo, which
 * reads Undoing… until it settles. Undo is not offered at all (`onUndo` is
 * absent) only where the host does not offer it: not the owner, not this
 * chat's, or a host without the routes.
 */
function useJournalUndo(sessionId: string, wanted: boolean) {
  const root = useBrainUiRoot();
  const view = useGoogleUndo(sessionId, wanted);
  const [mine, setMine] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const undo = useCallback(
    async (inverseId: string) => {
      setMine(inverseId);
      try {
        await undoGoogleInverse(root, sessionId, inverseId);
      } finally {
        if (alive.current) setMine((current) => (current === inverseId ? null : current));
      }
    },
    [root, sessionId],
  );

  const byCall = new Map(view.listing?.inverses.map((entry) => [entry.callId, entry]) ?? []);
  // Undo was pressed for it here, and the listing since leaves it out (#5974). Undo is held while the host holds the
  // change back, and there is none once its record is gone; either way the row says how the press was answered.
  const unlistedFor = (callId: string): GoogleCallUndo | undefined => {
    const undo = unlistedUndo(root, view, callId);
    if (!undo) return undefined;
    const { inverseId, running, gone } = undo;
    if (running)
      return inverseId === mine
        ? { inverseId, available: true, reason: null }
        : { inverseId, available: false, reason: "undo_running" };
    const refusal = view.refusals[inverseId];
    const reads = view.reads[inverseId];
    return {
      inverseId,
      ...(gone
        ? { available: false, reason: null }
        : { available: true, reason: null, unverified: true }),
      ...(refusal ? { refusal } : {}),
      ...(reads?.length ? { reads } : {}),
    };
  };
  const undoFor = (callId: string, operation: string): GoogleCallUndo | undefined => {
    if (typeof operation !== "string" || !operation.startsWith("gmail.")) return undefined;
    const entry = byCall.get(callId);
    if (!entry) return unlistedFor(callId);
    if (
      (entry.operation !== undefined && !entry.operation.startsWith("gmail.")) ||
      entry.compensation !== undefined
    )
      return undefined;
    // A finished undo was not refused: what this screen kept is an earlier attempt's (#6840).
    const refusal = entry.undo.reason === "undone" ? undefined : view.refusals[entry.inverseId];
    // The reads its undo answered (#5774): the listing's for a used inverse, even when it names none (#5968), else what
    // this screen's last answer named.
    const reads = USED.has(entry.undo.reason ?? "")
      ? entry.reads
      : (entry.reads ?? view.reads[entry.inverseId]);
    const elsewhere = entry.inverseId !== mine && view.running.includes(entry.inverseId);
    return {
      inverseId: entry.inverseId,
      ...(elsewhere
        ? { available: false, reason: "undo_running" as const }
        : { available: entry.undo.available, reason: reasonOf(entry.undo.reason) }),
      ...(refusal ? { refusal } : {}),
      ...(view.unverified ? { unverified: true } : {}),
      ...(reads?.length ? { reads } : {}),
    };
  };
  return {
    view,
    undoFor,
    onUndo: view.offered === false ? undefined : undo,
    unverified: view.unverified,
  };
}

const OUTWARD_WORDS: Record<JournalOutwardAction["action"], string> = {
  git_push: "Git push",
  gh_write: "GitHub write",
  mcp_tool: "Outward tool",
  http_write: "HTTP write",
  outward_host_connect: "Outward connection",
  compute_run: "External compute job",
  google_write: "Google write",
};
const DECISION_WORDS: Record<JournalOutwardAction["decision"], string> = {
  policy_allowed: "Allowed by policy",
  approved: "Approved",
  declined: "Declined",
  refused: "Refused",
};

/** Whether a journal's details carry a Google row the listing can join. */
const hasGoogleRows = (details: TurnJournalDetails) =>
  !!details.googleActions?.length || !!details.outwardActions?.some((action) => action.google);

/** The journal's Google block and outward receipts; the journal's grid gap is 12px. */
export function JournalGoogle({ details }: { details: TurnJournalDetails }) {
  const google = hasGoogleRows(details);
  const { view, undoFor, onUndo, unverified } = useJournalUndo(details.sessionId, google);
  const calls: GoogleJournalCall[] = (details.googleActions ?? []).map((action) => {
    const undo = undoFor(action.callId, action.operation);
    return {
      id: action.id,
      operation: action.operation,
      target: action.target,
      tainted: action.tainted,
      decision: action.decision,
      admission: action.admission,
      ...(undo ? { undo } : {}),
    };
  });
  // Retained receipts can predate today's shape. Keep the decision visible
  // without offering any action based on unreadable Google fields.
  const outward = (details.outwardActions ?? []).map((action) => {
    const { google } = action;
    if (
      google != null &&
      (typeof google.operation !== "string" ||
        !google.operation ||
        typeof google.callId !== "string" ||
        !google.callId ||
        google.effect !== "irreversible")
    )
      return { ...action, google: undefined, target: "Details unavailable" };
    return action;
  });
  const receiptUndo = (action: JournalOutwardAction) =>
    action.google ? undoFor(action.google.callId, action.google.operation) : undefined;
  const outwardSection = outward.length > 0 && (
    <section className="min-w-0">
      <h3 className="font-medium">Outward actions</h3>
      <p className="mt-2">
        These receipts record approval, not external completion. External actions are irreversible
        here; restoring local files cannot undo them.
        {onUndo && outward.some(receiptUndo) ? ` ${GOOGLE_OUTWARD_UNDO_NOTE}` : ""}
      </p>
      <ul className="grid gap-2 mt-2">
        {outward.map((action) => (
          <li key={action.id} className="break-all min-w-0">
            {action.google?.operation.startsWith("calendar.") ? (
              <CalendarReceipt
                key={JSON.stringify([
                  details.sessionId,
                  details.turnId,
                  action.google.callId,
                  action.google.operation,
                ])}
                view={view}
                sessionId={details.sessionId}
                turnId={details.turnId}
                receipt={action.google}
                target={action.target}
                decision={DECISION_WORDS[action.decision]}
                approved={action.decision === "approved"}
              />
            ) : action.google ? (
              <GoogleOutwardReceipt
                operation={action.google.operation}
                target={action.target}
                decision={action.decision}
                undo={receiptUndo(action)}
                onUndo={onUndo}
              />
            ) : (
              <>
                {OUTWARD_WORDS[action.action]} · {DECISION_WORDS[action.decision]}
                {` · ${action.target ?? "Destination unresolved"}`}
                {action.historyRewrite ? " · Remote history rewrite" : ""}
              </>
            )}
          </li>
        ))}
      </ul>
      {details.outwardActionsTruncated && (
        <p className="mt-2">
          Showing the first 1,000 outward receipts. More remain in the retained governance records.
        </p>
      )}
    </section>
  );
  if (!google) return outwardSection || null;
  return (
    <GoogleUndoScope gap={12}>
      {unverified &&
        (calls.length > 0 || outward.some((a) => a.google?.operation.startsWith("gmail."))) && (
          <p data-journal-google-unverified="">{UNDO_LIST_UNVERIFIED}</p>
        )}
      <GoogleJournalCalls
        calls={calls}
        truncated={details.googleActionsTruncated}
        onUndo={onUndo}
      />
      {outwardSection}
    </GoogleUndoScope>
  );
}
