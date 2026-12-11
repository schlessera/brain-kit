import { mayActOnSession, mayActOnTurn } from "../session-recovery.js";
import type { ClientMessageHandler } from "./context.js";

export const handleCancel: ClientMessageHandler<"cancel"> = ({ host, ws, connection }, msg) => {
  const { coordinator } = host;
  const { principalId } = connection.authorization;
  if (msg.sessionId) {
    // A chat outside the caller's account is cancelled as an unknown one is: nothing happens (#5931).
    if (!mayActOnSession(host, msg.sessionId, principalId)) return;
    const turn = coordinator.bySession.get(msg.sessionId);
    if (turn) {
      coordinator.recordCancellation(turn, principalId);
      coordinator.cancelTurn(turn, "Cancelled by user");
    }
    // A cancel drops the session's queued follow-ups; a conversation's
    // committed-but-unsubmitted work in that session goes with them.
    host.conversations?.sessionCancelled(msg.sessionId);
    const starting = coordinator.startingBySession.get(msg.sessionId);
    if (starting) {
      starting.cancelled = true;
      // Releasing here, not in runSession: a start cancelled before it
      // becomes a turn never reaches the loop that would drain its queue.
      coordinator.dropStartingQueue(msg.sessionId, starting, "Cancelled by user");
      host.sendToTurnAudience(starting.principalId, {
        type: "status",
        status: "idle",
        sessionId: msg.sessionId,
        detail: "Cancelled before starting",
      });
    }
    return;
  }
  // No sessionId: cancel the caller's sole running session; ambiguous if several run. Only the turns the caller
  // may act on count, so another account's turn is neither cancelled nor made known (#5931).
  const running = [...coordinator.running].filter((turn) => mayActOnTurn(host, turn, principalId));
  if (running.length === 0) return;
  if (running.length > 1) {
    host.sendMessage(ws, {
      type: "error",
      code: "CANCEL_AMBIGUOUS",
      message: "Several sessions are running — specify which to cancel.",
    });
    return;
  }
  const turn = running[0]!;
  coordinator.recordCancellation(turn, principalId);
  coordinator.cancelTurn(turn, "Cancelled by user");
  if (turn.sessionId) host.conversations?.sessionCancelled(turn.sessionId);
};
