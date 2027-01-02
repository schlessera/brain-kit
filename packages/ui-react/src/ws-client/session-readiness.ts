import type { BootstrapRequest, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";
import { restorationOf } from "../stores/chat-state.js";
import type { ConnectionLog, SessionEvidence } from "../stores/connection-log.js";
import type { ReconnectHealing } from "./reconnect.js";

/** One `session_resume` this socket sent, until its replay has ended. */
interface Asked {
  pageId?: string;
  /** The host's `session_info` for it arrived. */
  announced: boolean;
  /** Its page was given up, so its history will not be drawn and nothing waits for it. */
  superseded: boolean;
}

interface Replays {
  asked: Asked[];
  /** A connect snapshot's `session_info` arrived, and the end of its replay has not. */
  snapshot: boolean;
  /** A history was drawn, and the status that ends its replay has not arrived. */
  drawn: { answers?: Asked } | null;
  /** This socket brought the session's whole state, or created the session. */
  proven: boolean;
  /** A replay failed, and no reply to a resume has been whole since. */
  failed: boolean;
  /** The resume counted as failed while a snapshot was due too: its reply may still come. */
  doubted?: Asked;
}

/**
 * The host's words on the status that ends a replay (`handleSessionResume`
 * and `createWsHandlers`, `packages/ui-server/src/ws/`). They matter only for
 * a replay that drew no history: a snapshot of a session with nothing stored
 * yet, or a page this client gave up. A turn's own status looks the same
 * otherwise, and must not pass for the end of a replay. Without these words
 * such a replay stays due, which never reads as ready.
 */
const REPLAY_ENDS: ReadonlySet<string | undefined> = new Set([
  "Session in progress",
  "Session loaded",
]);

/**
 * Whether the selected session's state is whole again on this socket (#577).
 * An open socket, a hello, a sent resume or an answered probe is not that:
 * the host's replay has to end (its scoped status follows the history), with
 * no other replay, reattach or final replay after a live turn still due.
 *
 * It watches what the client sends and receives, writes its conclusion to the
 * connection log, and tells the reconnect healing how each replay ended.
 */
export function createSessionReadiness(
  root: Pick<BrainUiServices, "stores" | "authLock">,
  deps: {
    log: Pick<ConnectionLog, "session">;
    /** What the reconnect healing still owes a session, and where it learns how each replay ended. */
    healing: () => Pick<ReconnectHealing, "pending" | "running" | "replayEnded" | "turnFailed">;
    /** A voice conversation owns the session's history, so nothing replays it. */
    voiceOwned: (sessionId: string) => boolean;
  },
) {
  let open = false;
  let heard = false;
  /** The host's greeting arrived: an unscoped idle, or a snapshot of the one running session. */
  let greeted = false;
  /** Inside one frame, where a replay can be over before its successor is asked for. */
  let busy = false;
  let sessions = new Map<string, Replays>();
  /**
   * The resume this socket's hello carried (#6278). Until the host's first
   * frame has been handled, asking for the same again sends nothing.
   */
  let inHello: { sessionId: string; pageId?: string } | null = null;
  /** The session in view when the socket was lost, until it is ready or left. */
  let lost: { sessionId: string | null } | null = null;

  const of = (sessionId: string): Replays => {
    let replays = sessions.get(sessionId);
    if (!replays) {
      replays = { asked: [], snapshot: false, drawn: null, proven: false, failed: false };
      sessions.set(sessionId, replays);
    }
    return replays;
  };

  /** Whether a resume still waits for its answer, `besides` the one given. */
  const waits = (replays?: Replays, besides?: Asked): boolean =>
    !!replays?.asked.some((one) => !one.superseded && one !== besides);

  function evidence(sessionId: string | null): SessionEvidence {
    if (!open || !sessionId || deps.voiceOwned(sessionId)) return "none";
    if (root.authLock.state.getState().phase !== "active") return "none";
    const restoration = restorationOf(root.stores.chat.getState());
    if (restoration?.phase === "failed") return "none";
    const replays = sessions.get(sessionId);
    if (
      !heard ||
      restoration ||
      waits(replays) ||
      replays?.snapshot ||
      replays?.drawn ||
      deps.healing().running(sessionId)
    )
      return "resync";
    // The replay failed. The healing stays armed for a turn's end, which would
    // bring another; it is not waited for.
    if (replays?.failed) return "none";
    if (deps.healing().pending(sessionId)) return "resync";
    return replays?.proven ? "ready" : "none";
  }

  function publish(): void {
    if (busy) return;
    const sessionId = root.stores.chat.getState().activeSessionId;
    // Another session's readiness says nothing about the one that was lost.
    const switched = lost !== null && lost.sessionId !== sessionId;
    const state = evidence(sessionId);
    deps.log.session(state, switched);
    if (switched || state === "ready") lost = null;
  }

  function reset(): void {
    open = heard = greeted = false;
    sessions = new Map();
  }

  /**
   * What a frame says by its place among all the host sent. A chat that is
   * checked for deletion (#3231) has its frames applied later, or never, while
   * other chats' frames and a request for its whole history go on.
   */
  function arrive(msg: ServerMessage): void {
    const { sessionId, requestId, turnId } = msg as {
      sessionId?: string;
      requestId?: string;
      turnId?: string;
    };
    if (!sessionId) {
      if (msg.type === "status") greeted = true;
      return;
    }
    if (msg.type !== "session_info" || msg.isNew || requestId) return;
    const replays = of(sessionId);
    if (turnId) {
      // Later ones announce a turn of their own, and no history follows them.
      if (!greeted) replays.snapshot = true;
      greeted = true;
    } else {
      const asked = replays.asked.find((one) => !one.announced);
      if (asked) asked.announced = true;
    }
  }

  /** `discarded`: the frame was never applied, so a history in it is not drawn. */
  function note(msg: ServerMessage, discarded = false): void {
    const { sessionId, requestId, turnId } = msg as {
      sessionId?: string;
      requestId?: string;
      turnId?: string;
    };
    if (!sessionId) return;
    if (msg.type === "session_info") {
      if (msg.isNew) of(sessionId).proven = true;
    } else if (msg.type === "session_history") {
      if (msg.mode === "prepend") return;
      const replays = of(sessionId);
      if (msg.append) {
        const cut = replays.drawn
          ? replays.drawn.answers
          : replays.asked.find((one) => one.announced && !one.superseded);
        if (discarded && cut) cut.superseded = true;
        return;
      }
      const answers = msg.pageId
        ? replays.asked.find((one) => one.pageId === msg.pageId)
        : replays.snapshot
          ? undefined
          : (replays.asked.find((one) => one.announced && !one.superseded) ??
            replays.asked.find((one) => one.announced) ??
            replays.doubted);
      // A page nobody is waiting for is an earlier range, not a replay.
      if (msg.pageId && !answers) return;
      // A failed snapshot is closed before anything else is sent, so a history
      // that comes while one is due shows the resume was the one that failed.
      replays.doubted = undefined;
      if (discarded && answers) answers.superseded = true;
      replays.drawn = { answers };
    } else if (msg.type === "status" && msg.status !== "queued") {
      const replays = of(sessionId);
      const { drawn } = replays;
      // A status that ends no replay is a turn's own: it settles nothing due.
      if (!drawn && !REPLAY_ENDS.has(msg.detail)) return;
      const ended = drawn
        ? drawn.answers
        : replays.asked.find((one) => one.announced && one.superseded);
      if (ended) replays.asked = replays.asked.filter((one) => one !== ended);
      else replays.snapshot = false;
      replays.drawn = null;
      if (!drawn) return;
      // The history of a turn that still runs is not the whole answer yet.
      const running = msg.status !== "idle" && msg.status !== "cancelled";
      if (ended && !ended.superseded) replays.failed = false;
      replays.proven = !running && !replays.failed;
      if (!deps.voiceOwned(sessionId)) deps.healing().replayEnded(sessionId, running, turnId);
    } else if (msg.type === "error" && turnId) {
      deps.healing().turnFailed(sessionId, turnId);
    } else if (msg.type === "error" && !requestId && !turnId) {
      const replays = of(sessionId);
      if (msg.code === "SESSION_NOT_FOUND") {
        sessions.delete(sessionId);
        deps.healing().replayEnded(sessionId, false);
      } else if (msg.code === "SESSION_LOAD_ERROR" && (replays.asked.length || replays.snapshot)) {
        // It names no request. Whichever replay it was, one fewer is due. One
        // still waited for leaves the state unknown until a resume is answered whole.
        const lost = replays.asked.find((one) => one.superseded) ?? replays.asked[0];
        if (lost) replays.asked = replays.asked.filter((one) => one !== lost);
        else replays.snapshot = false;
        replays.drawn = null;
        replays.proven = false;
        replays.failed ||= !lost?.superseded;
        if (replays.snapshot && lost && !lost.superseded) replays.doubted = lost;
      }
    }
  }

  function ask(sessionId: string, pageId?: string): void {
    const replays = of(sessionId);
    replays.asked.push({ pageId, announced: false, superseded: false });
    replays.failed = false;
    publish();
  }

  const stopLock = root.authLock.state.subscribe(publish);
  const stopChat = root.stores.chat.subscribe((state, before) => {
    if (
      state.activeSessionId !== before.activeSessionId ||
      state.buffers !== before.buffers ||
      state.restoreFailures !== before.restoreFailures
    )
      publish();
  });

  return {
    /** The socket client's own status. */
    socket(connected: boolean): void {
      if (open === connected) return;
      if (open) lost ??= { sessionId: root.stores.chat.getState().activeSessionId };
      reset();
      if (!connected) inHello = null;
      open = connected;
      publish();
    },
    /** This page closed the connection itself, so nothing is being recovered. */
    ended(): void {
      reset();
      inHello = null;
      lost = null;
    },
    /** What the hello of a socket that has just opened asks for. */
    offered(requests: readonly BootstrapRequest[] = []): void {
      inHello = requests.find((one) => one.type === "session_resume") ?? null;
    },
    /** A `session_resume` for the newest state left on this socket, or was in its hello. */
    asked(sessionId: string, pageId?: string): void {
      const { asked } = of(sessionId);
      const same =
        !heard && inHello?.sessionId === sessionId && inHello.pageId === pageId
          ? asked.some((one) => one.pageId === pageId)
          : false;
      if (!same) ask(sessionId, pageId);
    },
    /**
     * The reply to a resume could not be used, and the whole history was asked
     * for instead (#6277). At most the status that ends that reply still comes.
     */
    askedWhole(sessionId: string): void {
      const refused = of(sessionId).asked.find((one) => one.announced && !one.superseded);
      if (refused) refused.superseded = true;
      ask(sessionId);
    },
    superseded(sessionId: string, pageId: string): void {
      const asked = sessions.get(sessionId)?.asked.find((one) => one.pageId === pageId);
      if (asked) asked.superseded = true;
    },
    /** A frame came from the host, before anything decides whether it is applied. */
    arrived(msg: ServerMessage): void {
      if (open) arrive(msg);
    },
    /**
     * A frame was thrown away because its chat is being deleted, or nothing
     * said whether it still exists (#3231). A replay it was part of is over
     * without its state, and only a later one that comes whole makes up for it.
     */
    discarded(msg: ServerMessage): void {
      const { sessionId } = msg as { sessionId?: string };
      // An earlier range says nothing about the newest state.
      if (!open || !sessionId || (msg.type === "session_history" && msg.mode === "prepend")) return;
      note(msg, true);
      const replays = of(sessionId);
      replays.proven = false;
      replays.failed = true;
      publish();
    },
    /** A `session_resume` for the newest state has not been answered whole. */
    reading: (sessionId: string): boolean => waits(sessions.get(sessionId)),
    /** The same, besides the one whose history is drawn and waits for its status. */
    readsAgain(sessionId: string): boolean {
      const replays = sessions.get(sessionId);
      return waits(replays, replays?.drawn?.answers);
    },
    /** A chat was closed (#3231): nothing it was asked for is answered any more. */
    forget(sessionId: string): void {
      sessions.delete(sessionId);
    },
    /** Apply one inbound frame, and read its effect once everything it set off has run. */
    frame(msg: ServerMessage, apply: () => void): void {
      if (busy) return apply();
      busy = true;
      try {
        apply();
        if (open) {
          heard = true;
          note(msg);
        }
      } finally {
        busy = false;
      }
      publish();
    },
    dispose(): void {
      stopChat();
      stopLock();
    },
  };
}
