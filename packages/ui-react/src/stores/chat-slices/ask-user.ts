/**
 * Ask-user exchanges (#1361): question, list, rank and form cards, their
 * answers, dismissal and reopening, and the delivery state of each answer.
 */
import type {
  AskUserExchange,
  ChatKey,
  ChatMessage,
  ChatState,
  SessionChat,
} from "../chat-state.js";
import {
  insertRequestShell,
  settleOlderReply,
  raiseEndedQuestions,
  replyTurnAt,
  requestReplyIndex,
  supersededRow,
} from "./turn-reply.js";
import type { ChatSliceContext } from "./buffers.js";
import { placeAsk, takeLaterCall } from "./buffers.js";
import { parseAskAnswerMessage } from "@schlessera/brain-ui-sdk/tool-contracts";
import { deliveryFor, deliveryKey, withDelivery } from "../../lib/answer-delivery/types.js";
import {
  currentAsk,
  draftOwner,
  keepAskDraft,
  sameAskKind,
  sameQuestion,
} from "../../lib/ask-exchanges.js";
import { askDuplicateRefused, askWasDismissed, receivedAskResult } from "../../lib/ask-history.js";
import { joinAskAnswers } from "../../lib/ask-answer-join.js";

/** The exchange has an outcome: answered (in any of the four shapes) or dismissed. */
export function isSettledExchange(exchange: AskUserExchange): boolean {
  return !!(exchange.answers || exchange.order || exchange.formAnswers || exchange.cancelled);
}

/** An idle greeting closes the questions a page still shows, before the host
 * says which one it waits for. Such a close is no outcome of the question. */
export function closedUnheard(e: AskUserExchange): boolean {
  return !!e.terminal && !e.endedBy;
}

/** The question before such a close. */
function openUnheard(e: AskUserExchange): AskUserExchange {
  if (!closedUnheard(e)) return e;
  const { cancelled: _c, terminal: _t, ...open } = e;
  return keepAskDraft(e, open);
}

/** Show a question whose tool has not arrived yet, including across page
 * boundaries. A shell keeps it separate from an earlier turn's answer. */
export function drawAsk(
  rows: ChatMessage[],
  exchange: AskUserExchange,
  runningTurn?: string,
  unsure = false,
): void {
  const last = rows.findLastIndex((m) => m.role === "assistant");
  // An awaiting question outlives its turn, unless the host says that it runs.
  const past = exchange.awaiting && exchange.turnId !== runningTurn;
  let at = exchange.turnId ? requestReplyIndex(rows, exchange.turnId, past) : last;
  // Its call can already stand on a saved step that does not name its turn.
  if (at === -1 && last > rows.findLastIndex((m) => m.role === "user")) {
    const step = rows[last]!;
    const asked = step.toolCalls.some((t) => t.id === exchange.requestId && t.output === undefined);
    if (asked && !step.turnId && !step.streamTurnId) at = last;
  }
  const row = rows[at];
  if (row) rows[at] = { ...row, askUserExchanges: [...(row.askUserExchanges ?? []), exchange] };
  else drawAskShell(rows, exchange, unsure);
}

/** Full history can end on this turn's prompt before its tool is published.
 * Keep the question after the prompt, never on a previous turn's answer. */
function drawAskShell(rows: ChatMessage[], exchange: AskUserExchange, unsure = false): void {
  const shell: ChatMessage = {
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
  };
  // The host marks a question whose turn ended as awaiting. Any other one
  // holds its turn open.
  insertRequestShell(rows, shell, !exchange.awaiting, unsure);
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
 *   revive an answered or dismissed question. Only a dismissal the host
 *   refused is taken back first (`reopenRefused`);
 * - a pending card keeps its payload and whatever the user is drafting in it,
 *   and learns its turn if it did not know it;
 * - a request claiming a different turn than a live card already holds is a
 *   contradiction, not an update, and is ignored. The host's receipt is what
 *   decides which binding is real;
 * - a card history saved for another turn, or one that asked something else,
 *   is an earlier use of the id. It stays, without an editor.
 */
function addExchange(
  chat: SessionChat,
  exchange: AskUserExchange,
  awaiting = false,
  runningTurn?: string,
): Partial<Pick<SessionChat, "messages" | "askUser">> {
  // Only a new host confirmation can restore an awaiting draft. A saved
  // deferral by itself says nothing about whether an answer is still due.
  const prior = priorAsk(chat, exchange);
  const lastPrompt = chat.messages.findLastIndex((m) => m.role === "user");
  const messages = [...chat.messages];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    const index =
      message.askUserExchanges?.findLastIndex(
        (e) => e.requestId === exchange.requestId && sameAskKind(e, exchange),
      ) ?? -1;
    if (index === -1) continue;
    const drawn = message.askUserExchanges![index]!;
    // A previous use of the tool id in history is a different occurrence.
    // A live card that already learned its turn still rejects contradictions.
    const owner = drawn.turnId ?? replyTurnAt(chat.messages, i);
    // A card drawn from history learns with its request that it is open.
    const existing = openUnheard(drawn);
    if (exchange.turnId && existing.turnId !== exchange.turnId) {
      if (
        owner &&
        owner !== exchange.turnId &&
        (!existing.turnId || message.fromHistory || isSettledExchange(existing))
      )
        continue;
      // Its prompt may not be saved yet, so an earlier reply can still end
      // the transcript. A call that finished or asked something else is that
      // reply's: the host only asks again while a question is pending.
      if (
        !owner &&
        (isSettledExchange(existing) ||
          (existing.terminal && !awaiting) ||
          !sameQuestion(existing, exchange))
      )
        continue;
      // Only a deferred question may cross a later prompt. An unanswered
      // tool on an earlier unnamed step cannot supply the new payload.
      if (i < lastPrompt && owner !== exchange.turnId && (!awaiting || isSettledExchange(existing)))
        continue;
    }
    if (isSettledExchange(existing)) return {};
    if (existing.turnId && exchange.turnId && existing.turnId !== exchange.turnId) return {};
    const learns = !existing.turnId && !!exchange.turnId;
    // A replay cut before this request left its draft or outcome behind.
    const restored =
      prior &&
      (awaiting && prior.awaiting ? true : learns && (isSettledExchange(prior) || !prior.deferred));
    let merged: AskUserExchange = existing;
    if (restored) merged = prior;
    else if (learns) {
      merged = { ...existing, turnId: exchange.turnId };
      if (prior) keepAskDraft(prior, merged);
    }
    const exchanges = [...message.askUserExchanges!];
    exchanges[index] = merged;
    messages[i] = { ...message, askUserExchanges: exchanges };
    retireOthers(messages, merged);
    if (isSettledExchange(merged)) return { messages };
    return { messages, askUser: slotFor(chat.askUser, merged, awaiting) };
  }
  // Publishing just the prompt can replace the temporary answer at the
  // same index. Only the matching re-announcement can recover its draft.
  if (prior && isSettledExchange(prior)) {
    drawAsk(messages, prior);
    retireOthers(messages, prior);
    return { messages };
  }
  if (prior && (!prior.deferred || (awaiting && prior.awaiting))) exchange = prior;
  if (awaiting && !exchange.awaiting)
    exchange = keepAskDraft(exchange, { ...exchange, deferred: true, awaiting: true });
  // A new question ends the chat's earlier awaiting ones (#5691), as the host does.
  const ended = messages.map((m) => endAwaiting(m, exchange.turnId));
  const msgs =
    exchange.turnId && !exchange.awaiting ? [...settleOlderReply(ended, exchange.turnId)] : ended;
  if (exchange.turnId || chat.historyPage || msgs.at(-1)?.role === "assistant")
    // The host names the running turn only if one chat runs.
    drawAsk(msgs, exchange, runningTurn, exchange.awaiting && !runningTurn);
  else if (chat.historyConfirmed && msgs.at(-1)?.role === "user") drawAskShell(msgs, exchange);
  retireOthers(msgs, exchange);
  const held = msgs.findLastIndex((m) => m.askUserExchanges?.includes(exchange));
  const call = exchange.turnId && held !== -1 ? takeLaterCall(msgs, exchange.requestId) : undefined;
  if (call) {
    const row = msgs[held]!;
    const toolCalls = [...row.toolCalls, call];
    const part = { kind: "tool" as const, toolIndex: row.toolCalls.length };
    msgs[held] = { ...row, toolCalls, parts: [...row.parts, part] };
  }
  // Text can have come since the page first drew a question it draws again.
  const at = prior ? -1 : msgs.findLastIndex((m) => m.askUserExchanges?.includes(exchange));
  if (at !== -1) msgs[at] = placeAsk(msgs[at]!, exchange.requestId);
  return { messages: msgs, askUser: slotFor(chat.askUser, exchange, awaiting) };
}

/**
 * The chat with `asked` open again after the host refused its dismissal
 * (#3136), and the cards it opened. Null when it holds no such card: one whose
 * dismissal was refused, of the same turn, with no answer or result. The copies
 * a replay keeps open with it, so that none of them dismisses the card again.
 */
function reopenRefused(
  chat: SessionChat,
  asked: AskUserExchange,
  refused: (e: AskUserExchange) => boolean,
  awaiting = false,
): { chat: SessionChat; cards: AskUserExchange[] } | null {
  const { requestId, turnId } = asked;
  if (!turnId) return null;
  const opened = new Map<AskUserExchange, AskUserExchange>();
  const dismissed = (e: AskUserExchange) =>
    e.requestId === requestId &&
    e.turnId === turnId &&
    sameAskKind(e, asked) &&
    !!e.cancelled &&
    !e.terminal &&
    !e.failed &&
    !isSettledExchange({ ...e, cancelled: undefined });
  const open = (e: AskUserExchange): AskUserExchange => {
    if (!dismissed(e)) return e;
    const { cancelled: _c, ...rest } = e;
    const next = opened.get(e) ?? keepAskDraft(e, rest);
    opened.set(e, next);
    return next;
  };
  const reopen = (rows: ChatMessage[]) =>
    rows.map((m) =>
      m.askUserExchanges?.some(dismissed)
        ? { ...m, askUserExchanges: m.askUserExchanges.map(open) }
        : m,
    );
  // A call with a result is over. Only a deferred question waits after its result.
  const over = (m: ChatMessage) =>
    m.askUserExchanges?.some(dismissed) &&
    m.toolCalls.some((t) => t.id === requestId && (t.output !== undefined || t.outputCut));
  if (!awaiting && chat.messages.some(over)) return null;
  const { replay, carried } = chat;
  const next: SessionChat = {
    ...chat,
    messages: reopen(chat.messages),
    ...(replay
      ? { replay: { ...replay, base: { ...replay.base, messages: reopen(replay.base.messages) } } }
      : {}),
    ...(carried ? { carried: { ...carried, asks: carried.asks.map(open) } } : {}),
  };
  const cards = [...opened.keys()];
  return cards.some(refused) ? { chat: next, cards } : null;
}

/** Every copy of a question that any chat of this page holds. */
function copiesOf(state: ChatState, requestId: string): AskUserExchange[] {
  const { draft, detachedDrafts, buffers } = state;
  const chats = [draft, ...Object.values(detachedDrafts), ...Object.values(buffers)];
  const rows = chats.flatMap((c) => [...(c?.messages ?? []), ...(c?.replay?.base.messages ?? [])]);
  const asks = rows.flatMap((m) => m.askUserExchanges ?? []);
  const carried = chats.flatMap((c) => c?.carried?.asks ?? []);
  return [...asks, ...carried].filter((e) => e.requestId === requestId);
}

/** The question the composer answers. One the host asks takes the place of an
 * older one, on whichever row its card is. One that only awaits its answer, sent
 * again after a reconnect, does not take the place of a question still open (#6925). */
function slotFor(
  slot: AskUserExchange | null,
  asked: AskUserExchange,
  awaiting: boolean,
): AskUserExchange {
  const keeps = awaiting && slot && !isSettledExchange(slot);
  return keeps ? slot : asked;
}

/** The same request as this page held it before the history that replaced it,
 * including a replay a disconnect cut before the request came again. */
function priorAsk(chat: SessionChat, exchange: AskUserExchange): AskUserExchange | undefined {
  if (!exchange.turnId) return undefined;
  const same = (e: AskUserExchange) =>
    e.requestId === exchange.requestId && e.turnId === exchange.turnId && sameAskKind(e, exchange);
  const prior =
    chat.replay?.base.messages.flatMap((m) => m.askUserExchanges ?? []).findLast(same) ??
    chat.carried?.asks.find(same);
  return prior && openUnheard(prior);
}

/** Only one occurrence of an id can be pending at the host. An unanswered
 * earlier one must not submit through the new question's controls. */
function retireOthers(rows: ChatMessage[], current: AskUserExchange): void {
  if (!current.turnId) return;
  const stale = (e: AskUserExchange) =>
    e !== current && e.requestId === current.requestId && !isSettledExchange(e);
  for (const [i, row] of rows.entries()) {
    if (!row.askUserExchanges?.some(stale)) continue;
    rows[i] = {
      ...row,
      askUserExchanges: row.askUserExchanges.map((e) => {
        if (!stale(e)) return e;
        const { awaiting: _a, ...rest } = e;
        return keepAskDraft(e, { ...rest, cancelled: true, terminal: true });
      }),
    };
  }
}

/** An awaiting exchange a later turn or ask ended: Send as message only (#3356, #5691). */
function endedAwaiting(exchange: AskUserExchange, keepTurnId?: string): AskUserExchange {
  if (!exchange.awaiting || isSettledExchange(exchange)) return exchange;
  if (keepTurnId !== undefined && exchange.turnId === keepTurnId) return exchange;
  const { awaiting: _a, ...rest } = exchange;
  return keepAskDraft(exchange, { ...rest, cancelled: true, terminal: true });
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
  | "dismissalRefused"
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

/** A tool result can be another client's answer or dismissal. It is not a
 * delivery receipt. Keep any local submission, including its typed flag. */
export function settleReceivedAsk(
  chat: SessionChat,
  requestId: string,
  output: string,
  turnId?: string,
  isError = false,
) {
  const current = currentAsk(chat, requestId);
  const card = current.exchange;
  if (
    !card ||
    card.awaiting ||
    card.terminal ||
    isSettledExchange(card) ||
    (turnId &&
      (current.turnId
        ? current.turnId !== turnId
        : supersededRow(chat.messages, current.at, requestId, turnId)))
  )
    return {};
  if (isError) {
    // The refusal of a second call with this id says nothing about the first.
    if (askDuplicateRefused(output)) return {};
    return updateExchange(chat, requestId, (e) =>
      keepAskDraft(e, {
        ...e,
        cancelled: true,
        ...(askWasDismissed(output) ? {} : { failed: true as const }),
      }),
    );
  }
  const result = receivedAskResult(card, output);
  if (!result.answers && !result.order && !result.formAnswers) return {};
  return updateExchange(chat, requestId, () => result);
}

export function createAskUserSlice(ctx: ChatSliceContext): AskUserSliceSlice {
  const { set, get, mutateBuffer } = ctx;
  /**
   * The cards this page dismissed, by their draft's identity (#3136). A refusal
   * names only the request, and an id can be used again in another chat or turn.
   */
  const dismissals = new WeakMap<AskUserExchange, "sent" | "refused">();
  const dismissal = (e: AskUserExchange) => dismissals.get(draftOwner(e));
  /** A request frame. The first one after a refused dismissal opens its card. */
  const ask = (
    key: ChatKey,
    exchange: AskUserExchange,
    awaiting?: boolean,
    runningTurn?: string,
  ): void => {
    let reopened: AskUserExchange[] = [];
    mutateBuffer(key, (chat) => {
      const open = reopenRefused(chat, exchange, (e) => dismissal(e) === "refused", awaiting);
      if (!open) return addExchange(chat, exchange, awaiting, runningTurn);
      const drawn = addExchange(open.chat, exchange, awaiting, runningTurn);
      if (!drawn.messages) return {};
      reopened = open.cards;
      return { replay: open.chat.replay, carried: open.chat.carried, ...drawn };
    });
    for (const card of reopened) dismissals.delete(draftOwner(card));
  };
  return {
    setAskUserRequest: (key, requestId, questions, turnId, awaiting, runningTurn) =>
      ask(key, { requestId, questions, ...(turnId ? { turnId } : {}) }, awaiting, runningTurn),

    setAskUserListRequest: (key, requestId, list, turnId, awaiting, runningTurn) =>
      ask(
        key,
        { requestId, questions: [], list, ...(turnId ? { turnId } : {}) },
        awaiting,
        runningTurn,
      ),

    setAskUserRankRequest: (key, requestId, rank, turnId, awaiting, runningTurn) =>
      ask(
        key,
        { requestId, questions: [], rank, ...(turnId ? { turnId } : {}) },
        awaiting,
        runningTurn,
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

    setAskUserFormRequest: (key, requestId, form, turnId, awaiting, runningTurn) =>
      ask(
        key,
        { requestId, questions: [], form, ...(turnId ? { turnId } : {}) },
        awaiting,
        runningTurn,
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

    cancelAskUser: (key, requestId) => {
      // One question per id can wait at the host, so a later refusal is this one's.
      for (const e of copiesOf(get(), requestId))
        if (dismissal(e) === "sent") dismissals.delete(draftOwner(e));
      // The host can refuse it (#3136): the card keeps what was chosen in it.
      mutateBuffer(key, (chat) =>
        updateExchange(chat, requestId, (e) => {
          dismissals.set(draftOwner(e), "sent");
          return keepAskDraft(e, { ...e, cancelled: true });
        }),
      );
    },

    dismissalRefused: (requestId) => {
      for (const e of copiesOf(get(), requestId))
        if (dismissal(e) === "sent") dismissals.set(draftOwner(e), "refused");
    },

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
        if (delivery) return { deliveries: withDelivery(state.deliveries, requestId, delivery) };
        const { [requestId]: _removed, ...deliveries } = state.deliveries;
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
          if (isSettledExchange(exchange) && !exchange.failed) return exchange;
          const { failed: _f, ...open } = exchange;
          return keepAskDraft(exchange, {
            ...open,
            cancelled: true,
            terminal: true,
            ...(endedBy ? { endedBy } : {}),
          });
        };
        const close = (rows: ChatMessage[]) =>
          rows.map((message, i) =>
            message.askUserExchanges
              ? {
                  ...message,
                  askUserExchanges: message.askUserExchanges.map((e) =>
                    end(e, replyTurnAt(rows, i)),
                  ),
                }
              : message,
          );
        // A shorter replay is drawn a second time when the host confirms
        // its boundary. Its saved prefix must carry the same terminal facts.
        return {
          messages: close(chat.messages),
          ...(chat.replay && !chat.replay.requests
            ? { replay: { ...chat.replay, received: close(chat.replay.received) } }
            : {}),
          askUser: chat.askUser ? end(chat.askUser) : null,
        };
      }),

    deferAskExchange: (key, requestId, fromHost, turnId) => {
      // The host accepted this device's late answer, and now says the question
      // awaits again: the answer was lost before its turn (#6497). Its card
      // takes an answer again; the receipt and the answer's message go.
      const state = get();
      const session = key === null ? state.draft : state.buffers[key];
      const turn = session && currentAsk(session, requestId).turnId;
      if (turnId && turn && turn !== turnId) return;
      const delivery = deliveryFor(state.deliveries, {
        requestId,
        sessionId: key,
        turnId: turnId ?? turn,
      });
      const lost = fromHost === true && delivery?.state === "answered";
      if (lost) state.setDelivery(deliveryKey(state.deliveries, delivery), null);
      mutateBuffer(key, (chat) => {
        const defer = (e: AskUserExchange): AskUserExchange => {
          if (e.requestId !== requestId || e.awaiting) return e;
          if (!fromHost)
            return isSettledExchange(e) || e.terminal
              ? e
              : keepAskDraft(e, { ...e, deferred: true, awaiting: true });
          // The host re-sent it as awaiting: a card that history or a missed
          // frame drew as ended takes its answer again, unless answered here
          // and not lost.
          if (!lost && (e.answers || e.order || e.formAnswers || (e.cancelled && !e.terminal)))
            return e;
          const { terminal: _t, endedBy: _b, cancelled: _c, ...rest } = lost ? withoutAnswer(e) : e;
          return keepAskDraft(e, { ...rest, deferred: true, awaiting: true });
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
        const owner = currentAsk(chat, requestId).turnId;
        if (turnId && owner && turnId !== owner) return {};
        let found = false;
        const answer = (e: AskUserExchange): AskUserExchange => {
          if (e.requestId !== requestId || !e.awaiting) return e;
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
      const delivery = deliveryFor(get().deliveries, { requestId, sessionId: key, turnId });
      const mine = delivery?.state === "answered" && delivery.submissionId === submissionId;
      // An end means no answer to it went through: a message another device
      // drew for this login's answer leaves too. Any other close may follow an
      // answer that did go through, so only this device's own is touched.
      if (!mine && reason !== "ended") return;
      if (mine)
        get().setDelivery(requestId, {
          ...delivery,
          state: "closed",
          reason,
          settledAt: Date.now(),
        });
      mutateBuffer(key, (chat) => {
        const turn = currentAsk(chat, requestId).turnId;
        if (turnId && turn && turnId !== turn) return {};
        const messages = withoutLateAnswer(chat, requestId);
        return messages.length === chat.messages.length ? {} : { messages };
      });
    },

    endAwaitingQuestions: (key, keepTurnId) =>
      mutateBuffer(key, (chat) => {
        const ended = chat.messages.map((m) => endAwaiting(m, keepTurnId));
        const messages = keepTurnId ? raiseEndedQuestions(ended, keepTurnId) : ended;
        const askUser = chat.askUser ? endedAwaiting(chat.askUser, keepTurnId) : null;
        // Nothing awaited: the chat is left exactly as it was.
        if (askUser === chat.askUser && messages.every((m, i) => m === chat.messages[i])) return {};
        return { messages, askUser };
      }),
  };
}
