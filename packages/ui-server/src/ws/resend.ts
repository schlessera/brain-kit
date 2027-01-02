import { approvalSession, calendarCardCurrent } from "../google/calendar-card.js";
import {
  googleWithheldCardMarks,
  type GoogleWithheldCardMarks,
} from "../activity/google-call-marks.js";
import { SECRET_CAPTURE_CAPABILITY } from "@schlessera/brain-ui-sdk/protocol";
import { approvalRequestFrame, withTurnScope } from "./frames.js";
import type { WSContext } from "./clients.js";
import type { AwaitingAsk, PendingApproval } from "./turns.js";
import type { WsHost } from "./host.js";
import { failureClass } from "./session-run/outcome.js";

/**
 * Whether `principalId`, the connection's own, is in a turn's audience
 * (#4594): it is the principal that started the turn, or another login of its
 * account. Every re-delivery below sends a turn's card or outcome only where
 * this admits it.
 */
function audienceOf(host: WsHost, principalId: string): (turnPrincipalId: string) => boolean {
  return (turnPrincipalId) => host.turnAudience(turnPrincipalId)(principalId);
}

/** An obsolete Calendar question can never be answered. Settle the
 * original waiter instead of leaving an invisible card pending on resume. */
export function redeliverApproval(host: WsHost, ws: WSContext, pending: PendingApproval): void {
  if (!calendarCardCurrent(pending.request, pending.turn.sessionId, true)) {
    host.coordinator.expireApproval(
      pending.request.toolUseId,
      "The Google connection or chat changed before this Calendar request could be delivered.",
      "operation_cancelled",
      (entry) => entry === pending,
    );
    return;
  }
  host.sendMessage(
    ws,
    withTurnScope(
      approvalRequestFrame(pending.request, host.toolPermissions !== null),
      pending.turn,
      pending.turnId,
    ),
  );
}

/**
 * Re-send every pending approval and ask-user card to a client that just
 * connected, when it is of the card's turn's account (#4594). These survive
 * disconnects (see drainClientBoundForTurn) precisely so this re-delivery can
 * happen: a phone that dropped its socket at screen lock reconnects and finds
 * the card waiting instead of a dead turn. The frames carry their original
 * turn scope, so answering them resolves the correct turn's promise through
 * the normal dispatch path.
 */
/**
 * Re-send every open secret capture card of `principalId` to a connection that
 * declared it can show one (#5703). Like an ask-user card, a secret card
 * survives a disconnect: an owner on a phone switches apps to copy the token,
 * and the socket drops with the screen. Only the request's own principal
 * answers it, so only its connections get it back.
 */
export function resendPendingSecrets(host: WsHost, ws: WSContext, principalId: string): void {
  if (!host.clients.declares(ws, SECRET_CAPTURE_CAPABILITY)) return;
  for (const pending of host.coordinator.pendingSecrets.values())
    if (pending.principalId === principalId) host.sendMessage(ws, pending.frame);
}

export function resendPendingInteractive(host: WsHost, ws: WSContext, principalId: string): void {
  resendPendingApprovals(host, ws, principalId);
  resendPendingAsks(host, ws, principalId);
  resendWithheldResolutions(host, ws, principalId);
}

/**
 * Re-send the withheld marks of Google read cards (#5604 item 56), optionally
 * only those of one session. The host marks a card's granted outcome when the
 * allowing answer chosen on it never left (#5604 item 9), and tells it once,
 * to the connections attached then: a tab whose socket was down misses it. The
 * mark is replayed from the settled outcomes the host keeps
 * (`TurnCoordinator.resolvedApprovals`, the last 512), as the same
 * `tool_resolution` frame, after `session_resume`'s history so a card the
 * client still draws takes it, and for every session once a connection's
 * `client_hello` declares host outcomes (the re-announcement as a socket opens
 * comes before it). Only a marked outcome is replayed, and only to a
 * connection that asked for host outcomes. A display frame only: nothing of it
 * enters a chat's history.
 *
 * With `sessionId` (a `session_resume`), the chat's `google_call` audit lines
 * are read too (#5604 item 67): each withheld card answer whose entry names its
 * card is replayed once more, so a mark the host's memory lost to a restart or
 * an eviction still reaches a card a tab kept open. The memory's outcome goes
 * first and a card is replayed once, whichever holds it; one the audit alone
 * holds carries what its line holds (the card, the turn, the reason). Only the
 * resumed chat's lines are read, never every chat's. A line that cannot be
 * read is skipped, and lines that cannot be read at all leave the memory's
 * replay as it was: either is reported once per resume at WARN, and the resume
 * goes on.
 */
export function resendWithheldResolutions(
  host: WsHost,
  ws: WSContext,
  principalId: string,
  sessionId?: string,
): void {
  if (!host.clients.declares(ws, "toolResolution")) return;
  const mine = audienceOf(host, principalId);
  const replayed = new Set<string>();
  for (const [toolUseId, record] of host.coordinator.resolvedApprovals) {
    if (record.outcome !== "granted" || !record.withheld) continue;
    if (sessionId !== undefined && record.sessionId !== sessionId) continue;
    // Only the outcomes of this connection's account's turns (#4594).
    if (!mine(record.principalId)) continue;
    replayed.add(toolUseId);
    host.sendMessage(ws, {
      type: "tool_resolution",
      toolUseId,
      outcome: record.outcome,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      turnId: record.turnId,
      ...(record.channel ? { channel: record.channel } : {}),
      ...(record.reason ? { reason: record.reason } : {}),
      ...(record.networkScope ? { networkScope: record.networkScope } : {}),
      ...(record.grantedByGrant ? { grantedByGrant: true } : {}),
      withheld: { reason: record.withheld.reason },
    });
  }
  const db = host.activity?.governanceDb;
  if (sessionId === undefined || !db) return;
  let audited: GoogleWithheldCardMarks;
  try {
    audited = googleWithheldCardMarks(db, sessionId);
  } catch (error) {
    unreadMarks(host, sessionId, failureClass(error) ?? "unknown");
    return;
  }
  for (const mark of audited.marks) {
    if (replayed.has(mark.toolUseId)) continue;
    replayed.add(mark.toolUseId);
    host.sendMessage(ws, {
      type: "tool_resolution",
      toolUseId: mark.toolUseId,
      outcome: "granted",
      sessionId,
      ...(mark.turnId ? { turnId: mark.turnId } : {}),
      withheld: { reason: mark.reason },
    });
  }
  if (audited.unreadable > 0) unreadMarks(host, sessionId, "unreadable_line");
}

/** A chat's withheld card marks that could not all be read back from its audit (#5604 item 67): one WARN, no text. */
function unreadMarks(host: WsHost, sessionId: string, errorClass: string): void {
  host.log.emit({
    severityText: "WARN",
    body: "Google read card marks not all read from the chat's audit; replayed what the host holds",
    attributes: { "session.id": sessionId, "error.class": errorClass },
  });
}

/**
 * Re-send pending approval cards, optionally only those of one session.
 * `session_resume` uses the filtered form after its history replaced the
 * client's transcript (#964): a replay that ends on the user's message has
 * no answer to carry the card, so without this a reload lost it. Only what
 * is still pending goes out, under its original turn, so a settled approval
 * is never revived and a repeated resume re-sends the same card, not a new one.
 */
export function resendPendingApprovals(
  host: WsHost,
  ws: WSContext,
  principalId: string,
  sessionId?: string,
): void {
  const mine = audienceOf(host, principalId);
  for (const p of host.coordinator.pendingApprovals.values()) {
    if (sessionId !== undefined && approvalSession(p.request, p.turn) !== sessionId) continue;
    if (!mine(p.turn.principalId)) continue;
    redeliverApproval(host, ws, p);
  }
}

/**
 * Re-send the pending questions of all four ask kinds, optionally only those
 * of one session. `session_resume` uses the filtered form after its history
 * replaced the client's transcript (#910). With `requestId`, only that question.
 */
export function resendPendingAsks(
  host: WsHost,
  ws: WSContext,
  principalId: string,
  sessionId?: string,
  requestId?: string,
): void {
  const { coordinator } = host;
  const mine = audienceOf(host, principalId);
  const wanted = (p: {
    requestId: string;
    turn: { sessionId: string | null; principalId: string };
  }) =>
    (requestId === undefined || p.requestId === requestId) &&
    (sessionId === undefined || p.turn.sessionId === sessionId) &&
    mine(p.turn.principalId);
  for (const p of coordinator.pendingAsks("ask_user").values()) {
    if (!wanted(p)) continue;
    host.sendMessage(
      ws,
      withTurnScope(
        { type: "ask_user_request", requestId: p.requestId, questions: p.questions },
        p.turn,
        p.turnId,
      ),
    );
  }
  for (const p of coordinator.pendingAsks("ask_user_list").values()) {
    if (!wanted(p)) continue;
    host.sendMessage(
      ws,
      withTurnScope(
        { type: "ask_user_list_request", requestId: p.requestId, ...p.request },
        p.turn,
        p.turnId,
      ),
    );
  }
  for (const p of coordinator.pendingAsks("ask_user_rank").values()) {
    if (!wanted(p)) continue;
    host.sendMessage(
      ws,
      withTurnScope(
        { type: "ask_user_rank_request", requestId: p.requestId, ...p.request },
        p.turn,
        p.turnId,
      ),
    );
  }
  for (const p of coordinator.pendingAsks("ask_user_form").values()) {
    if (!wanted(p)) continue;
    host.sendMessage(
      ws,
      withTurnScope(
        { type: "ask_user_form_request", requestId: p.requestId, ...p.request },
        p.turn,
        p.turnId,
      ),
    );
  }
  // Questions that deferred their answer (#5691).
  for (const awaiting of coordinator.awaitingAsks()) {
    if (sessionId !== undefined && awaiting.sessionId !== sessionId) continue;
    if (requestId !== undefined && awaiting.ask.entry.requestId !== requestId) continue;
    if (!mine(awaiting.turnPrincipalId)) continue;
    host.sendMessage(ws, awaitingAskFrame(awaiting));
  }
}

/**
 * An awaiting question's request frame (#5691), marked so the card reads as
 * awaiting an answer rather than ended, bound to the turn that asked.
 */
export function awaitingAskFrame(awaiting: AwaitingAsk) {
  const { ask } = awaiting;
  const scope = {
    sessionId: awaiting.sessionId,
    turnId: awaiting.turnId,
    awaiting: true as const,
  };
  const { requestId } = ask.entry;
  return ask.kind === "ask_user"
    ? ({ type: "ask_user_request", requestId, questions: ask.entry.questions, ...scope } as const)
    : ask.kind === "ask_user_list"
      ? ({ type: "ask_user_list_request", requestId, ...ask.entry.request, ...scope } as const)
      : ask.kind === "ask_user_rank"
        ? ({ type: "ask_user_rank_request", requestId, ...ask.entry.request, ...scope } as const)
        : ({ type: "ask_user_form_request", requestId, ...ask.entry.request, ...scope } as const);
}
