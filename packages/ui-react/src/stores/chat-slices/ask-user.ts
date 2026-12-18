/**
 * Ask-user exchanges (#1361): question, list, rank and form cards, their
 * answers, dismissal and reopening, and the delivery state of each answer.
 */
import type { AskUserExchange, ChatMessage, ChatState, SessionChat } from "../chat-state.js";
import type { ChatSliceContext } from "./buffers.js";
import { parseAskAnswerMessage } from "@schlessera/brain-ui-sdk/tool-contracts";
import { joinAskAnswers } from "../../lib/ask-answer-join.js";

/** The exchange has an outcome: answered (in any of the four shapes) or dismissed. */
export function isSettledExchange(exchange: AskUserExchange): boolean {
  return !!(exchange.answers || exchange.order || exchange.formAnswers || exchange.cancelled);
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
): Partial<Pick<SessionChat, "messages" | "askUser">> {
  for (let i = chat.messages.length - 1; i >= 0; i--) {
    const message = chat.messages[i]!;
    const index =
      message.askUserExchanges?.findIndex((e) => e.requestId === exchange.requestId) ?? -1;
    if (index === -1) continue;
    const existing = message.askUserExchanges![index]!;
    if (isSettledExchange(existing)) return {};
    if (existing.turnId && exchange.turnId && existing.turnId !== exchange.turnId) return {};
    const merged: AskUserExchange =
      existing.turnId || !exchange.turnId ? existing : { ...existing, turnId: exchange.turnId };
    const msgs = [...chat.messages];
    const exchanges = [...message.askUserExchanges!];
    exchanges[index] = merged;
    msgs[i] = { ...message, askUserExchanges: exchanges };
    const slot = chat.askUser;
    const askUser =
      !slot || slot.requestId === merged.requestId || isSettledExchange(slot) ? merged : slot;
    return { messages: msgs, askUser };
  }
  // A new question ends the chat's earlier awaiting ones (#5691), as the host does.
  const msgs = chat.messages.map((m) => endAwaiting(m, exchange.turnId));
  const lastIdx = msgs.length - 1;
  const last = msgs[lastIdx];
  if (last?.role === "assistant") {
    msgs[lastIdx] = {
      ...last,
      askUserExchanges: [...(last.askUserExchanges ?? []), exchange],
    };
  }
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

export function createAskUserSlice(ctx: ChatSliceContext): AskUserSliceSlice {
  const { set, get, mutateBuffer } = ctx;
  return {
    setAskUserRequest: (key, requestId, questions, turnId) =>
      mutateBuffer(key, (chat) =>
        addExchange(chat, { requestId, questions, ...(turnId ? { turnId } : {}) }),
      ),

    setAskUserListRequest: (key, requestId, list, turnId) =>
      mutateBuffer(key, (chat) =>
        addExchange(chat, { requestId, questions: [], list, ...(turnId ? { turnId } : {}) }),
      ),

    setAskUserRankRequest: (key, requestId, rank, turnId) =>
      mutateBuffer(key, (chat) =>
        addExchange(chat, { requestId, questions: [], rank, ...(turnId ? { turnId } : {}) }),
      ),

    submitAskUserRankOrder: (key, requestId, order, unchanged) =>
      mutateBuffer(key, (chat) => {
        const answeredAt = Date.now();
        const update = (e: AskUserExchange): AskUserExchange =>
          e.requestId === requestId ? { ...e, order, unchanged, answeredAt } : e;
        const msgs = chat.messages.map((m) =>
          m.askUserExchanges?.some((e) => e.requestId === requestId)
            ? { ...m, askUserExchanges: m.askUserExchanges.map(update) }
            : m,
        );
        const askUser = chat.askUser?.requestId === requestId ? update(chat.askUser) : chat.askUser;
        return { messages: msgs, askUser };
      }),

    setAskUserFormRequest: (key, requestId, form, turnId) =>
      mutateBuffer(key, (chat) =>
        addExchange(chat, { requestId, questions: [], form, ...(turnId ? { turnId } : {}) }),
      ),

    submitAskUserFormAnswers: (key, requestId, formAnswers, visibleNodes) =>
      mutateBuffer(key, (chat) => {
        const answeredAt = Date.now();
        const update = (e: AskUserExchange): AskUserExchange =>
          e.requestId === requestId ? { ...e, formAnswers, visibleNodes, answeredAt } : e;
        const msgs = chat.messages.map((m) =>
          m.askUserExchanges?.some((e) => e.requestId === requestId)
            ? { ...m, askUserExchanges: m.askUserExchanges.map(update) }
            : m,
        );
        const askUser = chat.askUser?.requestId === requestId ? update(chat.askUser) : chat.askUser;
        return { messages: msgs, askUser };
      }),

    submitAskUserListAnswers: (key, requestId, answers, notes) =>
      mutateBuffer(key, (chat) => {
        const answeredAt = Date.now();
        const update = (e: AskUserExchange): AskUserExchange =>
          e.requestId === requestId
            ? {
                ...e,
                answers,
                answeredAt,
                ...(notes && Object.keys(notes).length ? { notes } : {}),
              }
            : e;
        const msgs = chat.messages.map((m) =>
          m.askUserExchanges?.some((e) => e.requestId === requestId)
            ? { ...m, askUserExchanges: m.askUserExchanges.map(update) }
            : m,
        );
        const askUser = chat.askUser?.requestId === requestId ? update(chat.askUser) : chat.askUser;
        return { messages: msgs, askUser };
      }),

    submitAskUserAnswers: (key, requestId, answers, annotations, typed) =>
      mutateBuffer(key, (chat) => {
        const answeredAt = Date.now();
        const update = (e: AskUserExchange): AskUserExchange =>
          e.requestId === requestId
            ? { ...e, answers, annotations, answeredAt, ...(typed ? { typed: true } : {}) }
            : e;
        const msgs = chat.messages.map((m) =>
          m.askUserExchanges?.some((e) => e.requestId === requestId)
            ? { ...m, askUserExchanges: m.askUserExchanges.map(update) }
            : m,
        );
        const askUser = chat.askUser?.requestId === requestId ? update(chat.askUser) : chat.askUser;
        return { messages: msgs, askUser };
      }),

    cancelAskUser: (key, requestId) =>
      mutateBuffer(key, (chat) => {
        const update = (e: AskUserExchange): AskUserExchange =>
          e.requestId === requestId ? { ...e, cancelled: true } : e;
        const msgs = chat.messages.map((m) =>
          m.askUserExchanges?.some((e) => e.requestId === requestId)
            ? { ...m, askUserExchanges: m.askUserExchanges.map(update) }
            : m,
        );
        const askUser = chat.askUser?.requestId === requestId ? update(chat.askUser) : chat.askUser;
        return { messages: msgs, askUser };
      }),

    reopenAskExchange: (key, requestId) =>
      mutateBuffer(key, (chat) => {
        let reopened: AskUserExchange | null = null;
        const msgs = chat.messages.map((m) => {
          if (!m.askUserExchanges?.some((e) => e.requestId === requestId)) return m;
          return {
            ...m,
            askUserExchanges: m.askUserExchanges.map((e) => {
              if (e.requestId !== requestId) return e;
              reopened = withoutAnswer(e);
              return reopened;
            }),
          };
        });
        return reopened ? { messages: msgs, askUser: reopened } : {};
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
        const end = (exchange: AskUserExchange): AskUserExchange => {
          if (turnId && exchange.turnId !== turnId) return exchange;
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
          messages: chat.messages.map((message) =>
            message.askUserExchanges
              ? { ...message, askUserExchanges: message.askUserExchanges.map(end) }
              : message,
          ),
          askUser: chat.askUser ? end(chat.askUser) : null,
        };
      }),

    deferAskExchange: (key, requestId, fromHost) => {
      // The host accepted this device's late answer, and now says the question
      // awaits again: the answer was lost before its turn (#6497). Its card
      // takes an answer again; the receipt and the answer's message go.
      const lost = fromHost === true && get().deliveries[requestId]?.state === "answered";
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
        const messages = fromHost
          ? chat.messages.filter((m) => !isLateAnswerMessage(m, requestId))
          : chat.messages;
        return {
          messages: messages.map((m) =>
            m.askUserExchanges?.some((e) => e.requestId === requestId)
              ? { ...m, askUserExchanges: m.askUserExchanges.map(defer) }
              : m,
          ),
          askUser: chat.askUser ? defer(chat.askUser) : null,
        };
      });
    },

    joinAskAnswers: (key) =>
      mutateBuffer(key, (chat) => {
        const messages = joinAskAnswers(chat.messages);
        return messages.some((m, i) => m !== chat.messages[i]) ? { messages } : {};
      }),

    answeredAwaiting: (key, requestId) =>
      mutateBuffer(key, (chat) => {
        let found = false;
        const answer = (e: AskUserExchange): AskUserExchange => {
          if (e.requestId !== requestId || !e.awaiting) return e;
          found = true;
          const { awaiting: _a, ...rest } = e;
          return rest;
        };
        const messages = chat.messages.map((m) =>
          m.askUserExchanges?.some((e) => e.requestId === requestId && e.awaiting)
            ? { ...m, askUserExchanges: m.askUserExchanges.map(answer) }
            : m,
        );
        if (!found) return {};
        // The host sends the answer as the chat's next message: drawn as that
        // message is replayed, so a reload reads the same.
        messages.push({
          id: askAnswerMessageId(requestId),
          role: "user",
          content: "",
          toolCalls: [],
          parts: [],
          isStreaming: false,
          timestamp: Date.now(),
          source: "ask_answer",
        });
        return { messages, askUser: chat.askUser ? answer(chat.askUser) : null };
      }),

    withdrawAskAnswerMessage: (key, requestId) =>
      mutateBuffer(key, (chat) => {
        const messages = chat.messages.filter((m) => !isLateAnswerMessage(m, requestId));
        return messages.length === chat.messages.length ? {} : { messages };
      }),

    lateAnswerClosed: (key, requestId, submissionId, reason) => {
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
        const messages = chat.messages.filter((m) => !isLateAnswerMessage(m, requestId));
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
