import {
  BackendBusyError,
  BackendRequestError,
  FastOutputUnavailableError,
} from "@schlessera/brain-ui-sdk/server";
import { CapabilityUnavailableError } from "../../capabilities/resolver.js";
import { privateStateRefusalOf, WorkerHostError } from "@schlessera/brain-host-runtime/internal";
import { BudgetExceeded, BudgetUnavailable } from "../../brain/turn-budgets.js";
import { JournalCapacityError } from "../../brain/journal-objects.js";
import { JournalStorageUnavailable } from "../../brain/journal-accounting.js";
import { SafetyRecordingUnavailable } from "../../governance/safety-store.js";
import { googleChatMarked } from "../../google/authority.js";
import { PhotoSetChanged } from "../drafts.js";
import { withTurnScope } from "../frames.js";
import { handoffInherits } from "../handoff-links.js";
import { failureClass } from "../session-run/outcome.js";
import type { RunningTurn } from "../turns.js";
import type { WsHost } from "../host.js";

/**
 * Whether a host log record about `sessionId` keeps no failure text, outside a running turn's recorder (#5612 item
 * 28, review F4): its chat holds Google data, read from what a turn's recorder reads (`holdsGoogleData`,
 * `packages/ui-server/src/activity/recorder.ts`): its mark, and what a handoff destination inherited while no write
 * recorded its link. A mark that cannot be read counts as one; the read's class is logged at WARN, its text never,
 * and its cause is kept where the owner reads it (#5612 item 52): the `google_mark_unreadable` governance event, `read`
 * `host_log`, through the host's Google history check (`unreadable`, `packages/ui-server/src/google/training.ts`), once
 * per chat and read while that pair is among the most recent, attributed to `attribution`'s turn and actor (none and
 * `interactive` by default). A host without that check logs the WARN alone.
 */
export function chatHoldsGoogleData(
  host: Pick<WsHost, "activity" | "catalog" | "coordinator" | "googleHistory" | "log">,
  sessionId: string | undefined,
  attribution: { turnId: string | null; actor: "interactive" | "voice" } = {
    turnId: null,
    actor: "interactive",
  },
): boolean {
  if (!sessionId) return false;
  const db = host.activity?.governanceDb;
  try {
    return (
      (db !== undefined && googleChatMarked(db, sessionId)) ||
      handoffInherits(host, sessionId).length > 0
    );
  } catch (error) {
    host.log.emit({
      severityText: "WARN",
      body: "Google chat mark unreadable; the host log keeps no failure text for this chat",
      attributes: { "session.id": sessionId, "error.class": failureClass(error) ?? "unknown" },
    });
    try {
      host.googleHistory?.unreadable("host_log", sessionId, error, attribution);
    } catch {
      /* The record never throws; the chat counts as holding Google data either way. */
    }
    return true;
  }
}

/**
 * Reports a turn's failure to its clients and the host log. With `withholdText` (a chat that holds Google data,
 * #5612 item 28), the log's "turn failed" record keeps the code and no message, whatever failed: #5537's rule applied
 * to the host log. The client is still told.
 */
export function emitTurnError(
  host: WsHost,
  turn: RunningTurn,
  err: unknown,
  withholdText = false,
): void {
  const correlation = turn.requestId ? { requestId: turn.requestId } : {};
  const report = (code: string, message?: string) =>
    host.reportTurnFailed(code, turn, withholdText ? undefined : message);
  // startTurn resolves for runtime failures (it emits its own error frame); it
  // only rejects for caller errors. Each rejection is reported server-side
  // too — the frame alone leaves no trace once the browser tab is gone.
  const exposure = privateStateRefusalOf(err);
  if (
    exposure?.reason === "private_state_exposed" ||
    (err instanceof Error && "reason" in err && err.reason === "private_state_exposed")
  ) {
    // A launch, or the admission probe, refused before its payload started (#4301): never a backend error.
    const message = exposure?.message ?? (err as Error).message;
    report("PRIVATE_STATE_EXPOSED", message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: "PRIVATE_STATE_EXPOSED",
          message,
          failure: { errorClass: "private_state_exposed", message },
          ...correlation,
        },
        turn,
      ),
    );
  } else if (
    (err instanceof Error && "reason" in err && err.reason === "private_state_unverified") ||
    exposure?.reason === "private_state_unverified"
  ) {
    const message = exposure?.message ?? (err as Error).message;
    report("PRIVATE_STATE_UNVERIFIED", message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: "PRIVATE_STATE_UNVERIFIED",
          message,
          failure: { errorClass: "private_state_unverified", message },
          ...correlation,
        },
        turn,
      ),
    );
  } else if (err instanceof BudgetExceeded) {
    const budget = host.budgets?.saved(turn.turnId);
    if (budget && turn.sessionId && host.journal)
      host.sendToTurnAudience(
        turn.principalId,
        withTurnScope(
          {
            type: "turn_journal",
            sessionId: turn.sessionId,
            turnId: turn.turnId,
            journal: { ...host.journal.summary(turn.turnId), budget },
          },
          turn,
        ),
      );
    report("BUDGET_EXCEEDED", err.message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: "BUDGET_EXCEEDED",
          message: err.message,
          failure: {
            errorClass: "budget_exceeded",
            message: err.message,
            budgetScope: err.observation.scope,
            ...(err.observation.resetAt ? { resetsAt: err.observation.resetAt } : {}),
          },
          ...correlation,
        },
        turn,
      ),
    );
  } else if (err instanceof BudgetUnavailable) {
    report("BUDGET_UNAVAILABLE", err.message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: "BUDGET_UNAVAILABLE",
          message: err.message,
          failure: { errorClass: "budget_unavailable", message: err.message },
          ...correlation,
        },
        turn,
      ),
    );
  } else if (err instanceof JournalCapacityError || err instanceof JournalStorageUnavailable) {
    const errorClass =
      err instanceof JournalCapacityError ? "journal_capacity" : "journal_unavailable";
    const message = err.message;
    report(errorClass.toUpperCase(), message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: errorClass.toUpperCase(),
          message,
          failure: { errorClass, message },
          ...correlation,
        },
        turn,
      ),
    );
  } else if (err instanceof SafetyRecordingUnavailable) {
    // Refused before delivery (#3812), and distinct from a refusal by the
    // brain, so the client can say what happened and what to do (#3810).
    // Spent room is not retryable: a full chat needs a new chat, a full
    // brain needs its limit raised; recovery frees neither.
    const errorClass =
      err.full === "chat"
        ? "safety_recording_chat_full"
        : err.full === "brain"
          ? "safety_recording_brain_full"
          : err.paused
            ? "safety_recording_paused"
            : "safety_recording_unavailable";
    report("SAFETY_RECORDING_UNAVAILABLE", err.message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: "SAFETY_RECORDING_UNAVAILABLE",
          message: err.message,
          failure: { errorClass, message: err.message },
          ...correlation,
        },
        turn,
      ),
    );
  } else if (err instanceof PhotoSetChanged) {
    report("ATTACHMENT_REJECTED", err.message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        { type: "error", code: "ATTACHMENT_REJECTED", message: err.message, ...correlation },
        turn,
      ),
    );
  } else if (err instanceof BackendBusyError) {
    report("SESSION_BUSY");
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: "SESSION_BUSY",
          message: "That session already has a running turn.",
          ...correlation,
        },
        turn,
      ),
    );
  } else if (err instanceof CapabilityUnavailableError) {
    report("CAPABILITY_UNAVAILABLE", err.message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        { type: "error", code: "CAPABILITY_UNAVAILABLE", message: err.message, ...correlation },
        turn,
      ),
    );
  } else if (err instanceof BackendRequestError) {
    report("BACKEND_REQUEST_ERROR", err.message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope(
        {
          type: "error",
          code: "BACKEND_REQUEST_ERROR",
          message: err.message,
          ...(err instanceof WorkerHostError || err instanceof FastOutputUnavailableError
            ? { failure: { errorClass: err.errorClass, message: err.message } }
            : {}),
          ...correlation,
        },
        turn,
      ),
    );
  } else {
    const message = err instanceof Error ? err.message : String(err);
    report("BACKEND_ERROR", message);
    host.sendToTurnAudience(
      turn.principalId,
      withTurnScope({ type: "error", code: "BACKEND_ERROR", message, ...correlation }, turn),
    );
  }
}
