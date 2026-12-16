import { Button, GoogleCalendarApprovalCard } from "@schlessera/brain-ui-kit";
import type { JournalOutwardAction } from "@schlessera/brain-ui-sdk/protocol";
import { useEffect, useRef, useState } from "react";
import {
  previewCalendarChange,
  confirmCalendarChange,
  type CalendarPreview,
  type GoogleUndoView,
} from "../../lib/google-undo.js";
import { useBrainUiRoot } from "../../root-context.js";
import { googleCalendarApprovalProps } from "./google-calendar-approval.js";

export function calendarOperation(operation: string) {
  switch (operation) {
    case "calendar.event.create":
      return "Calendar event creation";
    case "calendar.event.update":
      return "Calendar event edit";
    case "calendar.event.delete":
      return "Calendar event deletion";
    case "calendar.event.respond":
      return "Calendar RSVP";
    default:
      return "Calendar change";
  }
}

/** The outward receipt records permission only. The matching host record,
 * including its outcome, determines whether a separate review is possible. */
export function CalendarReceipt({
  view,
  sessionId,
  turnId,
  receipt,
  target,
  decision,
  approved,
}: {
  view: GoogleUndoView;
  sessionId: string;
  turnId: string;
  receipt: NonNullable<JournalOutwardAction["google"]>;
  target: string | null;
  decision: string;
  approved: boolean;
}) {
  const { callId, operation } = receipt;
  // The host targets a compensating approval at the original call. Only
  // that original row owns an outcome, even after several refused attempts.
  if (
    target &&
    target !== operation &&
    (operation === "calendar.event.update" || operation === "calendar.event.delete")
  )
    return (
      <p data-calendar-receipt="">
        {calendarOperation(operation)} · Irreversible · Separate approval · {decision}
      </p>
    );
  const entries = view.listing?.inverses.filter((row) => row.callId === callId) ?? [];
  const row =
    entries.length === 1 &&
    entries[0]!.turnId === turnId &&
    entries[0]!.operation === operation &&
    view.listing?.inverses.filter((entry) => entry.inverseId === entries[0]!.inverseId).length === 1
      ? entries[0]
      : undefined;
  const uncertain = view.listing?.unknown.changes.find(
    (change) => change.callId === callId || (row && change.inverseId === row.inverseId),
  );
  const reason = row?.undo.reason;
  const cached = view.calendarAnswers.get(callId);
  const answer =
    cached?.turnId === turnId && cached.operation === operation ? cached.status : undefined;
  let outcome = approved ? "Outcome unverified." : "";
  let review = false;
  if (uncertain || reason === "outcome_unknown" || reason === "undo_outcome_unknown") {
    outcome =
      (uncertain?.cause === "undo" || reason === "undo_outcome_unknown"
        ? "Separate change uncertain."
        : "Outcome unknown.") + " Check Calendar.";
  } else if (row && view.running.includes(row.inverseId)) outcome = "Separate change in progress.";
  else if (answer === "uncertain" || answer === "pending")
    outcome = "Separate change uncertain. Check Calendar.";
  else if (answer === "confirmed") outcome = "Separate change confirmed.";
  else if (view.unverified) outcome = "Could not verify this Calendar change.";
  else if (approved && row && !row.undo.available) {
    switch (reason) {
      case "undone":
        outcome = "Separate change confirmed.";
        break;
      case "write_in_progress":
        outcome = "Awaiting confirmation.";
        break;
      case "undo_running":
        outcome = "Separate change in progress.";
        break;
      case "expired":
      case "snapshot_not_restorable":
        outcome = "Confirmed.";
        break;
      case "separate_approval":
        if (
          target === operation &&
          row.compensation === true &&
          (operation === "calendar.event.create" || operation === "calendar.event.update") &&
          row.expiresAt !== undefined
        ) {
          outcome = "Confirmed.";
          review = true;
        }
        break;
      default:
        outcome = "Could not verify this Calendar change.";
    }
  }
  return (
    <div data-calendar-receipt="">
      <p>
        {calendarOperation(operation)} · Irreversible · {decision}
        {outcome && " · " + outcome}
      </p>
      {row &&
        reason === "separate_approval" &&
        !view.running.includes(row.inverseId) &&
        view.refusals[row.inverseId] && <p role="status">{view.refusals[row.inverseId]}</p>}
      {review && row && (
        <SeparateChange
          key={JSON.stringify([sessionId, turnId, callId, operation, row.inverseId, row.expiresAt])}
          turnId={turnId}
          sessionId={sessionId}
          inverseId={row.inverseId}
          callId={callId}
          operation={operation}
          expiresAt={row.expiresAt!}
        />
      )}
    </div>
  );
}

function SeparateChange({
  turnId,
  sessionId,
  inverseId,
  callId,
  operation,
  expiresAt,
}: {
  sessionId: string;
  turnId: string;
  inverseId: string;
  callId: string;
  operation: string;
  expiresAt: number;
}) {
  const root = useBrainUiRoot();
  const [preview, setPreview] = useState<CalendarPreview>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [closed, setClosed] = useState(() => Date.now() >= expiresAt);
  useEffect(() => {
    const timer = setTimeout(() => setClosed(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  const expired = "This review expired. Request a fresh review.";
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(
      () => {
        setPreview(undefined);
        setMessage(expired);
      },
      Math.max(0, preview.validUntil - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [preview]);

  if (closed) return null;

  async function review() {
    if (pending.current || Date.now() >= expiresAt) return;
    pending.current = true;
    setBusy(true);
    setMessage("");
    try {
      const result = await previewCalendarChange(root, sessionId, inverseId, operation);
      if (result) setPreview(result);
      else setMessage("Could not verify the proposed Calendar change. Nothing was sent to Google.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function approve(answer: CalendarPreview) {
    setPreview(undefined);
    if (Date.now() >= Math.min(expiresAt, answer.validUntil)) {
      setMessage(expired);
      return;
    }
    void confirmCalendarChange(root, sessionId, { inverseId, callId, turnId, operation }, answer);
  }
  return (
    <div className="mt-2 grid gap-2 min-w-0">
      {message && <p role="status">{message}</p>}
      {preview ? (
        <GoogleCalendarApprovalCard
          key={preview.approvalId}
          {...googleCalendarApprovalProps(preview.card)}
          onDeny={() => setPreview(undefined)}
          onAllow={() => approve(preview)}
        />
      ) : (
        <Button
          label={busy ? "Checking Calendar…" : "Review separate change"}
          reach
          onClick={busy ? undefined : () => void review()}
        />
      )}
    </div>
  );
}
