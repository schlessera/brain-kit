import type { ClientMessage, ServerFollowUpRefused } from "@schlessera/brain-ui-sdk/protocol";

import type { CapabilityUnavailableError } from "../capabilities/resolver.js";
import { inTurnAudience, turnIdMatches, type HandlerContext } from "./handlers/context.js";
import { followUpsOffered } from "./handlers/follow-up.js";
import { redeliverApproval, resendPendingAsks } from "./resend.js";

/**
 * Answer a client frame that local mode refuses (#3136), before its handler
 * reads or changes anything. A frame whose sender waits for a typed reply gets
 * that reply, in its refused form and with its own ids; `error` alone would
 * leave the sender waiting, or let it send the same thing again without end.
 * Every other frame gets `error` with the request and chat it names, and a
 * card or question the client already took as answered is shown again.
 */
export function answerRefusedFrame(
  ctx: HandlerContext,
  msg: ClientMessage,
  refusal: CapabilityUnavailableError,
): void {
  const { host, ws, connection, requireEcho } = ctx;
  const { message } = refusal;
  const error = (): void => {
    const { requestId, sessionId } = msg as { requestId?: unknown; sessionId?: unknown };
    host.sendMessage(ws, {
      type: "error",
      code: "CAPABILITY_UNAVAILABLE",
      message,
      ...(typeof requestId === "string" ? { requestId } : {}),
      ...(typeof sessionId === "string" ? { sessionId } : {}),
    });
  };
  const followUp = (
    action: ServerFollowUpRefused["action"],
    ids: { sessionId: string; followUpId: string; editId?: string; moveId?: string },
  ): void => {
    if (!followUpsOffered(ctx)) return error();
    host.sendMessage(ws, {
      type: "follow_up_refused",
      sessionId: ids.sessionId,
      followUpId: ids.followUpId,
      action,
      ...(ids.editId ? { editId: ids.editId } : {}),
      ...(ids.moveId ? { moveId: ids.moveId } : {}),
      code: "unavailable",
      message,
    });
  };
  switch (msg.type) {
    case "handoff_prepare":
      host.sendMessage(ws, {
        type: "handoff_draft",
        handoffId: msg.handoffId,
        state: "failed",
        message,
      });
      return;
    case "draft_save_and_send":
      // As `PUT /api/drafts/:draftId` would answer it: nothing was stored and nothing sent.
      host.sendMessage(ws, {
        type: "draft_save_receipt",
        draftId: msg.draftId,
        requestId: msg.message.requestId,
        status: 503,
        error: { ...refusal.toRefusal() },
      });
      return;
    case "local_exchange":
      host.sendMessage(ws, {
        type: "local_exchange_result",
        sessionId: msg.sessionId,
        exchangeId: msg.exchange.id,
        saved: false,
        reason: message,
      });
      return;
    case "retry_turn":
      host.sendMessage(ws, {
        type: "retry_receipt",
        sessionId: msg.sessionId,
        requestId: msg.requestId,
        state: "refused",
        message,
      });
      return;
    case "scope_decision":
      host.sendMessage(ws, {
        type: "scope_decision_receipt",
        sessionId: msg.sessionId,
        turnId: msg.turnId,
        eventId: msg.eventId,
        submissionId: msg.submissionId,
        state: "refused",
        reason: message,
      });
      return;
    case "follow_up_withdraw":
      return followUp("withdraw", msg);
    case "follow_up_hold":
      return followUp("hold", msg);
    case "follow_up_replace":
      return followUp("replace", msg);
    case "follow_up_move":
      return followUp("move", msg);
    case "network_rule_prepare":
      host.sendMessage(ws, {
        type: "network_rule_review",
        toolUseId: msg.toolUseId,
        ...(msg.turnId ? { turnId: msg.turnId } : {}),
        refused: { code: "unavailable" },
      });
      return;
    case "ask_user_response":
    case "ask_user_list_response":
    case "ask_user_rank_response":
    case "ask_user_form_response":
      if (!msg.submissionId) return error();
      // `refused` leaves the question waiting; without a receipt the answer is sent again and again.
      host.sendMessage(ws, {
        type: "ask_answer_receipt",
        requestId: msg.requestId,
        submissionId: msg.submissionId,
        state: "closed",
        reason: "refused",
        ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
        ...(msg.turnId ? { turnId: msg.turnId } : {}),
      });
      return;
    case "ask_user_cancel": {
      error();
      const pending =
        host.coordinator.pendingAsk(msg.requestId)?.entry ??
        host.coordinator.awaitingAsk(msg.requestId);
      if (pending && turnIdMatches(pending, msg.turnId, requireEcho))
        resendPendingAsks(host, ws, connection.authorization.principalId, undefined, msg.requestId);
      return;
    }
    case "tool_approval":
    case "tool_denial": {
      error();
      const pending = host.coordinator.pendingApprovals.get(msg.toolUseId);
      if (
        pending &&
        turnIdMatches(pending, msg.turnId, requireEcho) &&
        inTurnAudience(ctx, pending.turn.principalId)
      )
        redeliverApproval(host, ws, pending);
      return;
    }
    case "conversation_commit":
      // The words come back to whoever wrote them, as from an epoch that has ended.
      host.sendMessage(ws, {
        type: "conversation_work",
        conversationId: msg.conversationId,
        epoch: msg.epoch,
        utteranceId: msg.utteranceId,
        requestId: msg.requestId,
        state: "refused",
        delivery: "discarded",
        recognized: "",
        submitted: msg.text,
        reason: message,
      });
      return;
    case "conversation_audio":
    case "conversation_endpoint":
    case "conversation_playback":
      // A conversation still open here would go on listening to a voice service
      // for nothing. It is stopped, as `conversation_stop` may always do.
      if (host.conversations?.holds(connection, msg.conversationId))
        host.conversations.stop(ws, connection, {
          type: "conversation_stop",
          conversationId: msg.conversationId,
          resumable: true,
        });
      else error();
      return;
    default:
      error();
  }
}
