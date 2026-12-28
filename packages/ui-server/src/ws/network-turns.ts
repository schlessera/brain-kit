import {
  addNetworkTurnTally,
  countNetworkTurnEntry,
  type NetworkTurnEntry,
} from "@schlessera/brain-ui-sdk/internal";
import type {
  NetworkApprovalScope,
  NetworkTurnTally,
  ServerNetworkTurns,
  ToolResolutionExpiryCause,
} from "@schlessera/brain-ui-sdk/protocol";
import type { SessionCatalog } from "./session-catalog.js";
import { HISTORY_CHUNK_BYTES, jsonBytes } from "./shrink.js";

/** How often one running turn's tally is sent and stored while connections keep arriving. */
const FLUSH_MS = 250;
/** Settled tallies whose last read or write failed, kept in memory until one works. */
const MAX_HELD = 200;
/** How soon a kept tally is tried again when no other turn's write brings it along. */
const RETRY_MS = 30_000;

/** How a settled Network card counts: what allowed the request, or the outcome that kept it from running. */
export function networkCardEntry(record: {
  outcome: "granted" | "denied" | "expired";
  networkScope?: NetworkApprovalScope;
  expiryCause?: ToolResolutionExpiryCause;
  network?: { host?: string; rule?: true };
}): NetworkTurnEntry {
  const host = record.network?.host;
  if (record.outcome === "granted")
    return {
      allowedBy: record.networkScope ?? (record.network?.rule ? "rule" : "unscoped"),
      host,
    };
  if (record.outcome === "denied") return { outcome: "denied", host };
  return {
    outcome: record.expiryCause === "operation_cancelled" ? "withdrawn" : "expired",
    host,
  };
}

/** The turn a Network request belongs to, as known when the request settled. */
export interface NetworkTurnRef {
  turnId: string;
  sessionId: string | null;
  principalId: string | null;
}

type NetworkTurnStore = Required<Pick<SessionCatalog, "recordNetworkTurn" | "readNetworkTurns">>;

export const keepsNetworkTurns = (
  catalog: SessionCatalog,
): catalog is SessionCatalog & NetworkTurnStore =>
  !!catalog.recordNetworkTurn && !!catalog.readNetworkTurns;

interface TurnState {
  tally: NetworkTurnTally;
  /** `tally` is only what settled after the turn, and has yet to join the stored one. */
  late: boolean;
  sessionId: string | null;
  principalId: string | null;
  settled: boolean;
  /** Counts not yet sent to clients, and not yet stored. */
  unsent: boolean;
  unstored: boolean;
  storing: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * What each turn's Network requests came to (#6570), for the one line the chat
 * shows at the turn. The memory copy of a turn is authoritative until its last
 * write is stored; the stored row serves later resumes. Nothing here is on a
 * connection's path: recording never throws, waits or answers, so a failed
 * write can neither allow nor block one. It leaves the counts marked as a
 * lower bound instead of passing them off as complete.
 */
export class NetworkTurns {
  readonly #turns = new Map<string, TurnState>();
  /** The turns that run now. A request of any other turn is late: its count starts from the stored one. */
  readonly #running = new Set<string>();
  #retry: ReturnType<typeof setTimeout> | null = null;
  #closed = false;

  constructor(
    private readonly store: NetworkTurnStore,
    private readonly send: (principalId: string | null, frame: ServerNetworkTurns) => void,
  ) {}

  /** The turn starts, so nothing of it is stored yet. */
  begin(turnId: string): void {
    this.#running.add(turnId);
  }

  /** Count one settled request. */
  record(turn: NetworkTurnRef, entry: NetworkTurnEntry): void {
    const state = this.#state(turn);
    state.sessionId = turn.sessionId ?? state.sessionId;
    state.tally = countNetworkTurnEntry(state.tally, entry);
    state.unsent = state.unstored = true;
    if (state.settled) this.#settle(state);
    else if (!state.timer) this.#tick(state);
  }

  /** The turn's chat got its session: what was counted before that can be sent and stored. */
  bindSession(turnId: string, sessionId: string): void {
    const state = this.#turns.get(turnId);
    if (!state || state.sessionId === sessionId) return;
    state.sessionId = sessionId;
    this.#flush(state);
  }

  /** The turn ended: store its last count as complete. */
  end(turnId: string, sessionId: string | null): void {
    this.#running.delete(turnId);
    const state = this.#turns.get(turnId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.sessionId = sessionId ?? state.sessionId;
    state.settled = state.unstored = true;
    this.#settle(state);
  }

  /** Every turn of the session that used the network, oldest first, in frames of bounded size. */
  frames(sessionId: string): ServerNetworkTurns[] {
    const turns = new Map<string, NetworkTurnTally>();
    const stored = this.store.readNetworkTurns(sessionId);
    // Counts that cannot be read are not the same as none, though no turn can be named for them.
    const missing: NetworkTurnTally = { turnId: "", sites: [], exceptions: [], incomplete: true };
    if (!stored) turns.set("", missing);
    for (const { tally, settled } of stored ?? [])
      turns.set(tally.turnId, settled ? tally : { ...tally, incomplete: true });
    for (const state of this.#turns.values()) {
      if (state.sessionId !== sessionId) continue;
      const { turnId } = state.tally;
      if (this.#join(state)) turns.set(turnId, state.tally);
      // What the stored tally lacks is known here, though not what it says.
      else {
        const known = turns.get(turnId) ?? { turnId, sites: [], exceptions: [] };
        turns.set(turnId, { ...known, incomplete: true });
      }
    }
    const frames: ServerNetworkTurns[] = [];
    let bytes = Infinity;
    let reportedGap = false;
    for (let tally of turns.values()) {
      let size = jsonBytes(tally) + 1;
      // A single unreadable tally cannot justify an oversized first batch.
      // Report the same one gap as a failed read and retain other turns.
      if (size + 1 > HISTORY_CHUNK_BYTES || tally === missing) {
        if (reportedGap) continue;
        reportedGap = true;
        tally = missing;
        size = jsonBytes(tally) + 1;
      }
      if (bytes + size > HISTORY_CHUNK_BYTES) {
        frames.push({ type: "network_turns", sessionId, turns: [] });
        bytes = 1; // Each size includes a comma, so one bracket remains to count.
      }
      frames.at(-1)!.turns.push(tally);
      bytes += size;
    }
    return frames;
  }

  /** The chat was deleted: drop what memory still holds of it. */
  forget(sessionId: string): void {
    for (const [turnId, state] of this.#turns)
      if (state.sessionId === sessionId) {
        if (state.timer) clearTimeout(state.timer);
        this.#turns.delete(turnId);
      }
  }

  /** The host stops: turns that still end store their last count once, and nothing is tried again. */
  close(): void {
    this.#closed = true;
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
  }

  #state(turn: NetworkTurnRef): TurnState {
    const existing = this.#turns.get(turn.turnId);
    if (existing) return existing;
    const settled = !this.#running.has(turn.turnId);
    const state: TurnState = {
      tally: { turnId: turn.turnId, sites: [], exceptions: [] },
      late: settled,
      sessionId: turn.sessionId,
      principalId: turn.principalId,
      settled,
      unsent: false,
      unstored: false,
      storing: false,
      timer: null,
    };
    this.#turns.set(turn.turnId, state);
    return state;
  }

  /**
   * Late requests join their turn's stored tally. False while that one cannot
   * be read: a count started from nothing would replace it.
   */
  #join(state: TurnState): boolean {
    if (!state.late) return true;
    const { turnId } = state.tally;
    const rows = state.sessionId === null ? [] : this.store.readNetworkTurns(state.sessionId);
    if (!rows) return false;
    const row = rows.find(({ tally }) => tally.turnId === turnId);
    if (row)
      state.tally = addNetworkTurnTally(
        row.settled ? row.tally : { ...row.tally, incomplete: true },
        state.tally,
      );
    state.late = false;
    return true;
  }

  /** Flush a turn that has ended. A chat that never got a session has nowhere to keep it, and no reader. */
  #settle(state: TurnState): void {
    if (state.sessionId === null) this.#turns.delete(state.tally.turnId);
    else this.#flush(state);
  }

  /** Flush now, then at most once per interval while counts keep changing. */
  #tick(state: TurnState): void {
    this.#flush(state);
    state.timer = setTimeout(() => {
      state.timer = null;
      if (state.unsent) this.#tick(state);
    }, FLUSH_MS);
    state.timer.unref?.();
  }

  #flush(state: TurnState): void {
    const { sessionId } = state;
    if (sessionId === null) return;
    if (!this.#join(state)) return this.#hold(state);
    if (state.unsent) {
      state.unsent = false;
      this.send(state.principalId, { type: "network_turns", sessionId, turns: [state.tally] });
    }
    this.#persist(state, sessionId);
  }

  #persist(state: TurnState, sessionId: string): void {
    if (state.storing || !state.unstored) return;
    state.storing = true;
    state.unstored = false;
    const { turnId } = state.tally;
    void this.store.recordNetworkTurn(sessionId, state.tally, state.settled).then((stored) => {
      state.storing = false;
      if (this.#turns.get(turnId) !== state) return;
      if (!stored) {
        const newer = state.unstored;
        state.unstored = true;
        if (newer) return this.#persist(state, sessionId);
        return this.#hold(state);
      }
      if (state.unstored) return this.#persist(state, sessionId);
      if (state.settled) this.#turns.delete(turnId);
      const held = this.#held()[0];
      if (held) this.#flush(held);
    });
  }

  #held(): TurnState[] {
    return [...this.#turns.values()].filter((s) => s.settled && s.unstored && !s.storing);
  }

  /**
   * Keep what could not be joined or stored, newest last, so the one waiting
   * longest is tried first: by the next working write, or by the clock when
   * none follows.
   */
  #hold(state: TurnState): void {
    const { turnId } = state.tally;
    this.#turns.delete(turnId);
    this.#turns.set(turnId, state);
    const held = this.#held();
    for (const old of held.slice(0, -MAX_HELD)) this.#turns.delete(old.tally.turnId);
    if (this.#closed || this.#retry || !held.length) return;
    this.#retry = setTimeout(() => {
      this.#retry = null;
      const [next] = this.#held();
      if (next) this.#flush(next);
    }, RETRY_MS);
    this.#retry.unref?.();
  }
}
