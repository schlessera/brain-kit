import { createStore } from "zustand/vanilla";

import type { ConnectionStatus } from "@schlessera/brain-ui-sdk/client";
import type { VpnStatus } from "./connection-state.js";

/** The newest events kept (#577). The log lives in this tab's memory only. */
export const CONNECTION_LOG_LIMIT = 200;

/** What the page knows about the selected session's replay on this socket. */
export type SessionEvidence = "none" | "resync" | "ready";
export type HostEvidence = Exclude<VpnStatus, "checking">;

/**
 * A close whose loss time nobody saw: it was noticed while the page was hidden
 * or frozen, or after it came back but before a message or pong proved the
 * socket alive (#577, D2). The loss lies between `from` and the close itself.
 */
export interface UnseenLoss {
  from: number;
  /** When the page came back, or null while it was still in the background. */
  resumedAt: number | null;
}

type ConnectionObservation =
  | { type: "open" }
  /** A connection attempt that never opened. */
  | { type: "failed"; code: number | null }
  /** A socket that had opened. `code` is null when no close event arrived. */
  | { type: "closed"; code: number | null; unseen?: UnseenLoss }
  /** This page closed its own connection. Not a disconnect. */
  | { type: "ended" }
  /** The first proof, after a return to the page, that the socket is alive. */
  | { type: "alive"; via: "message" | "pong" }
  | { type: "network"; online: boolean }
  | { type: "visibility"; hidden: boolean }
  | { type: "lifecycle"; frozen: boolean }
  | { type: "host"; status: HostEvidence }
  /** `switched`: the evidence is about another session than before. */
  | { type: "session"; state: SessionEvidence; switched?: true }
  | { type: "error"; code: string; count: number };

export type ConnectionEvent = ConnectionObservation & {
  seq: number;
  /** Epoch millis, for display. */
  at: number;
  /** Monotonic millis, for durations. */
  mono: number;
};

/** The state a log's events lead to. The log keeps it for its first event too. */
export interface ConnectionLogState {
  transport: "idle" | "connecting" | "open" | "closed";
  /** An opened socket was lost, and no socket has opened since. */
  down: boolean;
  /** Attempts that failed since the last open. */
  failures: number;
  lastClose: number | null;
  hidden: boolean;
  frozen: boolean;
  online: boolean | null;
  /** When the browser last changed its word, or gave its first. Epoch millis. */
  onlineAt: number;
  /** When the last opened socket was lost, or null before any loss. Epoch millis. */
  lostAt: number | null;
  /** The open socket has been in the background and has proven nothing since (D2). */
  unproven: boolean;
  session: SessionEvidence;
}

export interface ConnectionLogSnapshot {
  /** Oldest first, at most {@link CONNECTION_LOG_LIMIT}. */
  events: readonly ConnectionEvent[];
  /** The state before the first event kept. */
  base: ConnectionLogState;
  live: ConnectionLogState;
  /** When this window began: the page's load, or the last Clear. */
  since: { at: number; mono: number };
  /** The time from which the kept events are complete; later than `since` once events drop. */
  coveredFrom: { at: number; mono: number };
  dropped: number;
  cleared: boolean;
  /** The last authenticated probe's answer and when it arrived. */
  host: { status: HostEvidence; at: number } | null;
  /** A probe is waiting for its answer. */
  probing: boolean;
}

/**
 * The error codes the log may name. An error's code is text a host sent, so
 * only a code from this list is kept; any other reads `OTHER`. The message is
 * never kept.
 */
const ERROR_CODES: ReadonlySet<string> = new Set([
  "ANSWER_QUEUE_CORRUPT",
  "ATTACHMENT_REJECTED",
  "BACKEND_ERROR",
  "BACKEND_REQUEST_ERROR",
  "BUDGET_EXCEEDED",
  "BUDGET_UNAVAILABLE",
  "CHAT_NOT_SENT",
  "CONVERSATION_UNAVAILABLE",
  "DIALOGUE_UNAVAILABLE",
  "FOLLOWUP_FAILED",
  "INBOX_UNAVAILABLE",
  "INTERNAL_ERROR",
  "PARSE_ERROR",
  "PROTOCOL_ERROR",
  "RATE_LIMITED",
  "SAFETY_RECORDING_UNAVAILABLE",
  "SESSION_BUSY",
  "SESSION_LIMIT",
  "SESSION_LOAD_ERROR",
  "SESSION_NOT_FOUND",
  "SESSION_QUEUE_FULL",
  "WEBSOCKET_CAPACITY",
  "WEBSOCKET_REFUSED",
]);

/** The state after one more observation. */
export function advance(
  state: ConnectionLogState,
  event: ConnectionObservation & { at: number },
): ConnectionLogState {
  const unwatched = (hidden: boolean, frozen: boolean) => ({
    hidden,
    frozen,
    unproven: state.unproven || (state.transport === "open" && (hidden || frozen)),
  });
  switch (event.type) {
    case "open":
      return {
        ...state,
        transport: "open",
        down: false,
        failures: 0,
        lastClose: null,
        unproven: state.hidden || state.frozen,
      };
    case "failed":
      return {
        ...state,
        transport: "closed",
        failures: state.failures + 1,
        lastClose: event.code,
      };
    case "closed":
      return {
        ...state,
        transport: "closed",
        down: true,
        lastClose: event.code,
        lostAt: event.at,
        unproven: false,
        session: "none",
      };
    case "ended":
      return {
        ...state,
        transport: "idle",
        down: false,
        failures: 0,
        lastClose: null,
        unproven: false,
        session: "none",
      };
    case "alive":
      return { ...state, unproven: false };
    case "network":
      return { ...state, online: event.online, onlineAt: event.at };
    case "visibility":
      return { ...state, ...unwatched(event.hidden, state.frozen) };
    case "lifecycle":
      return { ...state, ...unwatched(state.hidden, event.frozen) };
    case "session":
      return { ...state, session: event.state };
    default:
      return state;
  }
}

interface ConnectionLogClock {
  now(): number;
  /** Monotonic millis. */
  mono(): number;
}

const systemClock: ConnectionLogClock = {
  now: () => Date.now(),
  mono: () => performance.now(),
};

const initialState = (
  page: { hidden: boolean; online: boolean | null },
  at: number,
): ConnectionLogState => ({
  transport: "idle",
  down: false,
  failures: 0,
  lastClose: null,
  hidden: page.hidden,
  frozen: false,
  online: page.online,
  onlineAt: at,
  lostAt: null,
  unproven: false,
  session: "none",
});

/**
 * What this tab saw of its connection (#577): a bounded, in-memory list of
 * transitions. Browser hints, authenticated probes, the socket and the
 * session's replay are separate kinds of event, and none implies another.
 * It holds times, codes and states only, is never stored or sent, and makes
 * no request of its own.
 */
export function createConnectionLog(options: {
  clock?: ConnectionLogClock;
  page?: { hidden: boolean; online: boolean | null };
}) {
  const clock = options.clock ?? systemClock;
  const start = { at: clock.now(), mono: clock.mono() };
  const base = initialState(options.page ?? { hidden: false, online: null }, start.at);
  const store = createStore<ConnectionLogSnapshot>(() => ({
    events: [],
    base,
    live: base,
    since: start,
    coveredFrom: start,
    dropped: 0,
    cleared: false,
    host: null,
    probing: false,
  }));
  let seq = 0;
  /** Since when the open socket has had background time nobody could watch it in. */
  let unproven: number | null = null;
  let resumedAt: number | null = null;
  const watched = ({ live } = store.getState()) => !live.hidden && !live.frozen;

  function add(observation: ConnectionObservation): void {
    const at = clock.now(),
      mono = clock.mono();
    store.setState((state) => {
      const live = advance(state.live, { ...observation, at });
      const last = state.events.at(-1);
      // One error repeated is one entry, so a burst cannot push the rest out.
      if (observation.type === "error" && last?.type === "error" && last.code === observation.code)
        return { events: [...state.events.slice(0, -1), { ...last, count: last.count + 1 }] };
      const events = [...state.events, { ...observation, seq: ++seq, at, mono }];
      let { base, coveredFrom, dropped } = state;
      while (events.length > CONNECTION_LOG_LIMIT) {
        const oldest = events.shift()!;
        base = advance(base, oldest);
        coveredFrom = { at: oldest.at, mono: oldest.mono };
        dropped++;
      }
      return { events, live, base, coveredFrom, dropped };
    });
  }

  /** Apply a page change, and note what it does to the open socket's evidence. */
  function page(observation: ConnectionObservation): void {
    const before = watched();
    add(observation);
    const after = watched();
    if (before === after) return;
    if (after) resumedAt = store.getState().events.at(-1)!.at;
    else {
      resumedAt = null;
      if (store.getState().live.transport === "open")
        unproven ??= store.getState().events.at(-1)!.at;
    }
  }

  function closed(code: number | null): void {
    const unseen = unproven === null ? undefined : { from: unproven, resumedAt };
    unproven = null;
    add(unseen ? { type: "closed", code, unseen } : { type: "closed", code });
  }

  const log = {
    store,
    /** The socket client's own status, before anything interprets it. */
    transport(status: ConnectionStatus): void {
      const { transport } = store.getState().live;
      if (status === "connected") {
        if (transport === "open") closed(null);
        add({ type: "open" });
        unproven = watched() ? null : store.getState().events.at(-1)!.at;
        return;
      }
      // A socket found closed when the page returns is replaced without a close event.
      if (transport === "open") closed(null);
      else if (transport === "connecting") add({ type: "failed", code: null });
      if (status === "connecting")
        store.setState((state) => ({ live: { ...state.live, transport: "connecting" } }));
    },
    closed(close: { code: number; opened: boolean }): void {
      if (close.opened) closed(close.code);
      else add({ type: "failed", code: close.code });
    },
    /** This page gave its connection up: signed out, locked or unmounted. */
    ended(): void {
      const { live } = store.getState();
      unproven = null;
      if (live.transport !== "idle") add({ type: "ended" });
    },
    /** A message or pong arrived. Only the first after a return is evidence worth an event. */
    alive(via: "message" | "pong"): void {
      if (unproven === null || !watched()) return;
      unproven = null;
      add({ type: "alive", via });
    },
    network(online: boolean): void {
      if (store.getState().live.online !== online) add({ type: "network", online });
    },
    visibility(hidden: boolean): void {
      if (store.getState().live.hidden !== hidden) page({ type: "visibility", hidden });
    },
    lifecycle(frozen: boolean): void {
      if (store.getState().live.frozen !== frozen) page({ type: "lifecycle", frozen });
    },
    /** An authenticated probe's answer, where the page accepted it. */
    host(status: VpnStatus): void {
      if (status === "checking") return;
      const changed = store.getState().host?.status !== status;
      if (changed) add({ type: "host", status });
      store.setState({ host: { status, at: clock.now() } });
    },
    /** A probe left, or ended with or without an answer the page accepted. */
    probing(probing: boolean): void {
      if (store.getState().probing !== probing) store.setState({ probing });
    },
    session(state: SessionEvidence, switched = false): void {
      if (store.getState().live.session === state && !switched) return;
      add(switched ? { type: "session", state, switched } : { type: "session", state });
    },
    error(code: string): void {
      add({ type: "error", code: ERROR_CODES.has(code) ? code : "OTHER", count: 1 });
    },
    /** Start a new window. What is true now stays true; what was counted goes. */
    clear(): void {
      const since = { at: clock.now(), mono: clock.mono() };
      store.setState((state) => ({
        events: [],
        base: state.live,
        since,
        coveredFrom: since,
        dropped: 0,
        cleared: true,
      }));
    },
  };
  return log;
}

export type ConnectionLog = ReturnType<typeof createConnectionLog>;
