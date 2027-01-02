/**
 * The buffers every chat slice writes through (#1361): the buffer
 * constructor, the shared mutators, the buffer bound and the attachment
 * preview URLs a dropped message releases.
 */
import { isCutNotice } from "../../lib/cut-notice.js";
import {
  drawnTurnOf,
  replyTurnAt,
  requestReplyIndex,
  supersededRow,
  withCalls,
} from "./turn-reply.js";
import type { StoreApi } from "zustand/vanilla";
import type {
  ChatKey,
  ChatMessage,
  ChatState,
  MessagePart,
  SessionChat,
  ToolCall,
} from "../chat-state.js";

type ChatSet = StoreApi<ChatState>["setState"];
type ChatGet = StoreApi<ChatState>["getState"];

/** What every slice of one chat store shares. */
export interface ChatSliceContext {
  set: ChatSet;
  get: ChatGet;
  /** A new message id, unique within this store. */
  nextId(): string;
  mutateBuffer(
    key: ChatKey,
    fn: (chat: SessionChat) => Partial<SessionChat>,
    createIfMissing?: boolean,
  ): void;
  replaceMessage(chat: SessionChat, index: number, message: ChatMessage): ChatMessage[];
  mutateToolHolder(
    key: ChatKey,
    toolUseId: string,
    fn: (msg: ChatMessage) => ChatMessage,
    turnId?: string,
    turnOf?: (call: ToolCall) => string | undefined,
  ): void;
  mutateLastAssistant(
    key: ChatKey,
    fn: (msg: ChatMessage) => ChatMessage,
    extra?: (chat: SessionChat) => Partial<SessionChat>,
    turnId?: string,
  ): void;
}

/** Retained transcript buffers beyond the active one (LRU-evicted). */
const MAX_BUFFERS = 8;

export function emptyChat(): SessionChat {
  return { messages: [], isStreaming: false, askUser: null, lastTouched: Date.now() };
}

/**
 * A page that missed a turn's end draws the next turn's frames on the same row.
 * `later` is where they start in this part, so that history can part the two
 * turns. `asked` are the questions drawn without their call, and how much of
 * this part was drawn before each: that text is saved above the call. Drawing
 * ignores both, and they are never sent.
 */
type DrawnPart = MessagePart & { later?: number; asked?: { id: string; at: number }[] };

export const askedIn = (part: MessagePart) => (part as DrawnPart).asked ?? [];

/** The row with the place of a question it has just been given. A call has a
 * place of its own. */
export function placeAsk(row: ChatMessage, id: string): ChatMessage {
  const last = row.parts.at(-1);
  if (!last || last.kind === "tool") return row;
  const part: DrawnPart = { ...last, asked: [...askedIn(last), { id, at: last.text.length }] };
  return { ...row, parts: row.parts.with(-1, part) };
}

export const laterFrom = (part: MessagePart): number | undefined => (part as DrawnPart).later;

/** The part, with the mark that a later turn's frames start at `later` in it. */
export function markLater<P extends MessagePart>(part: P, later: number | undefined): P {
  return later === undefined ? part : { ...part, later };
}

/** Whether `turnId` is another turn than the one the row is drawn for. */
export function isLaterTurn(row: ChatMessage, turnId: string | undefined): boolean {
  const own = drawnTurnOf(row);
  return !!turnId && !!own && own !== turnId;
}

/** The turn of a call drawn on an earlier turn's reply. Never sent, as `later`. */
type DrawnCall = ToolCall & { laterTurn?: string };

export const laterTurnOf = (call: ToolCall): string | undefined => (call as DrawnCall).laterTurn;

/** The call, with the later turn it belongs to. */
export function markLaterCall(call: ToolCall, laterTurn: string | undefined): ToolCall {
  const drawn: DrawnCall = { ...call, laterTurn };
  return laterTurn === undefined ? call : drawn;
}

/**
 * The page can miss that a turn ended, and draw a later turn's call on its
 * reply. The request for that call names its turn, so the call comes off the
 * reply, for the row that shows the request.
 */
export function takeLaterCall(rows: ChatMessage[], callId: string): ToolCall | undefined {
  const later = (m: ChatMessage) =>
    m.parts.flatMap((p) =>
      p.kind === "tool" && laterFrom(p) === 0 ? [m.toolCalls[p.toolIndex]!] : [],
    );
  const own = (m: ChatMessage) => later(m).find((t) => t.id === callId);
  const at = rows.findLastIndex(own);
  if (at === -1) return undefined;
  const row = rows[at]!;
  const call = own(row)!;
  rows[at] = withCalls(
    row,
    row.toolCalls.filter((t) => t !== call),
  );
  return call;
}

/** The part of a text from `start` to `end`. A mark keeps its place. */
export function cutText<P extends Exclude<MessagePart, { kind: "tool" }>>(
  part: P,
  start: number,
  end = part.text.length,
): P {
  const { later, asked, ...rest } = part as P & DrawnPart;
  const text = part.text.slice(start, end);
  const places = asked?.flatMap(({ id, at }) =>
    at > start && at <= end ? [{ id, at: at - start }] : [],
  );
  const from = later === undefined || later >= end ? undefined : Math.max(later - start, 0);
  const cut = { ...rest, text, ...(places?.length ? { asked: places } : {}) };
  return markLater(cut as unknown as P, from);
}

/** Append text to the last part if it has the same kind, else start a new part. */
export function appendPart(
  parts: MessagePart[],
  kind: "thinking" | "text",
  text: string,
  later = false,
): MessagePart[] {
  const last = parts[parts.length - 1];
  if (last && last.kind === kind && !isCutNotice(last)) {
    const from = laterFrom(last) ?? (later ? last.text.length : undefined);
    return [...parts.slice(0, -1), markLater({ ...last, text: last.text + text }, from)];
  }
  return [...parts, markLater({ kind, text }, later ? 0 : undefined)];
}

/** The message with no retry notice: the turn moved on, or ended. */
export function withoutRetry(message: ChatMessage): ChatMessage {
  if (!message.retry) return message;
  const { retry: _retry, ...rest } = message;
  return rest;
}

/** Free object URLs held by live message previews before dropping them. */
export function revokeAttachmentUrls(messages: ChatMessage[], retained: ChatMessage[] = []) {
  const kept = new Set(retained.flatMap((m) => (m.attachments ?? []).map((a) => a.previewUrl)));
  for (const m of messages) {
    for (const a of m.attachments ?? []) {
      if (a.previewUrl.startsWith("blob:") && !kept.has(a.previewUrl))
        URL.revokeObjectURL(a.previewUrl);
    }
  }
}

/** Evict least-recently-touched non-active buffers beyond MAX_BUFFERS. */
export function evictStale(
  buffers: Record<string, SessionChat>,
  activeSessionId: string | null,
): Record<string, SessionChat> {
  const ids = Object.keys(buffers);
  if (ids.length <= MAX_BUFFERS) return buffers;
  const evictable = ids
    .filter((id) => id !== activeSessionId && !buffers[id].isStreaming)
    .sort((a, b) => buffers[a].lastTouched - buffers[b].lastTouched);
  const next = { ...buffers };
  for (const id of evictable.slice(0, ids.length - MAX_BUFFERS)) {
    revokeAttachmentUrls(next[id].messages);
    delete next[id];
  }
  return next;
}

/** Retry and replay can give several assistant messages the same turn. */
export function lastAssistantIndices(messages: ChatMessage[]): Map<string, number> {
  const last = new Map<string, number>();
  messages.forEach((message, index) => {
    const id = message.turnId ?? message.streamTurnId;
    if (message.role === "assistant" && id) last.set(id, index);
  });
  return last;
}

/** The shared buffer mutators of one store, over its `set`. */
export function createChatSliceContext(set: ChatSet, get: ChatGet): ChatSliceContext {
  // Only a checked (messages, journals) pair can skip the pass. Replay can
  // replace either directly, bypassing mutateBuffer, even before a no-op.
  const stamped = new WeakMap<ChatMessage[], NonNullable<SessionChat["journals"]>>();
  function replaceMessage(chat: SessionChat, index: number, message: ChatMessage) {
    const previous = chat.messages[index]!;
    const messages = [...chat.messages];
    messages[index] = message;
    if (
      chat.journals &&
      stamped.get(chat.messages) === chat.journals &&
      previous.role === message.role &&
      previous.journal === message.journal &&
      (previous.turnId ?? previous.streamTurnId) === (message.turnId ?? message.streamTurnId)
    ) {
      stamped.set(messages, chat.journals);
    }
    return messages;
  }

  let messageCounter = 0;
  function nextId() {
    return `msg-${++messageCounter}-${Date.now()}`;
  }

  /**
   * Immutably update one buffer. Draft mutations (key null) create the draft
   * on demand; session mutations require an existing buffer — a frame for an
   * evicted/never-opened session must not materialize a partial transcript
   * (the view heals via session_resume instead).
   */
  function mutateBuffer(
    key: ChatKey,
    fn: (chat: SessionChat) => Partial<SessionChat>,
    createIfMissing = false,
  ): void {
    // The updated buffer, or null when the call changes nothing: then the
    // store is left as it is and nobody is notified (#4739). A journal
    // restamp still owed is a change.
    function updated(chat: SessionChat): SessionChat | null {
      const patch = fn(chat);
      let changed = (Object.keys(patch) as (keyof SessionChat)[]).some(
        (field) => !Object.is(patch[field], chat[field]),
      );
      const next = { ...chat, ...patch };
      if (next.journals && stamped.get(next.messages) !== next.journals) {
        const last = lastAssistantIndices(next.messages);
        let restamped = false;
        const messages = next.messages.map((message, index) => {
          const id = message.turnId ?? message.streamTurnId,
            receipt = id && next.journals?.[id];
          if (!receipt || last.get(id!) !== index || message.journal === receipt) return message;
          restamped = true;
          return { ...message, journal: receipt, journalLive: true };
        });
        if (restamped) {
          next.messages = messages;
          changed = true;
        }
        stamped.set(next.messages, next.journals);
      }
      if (!changed) return null;
      next.lastTouched = Date.now();
      return next;
    }
    set((state) => {
      if (key === null) {
        // A missing draft is created even by a call that changes nothing.
        const draft = state.draft ?? emptyChat();
        const next = updated(draft);
        if (!next) return state.draft ? state : { draft };
        return { draft: next };
      }
      const current = state.buffers[key];
      const existing = current ?? (createIfMissing ? emptyChat() : undefined);
      if (!existing) return state;
      const next = updated(existing) ?? (current ? null : existing);
      if (!next) return state;
      return {
        buffers: {
          ...state.buffers,
          [key]: next,
        },
      };
    });
  }

  /**
   * Update the assistant message that holds tool call `toolUseId`, else the
   * last assistant message. A restored approval can sit in a turn shell
   * (#964) while the turn's later output streams into a newer message, and
   * its decision and result must still reach the card. `turnOf` names the
   * turn of a call that is not of its row's turn.
   */
  function mutateToolHolder(
    key: ChatKey,
    toolUseId: string,
    fn: (msg: ChatMessage) => ChatMessage,
    turnId?: string,
    turnOf?: (call: ToolCall) => string | undefined,
  ): void {
    mutateBuffer(key, (chat) => {
      let index = chat.messages.findLastIndex(
        (m) => m.role === "assistant" && m.toolCalls.some((t) => t.id === toolUseId),
      );
      // A new shell can receive a result before its saved tool arrives.
      // A matching id in a finished reply does not make it the holder.
      if (turnId && index !== -1) {
        const row = chat.messages[index]!;
        const tool = row.toolCalls.findLast((t) => t.id === toolUseId)!;
        const owner = tool.approvalTurnId ?? turnOf?.(tool) ?? replyTurnAt(chat.messages, index);
        if (
          owner
            ? owner !== turnId
            : row.fromHistory &&
              (tool.output !== undefined ||
                tool.outputCut ||
                tool.isError ||
                supersededRow(chat.messages, index, toolUseId, turnId))
        )
          return {};
      }
      if (index === -1) index = replyIndex(chat.messages, turnId);
      if (index === -1) return {};
      const message = fn(chat.messages[index]!);
      if (message === chat.messages[index]) return {};
      return { messages: replaceMessage(chat, index, message) };
    });
  }

  /**
   * The reply a frame of `turnId` writes to. A deferred question's row can sit
   * below another turn's live reply, and its own turn can still run, so the
   * last row is not always the frame's own. Without a turn, or a reply that is
   * its own, it is the last assistant message.
   */
  function replyIndex(rows: readonly ChatMessage[], turnId: string | undefined): number {
    const own = turnId ? requestReplyIndex(rows, turnId) : -1;
    return own !== -1 ? own : rows.findLastIndex((m) => m.role === "assistant");
  }

  /** Update the reply of `turnId`, else the last assistant message of a buffer. */
  function mutateLastAssistant(
    key: ChatKey,
    fn: (msg: ChatMessage) => ChatMessage,
    extra?: (chat: SessionChat) => Partial<SessionChat>,
    turnId?: string,
  ): void {
    mutateBuffer(key, (chat) => {
      const msgs = chat.messages;
      // The last ASSISTANT message, not the last message.
      //
      // A follow-up sent mid-stream appends a user message to the end of the
      // buffer while the assistant is still streaming into the message before
      // it. Indexing the end therefore aimed every subsequent delta at the
      // user's own message, where `role === "assistant"` failed and the write
      // was silently discarded — the turn kept running and its output stopped
      // appearing. Scanning backwards costs nothing at these lengths and
      // leaves single-message behaviour identical.
      const index = replyIndex(msgs, turnId);
      let out: Partial<SessionChat> = {};
      const message = index === -1 ? undefined : fn(msgs[index]);
      // Copied only once a message changed (#4739).
      if (message && message !== msgs[index]) {
        out = { messages: replaceMessage(chat, index, message) };
      }
      return extra ? { ...out, ...extra(chat) } : out;
    });
  }

  return { set, get, nextId, replaceMessage, mutateBuffer, mutateToolHolder, mutateLastAssistant };
}
