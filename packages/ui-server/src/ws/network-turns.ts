import { countNetworkTurnEntry, type NetworkTurnEntry } from "@schlessera/brain-ui-sdk/internal";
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
/** Settled tallies whose last write failed, kept in memory until a later write works. */
const MAX_HELD = 200;
/** Settled turns remembered so that a request settling after its turn joins the stored tally. */
const MAX_SETTLED_IDS = 500;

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
  readonly #settledIds = new Set<string>();

  constructor(
    private readonly store: NetworkTurnStore,
    private readonly send: (principalId: string | null, frame: ServerNetworkTurns) => void,
  ) {}

  /** Count one settled request. */
  record(turn: NetworkTurnRef, entry: NetworkTurnEntry): void {
    const state = this.#state(turn);
    state.sessionId = turn.sessionId ?? state.sessionId;
    state.tally = countNetworkTurnEntry(state.tally, entry);
    state.unsent = state.unstored = true;
    if (state.settled) this.#flush(state);
    else if (!state.timer) this.#tick(state);
  }

  /** The turn ended: store its last count as complete. */
  end(turnId: string, sessionId: string | null): void {
    this.#settledIds.delete(turnId);
    this.#settledIds.add(turnId);
    if (this.#settledIds.size > MAX_SETTLED_IDS)
      this.#settledIds.delete(this.#settledIds.values().next().value!);
    const state = this.#turns.get(turnId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.sessionId = sessionId ?? state.sessionId;
    state.settled = state.unstored = true;
    // A chat that never got a session has nowhere to keep it, and no reader.
    if (state.sessionId === null) this.#turns.delete(turnId);
    else this.#flush(state);
  }

  /** Every turn of the session that used the network, oldest first, in frames of bounded size. */
  frames(sessionId: string): ServerNetworkTurns[] {
    const turns = new Map<string, NetworkTurnTally>();
    for (const { tally, settled } of this.store.readNetworkTurns(sessionId) ?? [])
      turns.set(tally.turnId, settled ? tally : { ...tally, incomplete: true });
    for (const state of this.#turns.values())
      if (state.sessionId === sessionId) turns.set(state.tally.turnId, state.tally);
    const frames: ServerNetworkTurns[] = [];
    let bytes = Infinity;
    for (const tally of turns.values()) {
      const size = jsonBytes(tally) + 1;
      if (bytes + size > HISTORY_CHUNK_BYTES) {
        frames.push({ type: "network_turns", sessionId, turns: [] });
        bytes = 0;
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

  #state(turn: NetworkTurnRef): TurnState {
    const existing = this.#turns.get(turn.turnId);
    if (existing) return existing;
    const settled = this.#settledIds.has(turn.turnId);
    const state: TurnState = {
      tally: (settled && this.#storedTally(turn)) || {
        turnId: turn.turnId,
        sites: [],
        exceptions: [],
      },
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

  /** A settled turn's stored count, or an empty one marked incomplete when it cannot be read. */
  #storedTally({ turnId, sessionId }: NetworkTurnRef): NetworkTurnTally | undefined {
    const rows = sessionId === null ? undefined : this.store.readNetworkTurns(sessionId);
    if (!rows) return { turnId, sites: [], exceptions: [], incomplete: true };
    const row = rows.find(({ tally }) => tally.turnId === turnId);
    return row && !row.settled ? { ...row.tally, incomplete: true } : row?.tally;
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
        // Newest last, so the next working write retries the one waiting longest.
        this.#turns.delete(turnId);
        this.#turns.set(turnId, state);
        this.#evictHeld();
        return;
      }
      if (state.unstored) return this.#persist(state, sessionId);
      if (state.settled) this.#turns.delete(turnId);
      const held = this.#held()[0];
      if (held?.sessionId) this.#persist(held, held.sessionId);
    });
  }

  #held(): TurnState[] {
    return [...this.#turns.values()].filter((s) => s.settled && s.unstored && !s.storing);
  }

  #evictHeld(): void {
    for (const state of this.#held().slice(0, -MAX_HELD)) this.#turns.delete(state.tally.turnId);
  }
}
