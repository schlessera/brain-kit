/**
 * Ask answers with delivery receipts (rev 5, #910).
 *
 * Before this, an answer the host could not match was dropped without a frame
 * or a log line, and a client marked its card answered the moment it called
 * `send()`. Now every answer names one submitted answer (`submissionId`), and
 * the host tells the sender what became of it: settled by it, or closed and
 * why. The same submission repeated after a lost receipt gets the same
 * receipt and settles nothing a second time.
 *
 * An answer without a `submissionId` comes from a client that cannot read a
 * receipt. Settling it would show that client an acceptance it never
 * confirmed, and leave a lost answer looking delivered, so it is refused with
 * an update-required error and the question stays waiting (Compatibility B).
 */
import {
  ASK_ANSWER_UPDATE_REQUIRED,
  type ClientAskAnswerStatus,
  type ClientAskUserFormResponse,
  type ClientAskUserListResponse,
  type ClientAskUserRankResponse,
  type ClientAskUserResponse,
  type ServerAskAnswerReceipt,
} from "@schlessera/brain-ui-sdk/protocol";
import { askAnswerMessage } from "@schlessera/brain-ui-sdk/tool-contracts";
import { askAnswerBody, type DeferredAnswer } from "@schlessera/brain-ui-sdk/server";
import type { WSContext } from "./clients.js";
import type { WsHost } from "./host.js";
import { awaitingAskFrame } from "./resend.js";
import { handleChatMessage } from "./run-session.js";
import type {
  AskKind,
  AuthorizationContext,
  AwaitingAsk,
  LateAnswer,
  PendingAsk,
  TurnCoordinator,
} from "./turns.js";

type AskAnswer =
  | ClientAskUserResponse
  | ClientAskUserListResponse
  | ClientAskUserRankResponse
  | ClientAskUserFormResponse;

const ANSWER_KIND: Record<AskAnswer["type"], AskKind> = {
  ask_user_response: "ask_user",
  ask_user_list_response: "ask_user_list",
  ask_user_rank_response: "ask_user_rank",
  ask_user_form_response: "ask_user_form",
};

/** The pending ask with this id, of whichever kind. The kinds share one id space. */
function findPendingAsk(coordinator: TurnCoordinator, requestId: string): PendingAsk | undefined {
  return coordinator.pendingAsk(requestId);
}

/** What an unknown request is told, and a question of another account's turn (#4594). */
const NOT_RECOGNIZED = { state: "closed", reason: "not_recognized" } as const;

/** Whether `principalId` is in the audience of the turn `turnPrincipalId` started (#4594). */
function inAudience(host: WsHost, turnPrincipalId: string, principalId: string): boolean {
  return host.turnAudience(turnPrincipalId)(principalId);
}

/** The receipt for a request that is no longer pending, from its recorded outcome. */
function settledReceipt(
  host: WsHost,
  requestId: string,
  submissionId: string,
  principalId: string,
): Pick<ServerAskAnswerReceipt, "state" | "reason" | "sessionId" | "turnId"> {
  const outcome = host.coordinator.askOutcome(requestId);
  if (!outcome || !inAudience(host, outcome.turnPrincipalId, principalId)) return NOT_RECOGNIZED;
  const scope = {
    ...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
    turnId: outcome.turnId,
  };
  if (outcome.state === "closed")
    return { state: "closed", reason: outcome.reason ?? "ended", ...scope };
  // Accepted: by THIS submission from this principal, or by something else.
  // A receipt is bound to its caller, like a retry receipt: another principal
  // learns nothing about whose answer settled it.
  if (outcome.principalId !== principalId) return NOT_RECOGNIZED;
  if (outcome.submissionId === submissionId) return { state: "accepted", ...scope };
  return { state: "closed", reason: "answered_elsewhere", ...scope };
}

function sendReceipt(
  host: WsHost,
  ws: WSContext,
  requestId: string,
  submissionId: string,
  receipt: Pick<ServerAskAnswerReceipt, "state" | "reason" | "sessionId" | "turnId">,
): void {
  host.sendMessage(ws, { type: "ask_answer_receipt", requestId, submissionId, ...receipt });
}

/**
 * Settle a pending ask from one answer frame, at most once, and tell the
 * sender. `principalId` is the connection's; `requireEcho` is ignored for a
 * receipt-carrying answer, which must always name its turn.
 */
export async function handleAskAnswer(
  host: WsHost,
  ws: WSContext,
  msg: AskAnswer,
  authorization: AuthorizationContext,
): Promise<void> {
  const { principalId } = authorization;
  const { coordinator } = host;
  if (!msg.submissionId) {
    host.reportDroppedFrame("ask_answer_without_receipt", msg.type);
    host.sendMessage(ws, {
      type: "error",
      code: ASK_ANSWER_UPDATE_REQUIRED,
      message:
        "This app is too old to answer questions on this server. Reload or update it; the question is still waiting.",
      requestId: msg.requestId,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
    });
    return;
  }
  const submissionId = msg.submissionId;
  const pending = findPendingAsk(coordinator, msg.requestId);
  if (!pending) {
    const awaiting = coordinator.awaitingAsk(msg.requestId);
    if (awaiting) {
      await answerAwaiting(host, ws, msg, submissionId, awaiting, authorization);
      return;
    }
    sendReceipt(
      host,
      ws,
      msg.requestId,
      submissionId,
      settledReceipt(host, msg.requestId, submissionId, principalId),
    );
    return;
  }
  // A question answers only to its turn's account; anyone else is told what
  // an unknown request is told, settles nothing and leaves it waiting (#4594).
  if (!inAudience(host, pending.entry.turn.principalId, principalId)) {
    sendReceipt(host, ws, msg.requestId, submissionId, NOT_RECOGNIZED);
    return;
  }
  const { entry } = pending;
  const scope = {
    ...(entry.turn.sessionId ? { sessionId: entry.turn.sessionId } : {}),
    turnId: entry.turnId,
  };
  // The binding is checked, not trusted: a stale turn, another session, or an
  // answer shaped for another kind must not settle this request. The request
  // stays pending for an answer that does match.
  if (
    pending.kind !== ANSWER_KIND[msg.type] ||
    msg.turnId !== entry.turnId ||
    (msg.sessionId !== undefined &&
      entry.turn.sessionId !== null &&
      msg.sessionId !== entry.turn.sessionId)
  ) {
    sendReceipt(host, ws, msg.requestId, submissionId, {
      state: "closed",
      reason: "refused",
      ...scope,
    });
    return;
  }

  coordinator.acceptAsk(pending, { submissionId, principalId });
  entry.turn.recorder?.recordAskUserResponse(principalId);
  if (pending.kind === "ask_user" && msg.type === "ask_user_response") {
    pending.entry.resolve({ answers: msg.answers, annotations: msg.annotations });
  } else if (pending.kind === "ask_user_list" && msg.type === "ask_user_list_response") {
    pending.entry.resolve({ answers: msg.answers, ...(msg.notes ? { notes: msg.notes } : {}) });
  } else if (pending.kind === "ask_user_rank" && msg.type === "ask_user_rank_response") {
    pending.entry.resolve({ order: msg.order, unchanged: msg.unchanged });
  } else if (pending.kind === "ask_user_form" && msg.type === "ask_user_form_response") {
    pending.entry.resolve({ answers: msg.answers });
  }
  sendReceipt(host, ws, msg.requestId, submissionId, { state: "accepted", ...scope });
}

/** The deferred ask and this answer, when the answer's shape is the ask's kind. */
function deferredAnswer(ask: PendingAsk, msg: AskAnswer): DeferredAnswer | undefined {
  if (ask.kind === "ask_user" && msg.type === "ask_user_response")
    return {
      kind: ask.kind,
      questions: ask.entry.questions,
      result: {
        answers: msg.answers,
        ...(msg.annotations ? { annotations: msg.annotations } : {}),
      },
    };
  if (ask.kind === "ask_user_list" && msg.type === "ask_user_list_response")
    return {
      kind: ask.kind,
      request: ask.entry.request,
      result: { answers: msg.answers, ...(msg.notes ? { notes: msg.notes } : {}) },
    };
  if (ask.kind === "ask_user_rank" && msg.type === "ask_user_rank_response")
    return {
      kind: ask.kind,
      request: ask.entry.request,
      result: { order: msg.order, unchanged: msg.unchanged },
    };
  if (ask.kind === "ask_user_form" && msg.type === "ask_user_form_response")
    return { kind: ask.kind, request: ask.entry.request, result: { answers: msg.answers } };
  return undefined;
}

/**
 * The late answer to a question that deferred it (#5691): checked against the
 * question exactly as an in-window answer is, settled at most once, and sent
 * as the chat's next message through the composer's ordinary admission, as
 * the answering account. The message carries the request id and the answers
 * keyed by question position, item or node id, never the question's text.
 */
async function answerAwaiting(
  host: WsHost,
  ws: WSContext,
  msg: AskAnswer,
  submissionId: string,
  awaiting: AwaitingAsk,
  authorization: AuthorizationContext,
): Promise<void> {
  const { principalId } = authorization;
  if (!inAudience(host, awaiting.turnPrincipalId, principalId)) {
    sendReceipt(host, ws, msg.requestId, submissionId, NOT_RECOGNIZED);
    return;
  }
  const scope = { sessionId: awaiting.sessionId, turnId: awaiting.turnId };
  const answer =
    msg.turnId === awaiting.turnId &&
    (msg.sessionId === undefined || msg.sessionId === awaiting.sessionId)
      ? deferredAnswer(awaiting.ask, msg)
      : undefined;
  let text: string | undefined;
  try {
    text = answer && askAnswerMessage(msg.requestId, askAnswerBody(answer));
  } catch {
    text = undefined;
  }
  // A stale turn, another chat, another kind or an answer the question cannot
  // hold settles nothing: the question keeps waiting for one that matches.
  if (!text) {
    sendReceipt(host, ws, msg.requestId, submissionId, {
      state: "closed",
      reason: "refused",
      ...scope,
    });
    return;
  }
  // Settled before the message is handed over, so no other submission or a
  // later turn's end can take it meanwhile; undone when the chat refuses the
  // message (at its concurrency cap, cancelling, or no longer this account's),
  // so a refused answer is never lost as accepted.
  host.coordinator.acceptAwaitingAsk(awaiting, { submissionId, principalId });
  const lateAnswer = lateAnswerDelivery(host, principalId, submissionId, awaiting);
  const admitted = await handleChatMessage(host, ws, {
    authorization,
    text,
    sessionId: awaiting.sessionId,
    attachments: [],
    source: "ask_answer",
    // Its own turn: the turn that asked denies every further tool call.
    ownTurn: true,
    lateAnswer: lateAnswer.answer,
  });
  if (!admitted) {
    lateAnswer.refused();
    host.coordinator.reinstateAwaitingAsk(awaiting);
    sendReceipt(host, ws, msg.requestId, submissionId, {
      state: "closed",
      reason: "refused",
      ...scope,
    });
    return;
  }
  sendReceipt(host, ws, msg.requestId, submissionId, { state: "accepted", ...scope });
  lateAnswer.admitted();
}

/**
 * What becomes of a late answer after its `accepted` receipt (#6497). The
 * chat may still drop it (Stop, a closing slot, a revoked sender) or refuse
 * its run before the backend reads it. Then the question awaits again: its
 * card is re-sent marked awaiting once the chat has finished every turn sent
 * before the answer, whose end would otherwise end it again. If something
 * ended the question meanwhile (a later ask, a handoff, the chat's deletion),
 * every socket of the sender's login is told `closed`/`ended` instead, and
 * its card offers Send as message with the answer. Before admission answers, a loss is the
 * admission's own refusal, which `answerAwaiting` reports.
 */
function lateAnswerDelivery(
  host: WsHost,
  principalId: string,
  submissionId: string,
  awaiting: AwaitingAsk,
): { answer: LateAnswer; admitted(): void; refused(): void } {
  let phase: "admitting" | "lostWhileAdmitting" | "admitted" | "done" = "admitting";
  let lostOrder: number | undefined;
  const { coordinator } = host;
  const giveBack = () => {
    const outcome = coordinator.lateAnswerLost(awaiting);
    if (outcome === "reinstated")
      host.sendToTurnAudience(awaiting.turnPrincipalId, awaitingAskFrame(awaiting));
    // Every socket of the sender's login: the one that sent it may be gone.
    else if (outcome === "ended")
      host.clients.broadcast(
        {
          type: "ask_answer_receipt",
          requestId: awaiting.ask.entry.requestId,
          submissionId,
          state: "closed",
          reason: "ended",
          sessionId: awaiting.sessionId,
          turnId: awaiting.turnId,
        },
        principalId,
      );
  };
  // After the chat's turns sent before the answer: their ends would end it again.
  const lose = () => {
    phase = "done";
    coordinator.afterEarlierRequests(
      coordinator.bySession.get(awaiting.sessionId),
      lostOrder,
      giveBack,
    );
  };
  return {
    answer: {
      delivered() {
        if (phase === "done") return;
        phase = "done";
        coordinator.lateAnswerDelivered(awaiting);
      },
      lost(sendOrder) {
        lostOrder = sendOrder;
        if (phase === "admitting") phase = "lostWhileAdmitting";
        else if (phase === "admitted") lose();
      },
    },
    admitted() {
      if (phase === "lostWhileAdmitting") lose();
      else if (phase === "admitting") phase = "admitted";
    },
    refused() {
      phase = "done";
    },
  };
}

/** Answer `ask_answer_status` without settling anything. */
export function handleAskAnswerStatus(
  host: WsHost,
  ws: WSContext,
  msg: ClientAskAnswerStatus,
  principalId: string,
): void {
  const pending = findPendingAsk(host.coordinator, msg.requestId);
  if (!pending) {
    // A question that deferred its answer still takes one (#5691).
    const awaiting = host.coordinator.awaitingAsk(msg.requestId);
    if (awaiting && inAudience(host, awaiting.turnPrincipalId, principalId)) {
      const scope = { sessionId: awaiting.sessionId, turnId: awaiting.turnId };
      sendReceipt(
        host,
        ws,
        msg.requestId,
        msg.submissionId,
        msg.sessionId !== undefined && msg.sessionId !== awaiting.sessionId
          ? { state: "closed", reason: "refused", ...scope }
          : { state: "pending", ...scope },
      );
      return;
    }
    sendReceipt(
      host,
      ws,
      msg.requestId,
      msg.submissionId,
      settledReceipt(host, msg.requestId, msg.submissionId, principalId),
    );
    return;
  }
  if (!inAudience(host, pending.entry.turn.principalId, principalId)) {
    sendReceipt(host, ws, msg.requestId, msg.submissionId, NOT_RECOGNIZED);
    return;
  }
  const { entry } = pending;
  const scope = {
    ...(entry.turn.sessionId ? { sessionId: entry.turn.sessionId } : {}),
    turnId: entry.turnId,
  };
  if (
    msg.sessionId !== undefined &&
    entry.turn.sessionId !== null &&
    msg.sessionId !== entry.turn.sessionId
  ) {
    sendReceipt(host, ws, msg.requestId, msg.submissionId, {
      state: "closed",
      reason: "refused",
      ...scope,
    });
    return;
  }
  sendReceipt(host, ws, msg.requestId, msg.submissionId, { state: "pending", ...scope });
}
