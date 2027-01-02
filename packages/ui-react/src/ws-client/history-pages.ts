import {
  HISTORY_PAGING_CAPABILITY,
  type ClientSessionResume,
  type ServerMessage,
  type ServerSessionHistory,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiClient } from "@schlessera/brain-ui-sdk/client";
import type { BrainUiServices } from "../root.js";
import type { SessionChat } from "../stores/chat-state.js";
import { RESTORE_DEADLINE_MS } from "./restoration.js";

type Range = NonNullable<SessionChat["historyPage"]>;
interface Read {
  sessionId: string;
  pageId: string;
  base?: Range;
  first?: ServerSessionHistory;
  timer?: ReturnType<typeof setTimeout>;
  fallback: boolean;
  /** Asked by the connection's hello (#6278), and not by a frame yet. */
  inHello?: boolean;
}
type SessionResume = ClientSessionResume & { type: "session_resume" };

const opening = (sessionId: string, pageId: string): SessionResume => ({
  type: "session_resume",
  sessionId,
  pageId,
  limit: 100,
});

// One selected chat on one socket. Keep unfinished pages out of the store,
// including out of restoration, pending cards and turn reconciliation.
export function createHistoryPages(
  root: BrainUiServices,
  socket: () => BrainUiClient | null,
  progress: (sessionId: string) => void,
  /** The reads of a session's newest state; an earlier range is not one. */
  reads: {
    /** Asks for the whole history, past the rows this page can prove it holds (#6277). */
    whole(message: ClientSessionResume): boolean;
    asked(sessionId: string, pageId?: string): void;
    superseded(sessionId: string, pageId: string): void;
  },
) {
  const { chat } = root.stores;
  let active: Read | undefined;
  let legacy: ServerSessionHistory | undefined;

  function mark(
    sessionId: string,
    base: Range,
    status: Range["status"],
    partial?: Range["progress"],
  ) {
    const { buffers } = chat.getState();
    const buffer = buffers[sessionId];
    if (buffer?.historyPage !== base) return;
    // A turn can finish before the first frame arrives, even after Retry
    // becomes available. Keep its original boundary while the read is valid.
    const liveFrom =
      status === "loading" || active?.base === base
        ? (base.liveFrom ?? buffer.messages.length - (buffer.messages.at(-1)?.isStreaming ? 1 : 0))
        : undefined;
    const historyPage = { ...base, status, progress: partial, liveFrom };
    // Update the identity guard before synchronous store subscribers run.
    if (active?.base === base) active.base = historyPage;
    chat.setState({ buffers: { ...buffers, [sessionId]: { ...buffer, historyPage } } });
    return historyPage;
  }

  function retire() {
    const read = active;
    active = undefined;
    clearTimeout(read?.timer);
    return read;
  }

  function cancel(failed = false) {
    const read = retire();
    if (read?.base) mark(read.sessionId, read.base, failed ? "failed" : undefined);
    else if (read) reads.superseded(read.sessionId, read.pageId);
  }

  const unsubscribe = chat.subscribe((state) => {
    if (!active) return;
    const failure = state.restoreFailures[active.sessionId];
    if (
      state.activeSessionId !== active.sessionId ||
      !state.buffers[active.sessionId] ||
      (failure && failure.reason !== "timeout") ||
      state.buffers[active.sessionId]?.historyPage !== active.base
    )
      cancel();
  });

  /** A selected chat with nothing in it to keep. */
  function empty(sessionId: string): boolean {
    const { activeSessionId, buffers } = chat.getState();
    const buffer = buffers[sessionId];
    return (
      activeSessionId === sessionId &&
      !!buffer &&
      !buffer.historyConfirmed &&
      !buffer.messages.length &&
      !buffer.isStreaming
    );
  }

  /** Only an empty chat opens with a page. */
  function cold(sessionId: string): boolean {
    const client = socket();
    return (
      !!client &&
      empty(sessionId) &&
      // A cold selection can leave immediately after client_hello. Older
      // servers ignore additive keys.
      (client.capabilities[HISTORY_PAGING_CAPABILITY] === true || client.hello === "pending")
    );
  }

  /** The opening page a connection's hello asks for (#6278), ahead of `resume`; null for none. */
  function inHello(sessionId: string): SessionResume | null {
    if (!cold(sessionId)) return null;
    cancel();
    const pageId = crypto.randomUUID();
    active = { sessionId, pageId, fallback: false, inHello: true };
    return opening(sessionId, pageId);
  }

  function resume(message: ClientSessionResume, fallback = false): boolean {
    const client = socket();
    if (!client || root.authLock.state.getState().phase !== "active") return false;
    const { sessionId, beforeIndex } = message;
    const state = chat.getState();
    const buffer = state.buffers[sessionId];
    const supported = client.capabilities[HISTORY_PAGING_CAPABILITY] === true;
    const earlier = beforeIndex !== undefined;
    if (
      earlier &&
      (!supported ||
        state.activeSessionId !== sessionId ||
        !buffer?.historyPage ||
        beforeIndex !== buffer.historyPage.startIndex ||
        buffer.historyPage.status === "loading")
    )
      return false;
    if (active?.inHello && active.sessionId === sessionId && !earlier && empty(sessionId)) {
      // The hello asked for this page: the client sends it only if that went
      // unheard. A host without pages answers it with the whole history.
      active.inHello = false;
      const { pageId } = active;
      const sent = client.send(opening(sessionId, pageId));
      if (sent) reads.asked(sessionId, pageId);
      return sent;
    }
    if (active?.sessionId === sessionId) {
      // Retry replaces the unanswered request on this exact range. Do not
      // publish an idle cursor or invalidate the base before marking it.
      if (earlier) retire();
      else cancel();
    }
    // Never offer an index on reattachment.
    if (!earlier && !cold(sessionId)) {
      const sent = reads.whole({ type: "session_resume", sessionId });
      if (sent) reads.asked(sessionId);
      return sent;
    }
    const pageId = crypto.randomUUID();
    const base = earlier ? mark(sessionId, buffer!.historyPage!, "loading") : undefined;
    const read: Read = { sessionId, pageId, base, fallback };
    active = read;
    // The restoration driver reports a slow cold open. For an older read,
    // offer Retry after the same wait but accept a late first frame until
    // superseded. Once a chunk is staged, silence discards the whole read.
    if (base)
      read.timer = setTimeout(() => {
        if (active !== read) return;
        read.timer = undefined;
        mark(sessionId, base, "failed");
      }, RESTORE_DEADLINE_MS);
    const sent = client.send({
      ...opening(sessionId, pageId),
      ...(base
        ? { beforeIndex: base.startIndex, ...(!fallback ? { rangeDigest: base.rangeDigest } : {}) }
        : {}),
    });
    if (!sent) cancel(true);
    else if (!base) reads.asked(sessionId, pageId);
    return sent;
  }

  function invalid(read: Read) {
    cancel(true);
    if (read.fallback) return;
    // A missing proof requests an authoritative replacement without
    // re-announcing approvals. A failed opening has no base to preserve.
    if (read.base)
      resume(
        { type: "session_resume", sessionId: read.sessionId, beforeIndex: read.base.startIndex },
        true,
      );
    else if (socket()?.send({ type: "session_resume", sessionId: read.sessionId }))
      reads.asked(read.sessionId);
  }

  function page(msg: ServerSessionHistory, deliver: (message: ServerMessage) => void) {
    const read = active;
    if (
      !read ||
      read.sessionId !== msg.sessionId ||
      read.pageId !== msg.pageId ||
      !socket()?.capabilities[HISTORY_PAGING_CAPABILITY]
    )
      return;
    const { mode, startIndex, totalMessages, hasMore, rangeDigest } = msg;
    const { base, first } = read;
    const prepend = mode === "prepend";
    const end = prepend ? base?.startIndex : totalMessages;
    if (
      end === undefined ||
      totalMessages === undefined ||
      startIndex === undefined ||
      (mode !== "replace" && !prepend) ||
      (prepend && (!base || read.fallback || totalMessages !== base.totalMessages)) ||
      startIndex !==
        (prepend
          ? Math.max(0, end - 100)
          : !base && totalMessages >= 300
            ? totalMessages - 100
            : 0) ||
      hasMore !== Boolean(startIndex) ||
      (hasMore && !rangeDigest) ||
      !!msg.append !== !!first ||
      msg.chunkIndex !== startIndex + (first?.messages.length ?? 0) ||
      msg.chunkIndex + msg.messages.length > end ||
      (!msg.messages.length && end !== 0) ||
      (first &&
        (first.mode !== mode ||
          first.startIndex !== startIndex ||
          first.totalMessages !== totalMessages ||
          first.rangeDigest !== rangeDigest))
    ) {
      invalid(read);
      return;
    }
    if (first) first.messages.push(...msg.messages);
    else read.first = { ...msg, messages: [...msg.messages] };
    if (msg.chunkIndex + msg.messages.length !== end) {
      // The deadline bounds silence. Only a verified, nonempty contiguous
      // chunk buys more time. Keep the staged transcript private until done.
      clearTimeout(read.timer);
      read.timer = setTimeout(() => cancel(true), RESTORE_DEADLINE_MS);
      if (base)
        mark(read.sessionId, base, "loading", {
          received: read.first!.messages.length,
          total: end - startIndex,
        });
      else progress(read.sessionId);
      return;
    }
    retire();
    deliver(read.first!);
  }

  function receive(msg: ServerMessage, deliver: (message: ServerMessage) => void) {
    if (root.authLock.state.getState().phase !== "active") return;
    // The host publishes all byte chunks synchronously, then cards/status.
    // Reconcile a legacy full replay against a partial tail only after its
    // missing prefix is available, so indices line up even across chunks.
    if (legacy) {
      if (
        msg.type === "session_history" &&
        msg.append &&
        !msg.pageId &&
        msg.sessionId === legacy.sessionId
      ) {
        legacy.messages.push(...msg.messages);
        return;
      }
      const complete = legacy;
      legacy = undefined;
      deliver(complete);
    }
    if (msg.type === "session_history") {
      if (
        msg.pageId ||
        msg.mode ||
        msg.chunkIndex !== undefined ||
        msg.hasMore !== undefined ||
        msg.rangeDigest
      )
        return page(msg, deliver);
      if (msg.append && msg.sessionId && chat.getState().buffers[msg.sessionId]?.historyPage)
        return;
      if (!msg.append && msg.sessionId) {
        if (active?.sessionId === msg.sessionId) cancel();
        if (chat.getState().buffers[msg.sessionId]?.historyPage) {
          legacy = { ...msg, messages: [...msg.messages] };
          return;
        }
      }
    }
    if (
      msg.type === "error" &&
      active &&
      msg.sessionId === active.sessionId &&
      (msg.code === "SESSION_LOAD_ERROR" || msg.code === "SESSION_NOT_FOUND")
    )
      cancel(true);
    deliver(msg);
  }

  function clear() {
    legacy = undefined;
    cancel();
  }
  return {
    inHello,
    resume,
    receive,
    /** A page that arrived but may not be shown. Offer Retry rather than wait for it. */
    discard(pageId: string) {
      if (active?.pageId === pageId) cancel(true);
    },
    clear,
    dispose() {
      unsubscribe();
      clear();
    },
  };
}

export type HistoryPages = ReturnType<typeof createHistoryPages>;
