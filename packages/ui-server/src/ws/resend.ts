import { approvalRequestFrame, withTurnScope } from "./frames.js";
import type { WSContext } from "./clients.js";
import type { WsHost } from "./host.js";

/**
 * Re-send every pending approval and ask-user card to a client that just
 * connected. These survive disconnects (see drainClientBoundForTurn) precisely
 * so this re-delivery can happen: a phone that dropped its socket at screen
 * lock reconnects and finds the card waiting instead of a dead turn. The
 * frames carry their original turn scope, so answering them resolves the
 * correct turn's promise through the normal dispatch path.
 */
export function resendPendingInteractive(host: WsHost, ws: WSContext): void {
  resendPendingApprovals(host, ws);
  resendPendingAsks(host, ws);
  resendWithheldResolutions(host, ws);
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
 * connection that asked for host outcomes; an outcome evicted from the record
 * is not, as a late reply to it learns `unknown`. A display frame only: nothing
 * of it enters a chat's history.
 */
export function resendWithheldResolutions(host: WsHost, ws: WSContext, sessionId?: string): void {
  if (!host.clients.declares(ws, "toolResolution")) return;
  for (const [toolUseId, record] of host.coordinator.resolvedApprovals) {
    if (record.outcome !== "granted" || !record.withheld) continue;
    if (sessionId !== undefined && record.sessionId !== sessionId) continue;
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
}

/**
 * Re-send pending approval cards, optionally only those of one session.
 * `session_resume` uses the filtered form after its history replaced the
 * client's transcript (#964): a replay that ends on the user's message has
 * no answer to carry the card, so without this a reload lost it. Only what
 * is still pending goes out, under its original turn, so a settled approval
 * is never revived and a repeated resume re-sends the same card, not a new one.
 */
export function resendPendingApprovals(host: WsHost, ws: WSContext, sessionId?: string): void {
  for (const p of host.coordinator.pendingApprovals.values()) {
    if (sessionId !== undefined && p.turn.sessionId !== sessionId) continue;
    host.sendMessage(
      ws,
      withTurnScope(
        approvalRequestFrame(p.request, host.toolPermissions !== null),
        p.turn,
        p.turnId,
      ),
    );
  }
}

/**
 * Re-send the pending questions of all four ask kinds, optionally only those
 * of one session. `session_resume` uses the filtered form after its history
 * replaced the client's transcript (#910).
 */
export function resendPendingAsks(host: WsHost, ws: WSContext, sessionId?: string): void {
  const { coordinator } = host;
  const wanted = (p: { turn: { sessionId: string | null } }) =>
    sessionId === undefined || p.turn.sessionId === sessionId;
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
}
