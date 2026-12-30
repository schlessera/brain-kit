/**
 * Ask-user exchanges (#1361): question, list, rank and form cards, their
 * answers, dismissal and reopening, and the delivery state of each answer.
 */
import type { AskUserExchange, ChatMessage, ChatState, SessionChat } from "../chat-state.js";
import { insertRequestShell, replyTurnAt, requestReplyIndex } from "./turn-reply.js";
import type { ChatSliceContext } from "./buffers.js";
import { parseAskAnswerMessage } from "@schlessera/brain-ui-sdk/tool-contracts";
import { deliveryFor } from "../../lib/answer-delivery/types.js";
import { currentAsk, sameAskKind } from "../../lib/ask-exchanges.js";
import { joinAskAnswers } from "../../lib/ask-answer-join.js";

/** The exchange has an outcome: answered (in any of the four shapes) or dismissed. */
export function isSettledExchange(exchange: AskUserExchange): boolean {
  return !!(exchange.answers || exchange.order || exchange.formAnswers || exchange.cancelled);
}

/** Show a question whose tool has not arrived yet, including across page
 * boundaries. A shell keeps it separate from an earlier turn's answer. */
export function drawAsk(rows: ChatMessage[], exchange: AskUserExchange): void {
  const at = exchange.turnId
    ? requestReplyIndex(rows, exchange.turnId, exchange.awaiting)
    : rows.findLastIndex((m) => m.role === "assistant");
  const row = rows[at];
  if (row) rows[at] = { ...row, askUserExchanges: [...(row.askUserExchanges ?? []), exchange] };
  else drawAskShell(rows, exchange);
}

/** Full history can end on this turn's prompt before its tool is published.
 * Keep the question after the prompt, never on a previous turn's answer. */
function drawAskShell(rows: ChatMessage[], exchange: AskUserExchange): void {
  insertRequestShell(rows, {
    // A prompt published after the card gives it a new timeline position.
    id: JSON.stringify([
      "ask-shell",
      rows.findLast((m) => m.role === "user")?.id,
      exchange.turnId,
      exchange.requestId,
    ]),
    role: "assistant",
    content: "",
    toolCalls: [],
    parts: [],
    isStreaming: false,
    timestamp: Date.now(),
    turnShell: true,
    // Its own turn: a later turn's failure or stop never claims this row.
    ...(exchange.turnId ? { turnId: exchange.turnId } : {}),
    askUserExchanges: [exchange],
  });
}

/**
 * Open an ask exchange: attached to the streaming assistant message, where the
 * transcript draws it, and held as the session's pending exchange. `ask_user`
 * and `ask_user_list` share the slot, so the composer, the suggestions row and
 * the tool-result cleanup treat either the same way.
 *
 * One request is one card (#910). The host re-delivers a pending request on
 * every reconnect and after `session_resume`, and history may already have
 * rebuilt it under the same id, so a request already in the buffer is
 * UPDATED, never appended again:
 *
 * - a settled card stays settled: a late or replayed request frame cannot
 *   revive an answered or dismissed question;
 * - a pending card keeps its payload and whatever the user is drafting in it,
 *   and learns its turn if it did not know it;
 * - a request claiming a different turn than the card already holds is a
 *   contradiction, not an update, and is ignored. The host's receipt is what
 *   decides which binding is real.
 */
function addExchange(
  chat: SessionChat,
  exchange: AskUserExchange,
  awaiting = false,
): Partial<Pick<SessionChat, "messages" | "askUser">> {
  // Only a new host confirmation can restore an awaiting draft. A saved
  // deferral by itself says nothing about whether an answer is still due.
  const prior =
    exchange.turnId && chat.replay
      ? chat.replay.base.messages
          .flatMap((m) => m.askUserExchanges ?? [])
          .findLast(
            (e) =>
              e.requestId === exchange.requestId &&
              e.turnId === exchange.turnId &&
              sameAskKind(e, exchange),
          )
      : null;
  const lastPrompt = chat.messages.findLastIndex((m) => m.role === "user");
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const message = chat.messages[i]!;
    const index =
      message.askUserExchanges?.findLastIndex(
        (e) => e.requestId === exchange.requestId && sameAskKind(e, exchange),
      ) ?? -1;
    if (index === -1) continue;
    const existing = message.askUserExchanges![index]!;
    // A previous use of the tool id in history is a different occurrence.
    // A live card that already learned its turn still rejects contradictions.
    const owner = replyTurnAt(chat.messages, i);
    if (exchange.turnId && existing.turnId !== exchange.turnId) {
      if (!existing.turnId && owner && owner !== exchange.turnId) continue;
      if (
        i < lastPrompt &&
        owner !== exchange.turnId &&
        (isSettledExchange(existing) || (existing.deferred && !awaiting))
      )
        continue;
    }
    if (isSettledExchange(existing)) return {};
    if (existing.turnId && exchange.turnId && existing.turnId !== exchange.turnId) return {};
    const merged: AskUserExchange =
      awaiting && prior?.awaiting && !isSettledExchange(prior)
        ? prior
        : existing.turnId || !exchange.turnId
          ? existing
          : { ...existing, turnId: exchange.turnId };
    const msgs = [...chat.messages];
    const exchanges = [...message.askUserExchanges!];
    exchanges[index] = merged;
    msgs[i] = { ...message, askUserExchanges: exchanges };
    const slot = chat.askUser;
    const askUser =
      !slot || slot.requestId === merged.requestId || isSettledExchange(slot) ? merged : slot;
    return { messages: msgs, askUser };
  }
  // Publishing just the prompt can replace the temporary answer at the
  // same index. Only the matching re-announcement can recover its draft.
  if (prior && isSettledExchange(prior)) {
    const messages = [...chat.messages];
    drawAsk(messages, prior);
    return { messages };
  }
  if (prior && (!prior.deferred || (awaiting && prior.awaiting))) exchange = prior;
  if (awaiting && !exchange.awaiting) exchange = { ...exchange, deferred: true, awaiting: true };
  // A new question ends the chat's earlier awaiting ones (#5691), as the host does.
  const msgs = chat.messages.map((m) => endAwaiting(m, exchange.turnId));
  if (exchange.turnId || chat.historyPage || msgs.at(-1)?.role === "assistant")
    drawAsk(msgs, exchange);
  else if (chat.historyConfirmed && msgs.at(-1)?.role === "user") drawAskShell(msgs, exchange);
  return { messages: msgs, askUser: exchange };
}

/** An awaiting exchange a later turn or ask ended: Send as message only (#3356, #5691). */
function endedAwaiting(exchange: AskUserExchange, keepTurnId?: string): AskUserExchange {
  if (!exchange.awaiting || isSettledExchange(exchange)) return exchange;
  if (keepTurnId !== undefined && exchange.turnId === keepTurnId) return exchange;
  const { awaiting: _a, ...rest } = exchange;
  return { ...rest, cancelled: true, terminal: true };
}

function endAwaiting(message: ChatMessage, keepTurnId?: string): ChatMessage {
  if (!message.askUserExchanges?.some((e) => e.awaiting)) return message;
  return {
    ...message,
    askUserExchanges: message.askUserExchanges.map((e) => endedAwaiting(e, keepTurnId)),
  };
}

type AskUserSliceSlice = Pick<
  ChatState,
  | "setAskUserRequest"
  | "setAskUserListRequest"
  | "setAskUserRankRequest"
  | "submitAskUserRankOrder"
  | "setAskUserFormRequest"
  | "submitAskUserFormAnswers"
  | "submitAskUserListAnswers"
  | "submitAskUserAnswers"
  | "cancelAskUser"
  | "reopenAskExchange"
  | "deliveries"
  | "setDelivery"
  | "clearAskUser"
  | "endTurnQuestions"
  | "deferAskExchange"
  | "endAwaitingQuestions"
  | "joinAskAnswers"
  | "answeredAwaiting"
  | "lateAnswerClosed"
  | "withdrawAskAnswerMessage"
>;

/** An exchange with its submitted answer, in any of the four shapes, taken off. */
function withoutAnswer(exchange: AskUserExchange): AskUserExchange {
  const {
    answers: _a,
    annotations: _n,
    notes: _o,
    order: _r,
    unchanged: _u,
    formAnswers: _f,
    visibleNodes: _v,
    typed: _t,
    answeredAt: _w,
    cancelled: _c,
    ...rest
  } = exchange;
  return rest;
}

/** The message `answeredAwaiting` adds for a late answer (#5691). */
const askAnswerMessageId = (requestId: string) => `ask-answer-${requestId}`;

/** A receipt draws an empty message until the host publishes its turn. */
export function replacesAskReceipt(saved: ChatMessage, local: ChatMessage): boolean {
  if (saved.source !== "ask_answer" || local.source !== "ask_answer") return false;
  const answer = parseAskAnswerMessage(saved.content);
  return !!answer && local.id === askAnswerMessageId(answer.requestId);
}

/**
 * A late answer's message in the transcript: the one its receipt drew, or the
 * one its turn's start placed instead (#6497).
 */
function isLateAnswerMessage(message: ChatMessage, requestId: string): boolean {
  if (message.id === askAnswerMessageId(requestId)) return true;
  return (
    message.role === "user" &&
    message.source === "ask_answer" &&
    parseAskAnswerMessage(message.content)?.requestId === requestId
  );
}

/** A previous use of the tool id can have its own answered turn. */
function withoutLateAnswer(chat: SessionChat, requestId: string) {
  const { at } = currentAsk(chat, requestId);
  return chat.messages.filter((m, i) => i <= at || !isLateAnswerMessage(m, requestId));
}

function updateExchange(
  chat: SessionChat,
  requestId: string,
  update: (e: AskUserExchange) => AskUserExchange,
) {
  const { at, exchange } = currentAsk(chat, requestId);
  const owner = chat.messages[at];
  const next = exchange ? update(exchange) : null;
  const messages =
    owner?.askUserExchanges && next && next !== exchange
      ? chat.messages.with(at, {
          ...owner,
          askUserExchanges: owner.askUserExchanges.map((e) => (e === exchange ? next : e)),
        })
      : chat.messages;
  return { messages, askUser: chat.askUser?.requestId === requestId ? next : chat.askUser };
}

export function createAskUserSlice(ctx: ChatSliceContext): AskUserSliceSlice {
  const { set, get, mutateBuffer } = ctx;
  return {
    setAskUserRequest: (key, requestId, questions, turnId, awaiting) =>
      mutateBuffer(key, (chat) =>
        addExchange(chat, { requestId, questions, ...(turnId ? { turnId } : {}) }, awaiting),
      ),

    setAskUserListRequest: (key, requestId, list, turnId, awaiting) =>
      mutateBuffer(key, (chat) =>
        addExchange(
          chat,
          { requestId, questions: [], list, ...(turnId ? { turnId } : {}) },
          awaiting,
        ),
      ),

    setAskUserRankRequest: (key, requestId, rank, turnId, awaiting) =>
      mutateBuffer(key, (chat) =>
        addExchange(
          chat,
          { requestId, questions: [], rank, ...(turnId ? { turnId } : {}) },
          awaiting,
        ),
      ),

    submitAskUserRankOrder: (key, requestId, order, unchanged) =>
      mutateBuffer(key, (chat) =>
        updateExchange(chat, requestId, (e) => ({
          ...e,
          order,
          unchanged,
          answeredAt: Date.now(),
        })),
      ),

    setAskUserFormRequest: (key, requestId, form, turnId, awaiting) =>
      mutateBuffer(key, (chat) =>
        addExchange(
          chat,
          { requestId, questions: [], form, ...(turnId ? { turnId } : {}) },
          awaiting,
        ),
      ),

    submitAskUserFormAnswers: (key, requestId, formAnswers, visibleNodes) =>
      mutateBuffer(key, (chat) =>
        updateExchange(chat, requestId, (e) => ({
          ...e,
          formAnswers,
          visibleNodes,
          answeredAt: Date.now(),
        })),
      ),

    submitAskUserListAnswers: (key, requestId, answers, notes) =>
      mutateBuffer(key, (chat) =>
        updateExchange(chat, requestId, (e) => ({
          ...e,
          answers,
          answeredAt: Date.now(),
          ...(notes && Object.keys(notes).length ? { notes } : {}),
        })),
      ),

    submitAskUserAnswers: (key, requestId, answers, annotations, typed) =>
      mutateBuffer(key, (chat) =>
        updateExchange(chat, requestId, (e) => ({
          ...e,
          answers,
          annotations,
          answeredAt: Date.now(),
          ...(typed ? { typed: true } : {}),
        })),
      ),

    cancelAskUser: (key, requestId) =>
      mutateBuffer(key, (chat) =>
        updateExchange(chat, requestId, (e) => ({ ...e, cancelled: true })),
      ),

    reopenAskExchange: (key, requestId) =>
      mutateBuffer(key, (chat) => {
        let reopened: AskUserExchange | null = null;
        const { messages } = updateExchange(chat, requestId, (e) => {
          reopened = withoutAnswer(e);
          return reopened;
        });
        return reopened ? { messages, askUser: reopened } : {};
      }),

    deliveries: {},
    setDelivery: (requestId, delivery) =>
      set((state) => {
        const deliveries = { ...state.deliveries };
        if (delivery) deliveries[requestId] = delivery;
        else delete deliveries[requestId];
        return { deliveries };
      }),

    clearAskUser: (key) => mutateBuffer(key, () => ({ askUser: null })),

    endTurnQuestions: (key, turnId, endedBy) =>
      mutateBuffer(key, (chat) => {
        const end = (exchange: AskUserExchange, owner?: string): AskUserExchange => {
          const turn = exchange.turnId ?? owner;
          if (
            turnId &&
            (!turn || (typeof turnId === "string" ? turn !== turnId : !turnId.has(turn)))
          )
            return exchange;
          // A deferred question outlives its turn (#5691).
          if (exchange.awaiting) return exchange;
          // A question this turn's earlier terminal frame already ended
          // learns why, when the host says so (#3356).
          if (exchange.terminal)
            return endedBy && exchange.endedBy !== endedBy ? { ...exchange, endedBy } : exchange;
          if (exchange.answers || exchange.order || exchange.formAnswers || exchange.cancelled)
            return exchange;
          return { ...exchange, cancelled: true, terminal: true, ...(endedBy ? { endedBy } : {}) };
        };
        return {
          messages: chat.messages.map((message, i) =>
            message.askUserExchanges
              ? {
                  ...message,
                  askUserExchanges: message.askUserExchanges.map((e) =>
                    end(e, replyTurnAt(chat.messages, i)),
                  ),
                }
              : message,
          ),
          askUser: chat.askUser ? end(chat.askUser) : null,
        };
      }),

    deferAskExchange: (key, requestId, fromHost, turnId) => {
      // The host accepted this device's late answer, and now says the question
      // awaits again: the answer was lost before its turn (#6497). Its card
      // takes an answer again; the receipt and the answer's message go.
      const state = get();
      const session = key === null ? state.draft : state.buffers[key];
      const turn = session && currentAsk(session, requestId).exchange?.turnId;
      if (turnId && turn && turn !== turnId) return;
      const delivery = deliveryFor(state.deliveries[requestId], key, turnId ?? turn);
      const lost = fromHost === true && delivery?.state === "answered";
      if (lost)
        set((state) => {
          const { [requestId]: _lost, ...deliveries } = state.deliveries;
          return { deliveries };
        });
      mutateBuffer(key, (chat) => {
        const defer = (e: AskUserExchange): AskUserExchange => {
          if (e.requestId !== requestId || e.awaiting) return e;
          if (!fromHost)
            return isSettledExchange(e) || e.terminal
              ? e
              : { ...e, deferred: true, awaiting: true };
          // The host re-sent it as awaiting: a card that history or a missed
          // frame drew as ended takes its answer again, unless answered here
          // and not lost.
          if (!lost && (e.answers || e.order || e.formAnswers)) return e;
          const { terminal: _t, endedBy: _b, cancelled: _c, ...rest } = lost ? withoutAnswer(e) : e;
          return { ...rest, deferred: true, awaiting: true };
        };
        // The host says it awaits: no answer to it is on its way, so a
        // message drawn for one (here, or for another device's answer whose
        // turn started and then failed) leaves too.
        const messages = fromHost ? withoutLateAnswer(chat, requestId) : chat.messages;
        return updateExchange({ ...chat, messages }, requestId, defer);
      });
    },

    joinAskAnswers: (key) =>
      mutateBuffer(key, (chat) => {
        const messages = joinAskAnswers(chat.messages);
        if (messages.every((m, i) => m === chat.messages[i])) return {};
        const slot = chat.askUser;
        if (!slot) return { messages };
        // A host-written late answer can arrive on the same page as its tool.
        return { messages, askUser: currentAsk({ ...chat, messages }, slot.requestId).exchange };
      }),

    answeredAwaiting: (key, requestId, turnId) =>
      mutateBuffer(key, (chat) => {
        let found = false;
        const answer = (e: AskUserExchange): AskUserExchange => {
          if (e.requestId !== requestId || !e.awaiting) return e;
          if (turnId && e.turnId && e.turnId !== turnId) return e;
          found = true;
          const { awaiting: _a, ...rest } = e;
          return rest;
        };
        const { messages, askUser } = updateExchange(chat, requestId, answer);
        if (!found) return {};
        // The host sends the answer as the chat's next message: drawn as that
        // message is replayed, so a reload reads the same.
        const note: ChatMessage = {
          id: askAnswerMessageId(requestId),
          role: "user",
          content: "",
          toolCalls: [],
          parts: [],
          isStreaming: false,
          timestamp: Date.now(),
          source: "ask_answer",
        };
        return { messages: [...messages, note], askUser };
      }),

    withdrawAskAnswerMessage: (key, requestId) =>
      mutateBuffer(key, (chat) => {
        const messages = withoutLateAnswer(chat, requestId);
        return messages.length === chat.messages.length ? {} : { messages };
      }),

    lateAnswerClosed: (key, requestId, submissionId, reason, turnId) => {
      const delivery = get().deliveries[requestId];
      const mine = delivery?.state === "answered" && delivery.submissionId === submissionId;
      // An end means no answer to it went through: a message another device
      // drew for this login's answer leaves too. Any other close may follow an
      // answer that did go through, so only this device's own is touched.
      if (!mine && reason !== "ended") return;
      if (mine)
        set((state) => ({
          deliveries: {
            ...state.deliveries,
            [requestId]: { ...delivery, state: "closed", reason, settledAt: Date.now() },
          },
        }));
      mutateBuffer(key, (chat) => {
        const turn = currentAsk(chat, requestId).exchange?.turnId;
        if (turnId && turn && turnId !== turn) return {};
        const messages = withoutLateAnswer(chat, requestId);
        return messages.length === chat.messages.length ? {} : { messages };
      });
    },

    endAwaitingQuestions: (key, keepTurnId) =>
      mutateBuffer(key, (chat) => {
        const messages = chat.messages.map((m) => endAwaiting(m, keepTurnId));
        const askUser = chat.askUser ? endedAwaiting(chat.askUser, keepTurnId) : null;
        // Nothing awaited: the chat is left exactly as it was.
        if (askUser === chat.askUser && messages.every((m, i) => m === chat.messages[i])) return {};
        return { messages, askUser };
      }),
  };
}
