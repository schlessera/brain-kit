import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import { failedHere } from "../stores/chat-slices/unsaved-failures.js";
import { drawnTurnOf } from "../stores/chat-slices/turn-reply.js";
import { activeChat, type ChatKey } from "../stores/chat-state.js";
import type { BrainUiServices } from "../root.js";

/**
 * Healing the transcript after a dropped socket.
 *
 * After a WS drop, the rendered transcript may have gaps (deltas streamed
 * while offline are lost). We heal by replaying the authoritative session
 * history — immediately if nothing is streaming, or once the in-flight turn
 * settles (result / idle status). The pending resync is keyed to the session
 * that needs healing (the one that was active at the reconnect), so a
 * background session settling first cannot consume it.
 *
 * The socket's own reconnect timing (backoff, liveness probes) belongs to
 * `BrainUiClient`; this is what a page does once a socket opens again.
 */
export function createReconnectHealing(
  root: Pick<BrainUiServices, "stores">,
  send: (message: ClientMessage) => boolean,
  /** Whether the host still owes an answer to a resume of this session. */
  reading: (sessionId: string) => boolean = () => false,
) {
  let wasDisconnected = false;
  let resyncSessionId: string | null = null;
  /** The running session in view that a reconnect reattached, until the host answers for it. */
  let reattachSessionId: string | null = null;
  /** Sessions whose started follow-up needs history to be whole (#1002). */
  const followUpRefresh = new Set<string>();
  /**
   * Sessions whose replay on this socket stopped at a running turn (#577).
   * What the turn said before this socket opened was streamed to nobody here,
   * and a backend may keep it only once the turn ends, so its end replays again.
   * `running` until that turn reports an error, which may be all it ever sends.
   */
  const runningReplays = new Map<string, { turnId?: string; running: boolean }>();
  /**
   * Chats this page held while a socket was gone and has not read since. Only
   * the one in view is read again on a reconnect. The host sends the others
   * unasked to nobody who resumes explicitly (#6278), so each is read when it
   * is opened, whichever surface opens it.
   */
  const missed = new Set<string>();
  const stopOpening = root.stores.chat.subscribe(({ activeSessionId: opened }, prev) => {
    if (!opened || opened === prev.activeSessionId || !missed.has(opened)) return;
    // Most surfaces ask right after they select: theirs is the same request.
    queueMicrotask(() => {
      if (missed.has(opened) && root.stores.chat.getState().activeSessionId === opened)
        send({ type: "session_resume", sessionId: opened });
    });
  });

  /**
   * Read a session's history again for a started follow-up that arrived
   * incomplete (#1002), but only once nothing else is waiting in it: a replay
   * that lands after the next queued turn has started would replace its live
   * frames, so the last turn's end takes the refresh instead.
   */
  function refreshFollowUpHistory(sessionId: string | null): boolean {
    if (!sessionId || (root.stores.followUp.getState().pending[sessionId]?.length ?? 0) > 0)
      return false;
    if (!followUpRefresh.delete(sessionId)) return false;
    if (resyncSessionId === sessionId) resyncSessionId = null;
    send({ type: "session_resume", sessionId });
    return true;
  }

  /**
   * The turn in view was cancelled before a read of its session had ended, so no replay
   * has named it. Its last reply does. Once: the host ends a turn with two frames.
   */
  function cutInRead(sessionId: string, turnId: string): boolean {
    const buffer = root.stores.chat.getState().buffers[sessionId];
    const reply = buffer?.messages.findLast((m) => m.role === "assistant");
    if (!reply || reply.readAgain || failedHere(reply)) return false;
    return drawnTurnOf(reply) === turnId && reading(sessionId);
  }

  function resyncIfNeeded(sessionId: string | null, cancelled?: string): void {
    if (!sessionId) return;
    const cutShort = runningReplays.get(sessionId);
    runningReplays.delete(sessionId);
    const stopped =
      !!cancelled && (cutShort ? cutShort.turnId === cancelled : cutInRead(sessionId, cancelled));
    // The host may never save the end of a cancelled turn, whatever asks for this read.
    if (stopped) root.stores.chat.getState().noteReadAgain(sessionId, cancelled, true);
    if (refreshFollowUpHistory(sessionId)) return;
    if (sessionId === resyncSessionId) resyncSessionId = null;
    else if (!cutShort && !stopped) return;
    // The host may not have saved the turn yet, and nothing else asked for this read.
    else if (!stopped) root.stores.chat.getState().noteReadAgain(sessionId, cutShort?.turnId);
    send({ type: "session_resume", sessionId });
  }

  function markHistoryReplaced(key: ChatKey): void {
    // The read a turn's error asked for: the status after it says anew whether a turn runs.
    if (key !== null && runningReplays.get(key)?.running === false) runningReplays.delete(key);
    // A replay of a transcript that was streaming is not the whole answer
    // yet (a backend may keep it only once it ends, and a first chunk may
    // stop before it): the turn's end replays again.
    const replayed = key === null ? undefined : root.stores.chat.getState().buffers[key];
    if (
      key !== null &&
      key === resyncSessionId &&
      !replayed?.isStreaming &&
      !replayed?.replay?.base.isStreaming
    )
      resyncSessionId = null;
  }

  function disconnected(): void {
    wasDisconnected = true;
    for (const sessionId of Object.keys(root.stores.chat.getState().buffers)) missed.add(sessionId);
    reattachSessionId = null;
    // The next socket's own replay says whether the turn still runs.
    runningReplays.clear();
  }

  /** The session a socket that opens now resumes, after a drop. */
  function resumes(): string | null {
    const chat = root.stores.chat.getState();
    if (!wasDisconnected || !chat.activeSessionId) return null;
    // Speech alone has no session to replay, and asking for one reads its newest page again.
    if (activeChat(chat).messages.length === 0 && chat.historyOwners[chat.activeSessionId])
      return null;
    return chat.activeSessionId;
  }

  function connected(): void {
    const sessionId = resumes();
    wasDisconnected = false;
    if (!sessionId) return;
    const active = activeChat(root.stores.chat.getState());
    resyncSessionId = sessionId;
    if (!active.isStreaming) {
      // Not mid-stream: replay right away.
      resyncIfNeeded(sessionId);
      return;
    }
    // Mid-stream: reattach. Only the host knows whether the turn is still
    // running or ended while this page was away, and its answer to a resume
    // says which (a scoped `thinking` or `idle`) after a history that keeps
    // the messages already drawn (#1013). The resync flag stays: the turn's
    // end replays the finished answer.
    reattachSessionId = sessionId;
    send({ type: "session_resume", sessionId });
  }

  return {
    refreshFollowUpHistory,
    resyncIfNeeded,
    markHistoryReplaced,
    disconnected,
    connected,
    resumes,
    /** A chat's history was asked for on this socket. */
    asked(sessionId: string): void {
      missed.delete(sessionId);
    },
    /** A started follow-up arrived incomplete: its session's history is read again once its turn ends. */
    refreshAfterTurn(sessionId: string): void {
      followUpRefresh.add(sessionId);
    },
    /** A replay ended: at a running turn, whose end then replays again, or whole. */
    replayEnded(sessionId: string, running: boolean, turnId?: string): void {
      if (running) runningReplays.set(sessionId, { turnId, running });
      else runningReplays.delete(sessionId);
    },
    /**
     * The turn a replay stopped at reported an error. A turn the host refuses
     * to admit sends nothing after it, while a diagnostic error leaves its turn
     * running, and the frame does not say which. So the host is asked, and what
     * the turn's end owes stays owed until the answer.
     */
    turnFailed(sessionId: string, turnId: string): void {
      const stopped = runningReplays.get(sessionId);
      if (!stopped?.running || (stopped.turnId && stopped.turnId !== turnId)) return;
      stopped.running = false;
      send({ type: "session_resume", sessionId });
    },
    /** The host said a turn of this session runs, and that turn has reported no end or error. */
    running(sessionId: string): boolean {
      return runningReplays.get(sessionId)?.running === true;
    },
    /** A replay of this session is still due: now, or once its turn ends. */
    pending(sessionId: string): boolean {
      return (
        sessionId === resyncSessionId ||
        sessionId === reattachSessionId ||
        followUpRefresh.has(sessionId) ||
        runningReplays.has(sessionId)
      );
    },
    reattaching(): string | null {
      return reattachSessionId;
    },
    endReattach(): void {
      reattachSessionId = null;
    },
    /** The account's context was dropped: nothing pending survives it. */
    drop(): void {
      followUpRefresh.clear();
      runningReplays.clear();
      missed.clear();
      resyncSessionId = null;
    },
    dispose(): void {
      stopOpening();
      missed.clear();
      resyncSessionId = null;
    },
  };
}

export type ReconnectHealing = ReturnType<typeof createReconnectHealing>;
