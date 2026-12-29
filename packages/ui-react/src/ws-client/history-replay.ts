import {
  historyDigestRow,
  historyDigestSession,
  INCREMENTAL_HISTORY_CAPABILITY,
  type ClientSessionResume,
  type ServerMessage,
  type ServerSessionHistory,
  type SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { BrainUiServices } from "../root.js";

/** Retained history text over every chat; one chat past it keeps none. */
const MAX_RETAINED_CHARS = 16 * 1024 * 1024;

/** Frames that change what the host will replay for a turn already in history. */
const REWRITES_TURN = new Set<ServerMessage["type"]>([
  "turn_journal",
  "usage",
  "message_blocks",
  "message_links",
  "text_delta",
  "thinking_delta",
  "tool_use_start",
  "tool_input_delta",
  "tool_use_complete",
  "tool_result",
  "result",
]);

/**
 * One complete history as the host sent it (#6277), never what the chat view
 * made of it: optimistic rows, live text and restored tools are the view's.
 * Rows are kept as text, so nothing can change them.
 */
interface Snapshot {
  sessionId: string;
  /** The connection's account key when it was received. */
  principal: string | null;
  rows: string[];
  turnIds: (string | undefined)[];
  lastUserRow: number;
  chars: number;
  /** The host's digest was checked against these rows. */
  verified: boolean;
  /** Leading rows no later frame is known to have changed. */
  stable: number;
  proof: { count: number; digest: string } | null;
  /** The status that closes the replay has not arrived. */
  open: boolean;
}

/** A reply being received, until its last row. */
interface Assembly {
  snapshot: Snapshot;
  total: number;
  digest: string;
  incremental: boolean;
}

interface Offer {
  snapshot: Snapshot;
  count: number;
  digest: string;
  /** Asked by the connection's hello (#6278), and not by a frame yet. */
  inHello?: boolean;
}
const proving = (msg: ClientSessionResume, { count, digest }: Offer): ClientSessionResume => ({
  ...msg,
  sinceIndex: count,
  headDigest: digest,
});

interface ReplaySocket {
  hello: "pending" | "received" | "absent";
  capabilities: Record<string, boolean>;
  principalKey: string | null;
}

async function sha256(text: string): Promise<string | null> {
  try {
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

const digestOf = (snapshot: Snapshot, count: number) =>
  sha256(
    historyDigestSession(snapshot.sessionId) +
      snapshot.rows
        .slice(0, count)
        .map((row) => historyDigestRow(JSON.parse(row) as SessionHistoryMessage))
        .join(""),
  );

/**
 * Incremental history (#6277). Between the socket and the rest of the client,
 * in both directions: a `session_resume` leaves with the proof of the rows
 * held here, and a reply that carries only what follows them enters as the
 * full replacing history it stands for. Nothing after this point knows the
 * difference, so replacement, live answers, cards and restoration run as they
 * do for a full replay.
 *
 * The host answers a proof only when it matches its own rows exactly, so an
 * accepted reply extends rows both sides hold. A reply this side cannot place,
 * or whose digest does not come out, asks for one full replay, and offers
 * nothing again until a full one has been verified.
 */
export function createHistoryReplay(
  root: Pick<BrainUiServices, "stores">,
  deps: {
    socket: () => ReplaySocket | null;
    /** Past the restoration's one-request rule: its request was answered, unusably. */
    requestFull: (sessionId: string) => void;
  },
) {
  const snapshots = new Map<string, Snapshot>();
  /** The one proof outstanding per session on this socket, by the snapshot it proves. */
  const offers = new Map<string, Offer>();
  const assemblies = new Map<string, Assembly>();
  /** Sessions whose unusable reply's remaining chunks are dropped. */
  const discarding = new Set<string>();
  /** Sessions that asked for a full replay and have not verified one since. */
  const fullOnly = new Set<string>();
  let disposed = false;

  const held = (snapshot: Snapshot) =>
    !disposed &&
    snapshots.get(snapshot.sessionId) === snapshot &&
    root.stores.chat.getState().buffers[snapshot.sessionId] !== undefined;

  function forget(sessionId: string): void {
    snapshots.delete(sessionId);
    offers.delete(sessionId);
    assemblies.delete(sessionId);
  }

  function reject(sessionId: string): void {
    const again = !fullOnly.has(sessionId);
    forget(sessionId);
    fullOnly.add(sessionId);
    if (again) deps.requestFull(sessionId);
  }

  async function prove(snapshot: Snapshot): Promise<void> {
    const count = snapshot.stable;
    if (count === 0) return;
    const digest = await digestOf(snapshot, count);
    if (digest && held(snapshot) && snapshot.stable === count) snapshot.proof = { count, digest };
  }

  /** Later frames changed rows from `index` on, or may have. */
  function shrink(snapshot: Snapshot, index: number): void {
    if (index < 0 || index >= snapshot.stable) return;
    snapshot.stable = index;
    snapshot.proof = null;
    if (snapshot.verified) void prove(snapshot);
  }

  function retain(snapshot: Snapshot): void {
    snapshots.delete(snapshot.sessionId);
    snapshots.set(snapshot.sessionId, snapshot);
    let chars = 0;
    for (const kept of [...snapshots.values()].reverse()) {
      chars += kept.chars;
      if (chars > MAX_RETAINED_CHARS) snapshots.delete(kept.sessionId);
    }
  }

  function add(snapshot: Snapshot, messages: readonly SessionHistoryMessage[]): void {
    for (const message of messages) {
      const row = JSON.stringify(message);
      if (message.role === "user") snapshot.lastUserRow = snapshot.rows.length;
      snapshot.rows.push(row);
      snapshot.turnIds.push(message.turnId);
      snapshot.chars += row.length;
    }
  }

  /** Check a complete reply against the host's digest, then let it be offered. */
  async function complete({ snapshot, digest, incremental }: Assembly): Promise<void> {
    assemblies.delete(snapshot.sessionId);
    snapshot.stable = snapshot.rows.length;
    retain(snapshot);
    const own = await digestOf(snapshot, snapshot.rows.length);
    if (!held(snapshot)) return;
    if (own !== digest) {
      if (own !== null && incremental) reject(snapshot.sessionId);
      else forget(snapshot.sessionId);
      return;
    }
    snapshot.verified = true;
    fullOnly.delete(snapshot.sessionId);
    if (snapshot.stable === snapshot.rows.length)
      snapshot.proof = { count: snapshot.stable, digest };
    else await prove(snapshot);
  }

  /**
   * A frame of a page (#6706), which `history-pages.ts` checks and applies. One
   * that opens a chat with every row carries their digest, and is retained as
   * a full replay is; a part of a chat proves no prefix.
   */
  function page(msg: ServerSessionHistory, sessionId: string): void {
    const assembly = assemblies.get(sessionId);
    if (msg.append) {
      if (!assembly || assembly.incremental) return;
      if (assembly.snapshot.rows.length !== msg.chunkIndex) assemblies.delete(sessionId);
      else {
        add(assembly.snapshot, msg.messages);
        if (assembly.snapshot.rows.length === assembly.total) void complete(assembly);
      }
    } else if (msg.mode === "replace" && msg.startIndex === 0 && msg.headDigest) {
      assemblies.delete(sessionId);
      snapshots.delete(sessionId);
      if (msg.totalMessages !== undefined) open(msg, null, msg.totalMessages, msg.headDigest);
    }
  }

  /** A history frame, whole again; null when it cannot be used. */
  function history(msg: ServerSessionHistory, sessionId: string): ServerSessionHistory | null {
    if (msg.pageId || msg.mode) {
      page(msg, sessionId);
      return msg;
    }
    if (msg.append) {
      if (discarding.has(sessionId)) return null;
      const assembly = assemblies.get(sessionId);
      if (!assembly) return msg;
      if (assembly.snapshot.rows.length + msg.messages.length > assembly.total) {
        if (!assembly.incremental) {
          assemblies.delete(sessionId);
          return msg;
        }
        discarding.add(sessionId);
        reject(sessionId);
        return null;
      }
      add(assembly.snapshot, msg.messages);
      if (assembly.snapshot.rows.length === assembly.total) void complete(assembly);
      return msg;
    }

    discarding.delete(sessionId);
    assemblies.delete(sessionId);
    const { incremental, unchanged, startIndex = 0, totalMessages, headDigest, ...frame } = msg;
    const partial = incremental === true || unchanged === true;
    // A host's own snapshot, or one without this: no answer to an offer, and nothing to retain.
    if (!partial && totalMessages === undefined) return msg;
    const offer = offers.get(sessionId);
    offers.delete(sessionId);
    if (!partial) {
      snapshots.delete(sessionId);
      if (totalMessages !== undefined && headDigest && startIndex === 0)
        open(frame, null, totalMessages, headDigest);
      return frame;
    }

    const usable =
      offer !== undefined &&
      held(offer.snapshot) &&
      startIndex === offer.count &&
      totalMessages !== undefined &&
      headDigest !== undefined &&
      startIndex + msg.messages.length <= totalMessages &&
      (unchanged
        ? totalMessages === startIndex && headDigest === offer.digest
        : totalMessages > startIndex);
    if (!usable) {
      discarding.add(sessionId);
      reject(sessionId);
      return null;
    }
    open(frame, { snapshot: offer.snapshot, count: startIndex }, totalMessages, headDigest);
    const prefix = offer.snapshot.rows.slice(0, startIndex);
    return {
      ...frame,
      messages: [
        ...(JSON.parse(`[${prefix.join(",")}]`) as SessionHistoryMessage[]),
        ...msg.messages,
      ],
    };
  }

  /** Start a reply's assembly at its first frame, after the rows it extends. */
  function open(
    first: ServerSessionHistory,
    base: { snapshot: Snapshot; count: number } | null,
    total: number,
    digest: string,
  ): void {
    const rows = base ? base.snapshot.rows.slice(0, base.count) : [];
    const snapshot: Snapshot = {
      sessionId: first.sessionId!,
      principal: deps.socket()?.principalKey ?? null,
      rows,
      turnIds: base ? base.snapshot.turnIds.slice(0, base.count) : [],
      lastUserRow: base && base.snapshot.lastUserRow < base.count ? base.snapshot.lastUserRow : -1,
      chars: rows.reduce((sum, row) => sum + row.length, 0),
      verified: false,
      stable: 0,
      proof: null,
      open: true,
    };
    add(snapshot, first.messages);
    const assembly = { snapshot, total, digest, incremental: base !== null };
    if (snapshot.rows.length < total) assemblies.set(snapshot.sessionId, assembly);
    else if (snapshot.rows.length === total) void complete(assembly);
  }

  /** What a resume of this session may prove on this socket now. */
  function offerable(sessionId: string): Offer | null {
    const socket = deps.socket();
    if (
      !socket ||
      fullOnly.has(sessionId) ||
      socket.hello === "absent" ||
      // Before the hello the host is unknown: one without this ignores the
      // proof, and one that greets another account drops the snapshot.
      (socket.hello === "received" &&
        (socket.capabilities[INCREMENTAL_HISTORY_CAPABILITY] !== true ||
          // This page can ask before `receive` has seen who greeted it.
          (snapshots.get(sessionId)?.principal ?? socket.principalKey) !== socket.principalKey))
    )
      return null;
    const made = offers.get(sessionId);
    // The request the hello predicted proves the same rows: it is the same one.
    if (made) return made.inHello && held(made.snapshot) ? made : null;
    const snapshot = snapshots.get(sessionId);
    const proof = snapshot?.verified ? snapshot.proof : null;
    return snapshot && proof && held(snapshot) ? { snapshot, ...proof } : null;
  }

  const stop = root.stores.chat.subscribe((state, previous) => {
    if (state.buffers === previous.buffers) return;
    for (const sessionId of snapshots.keys()) if (!state.buffers[sessionId]) forget(sessionId);
  });

  function clear(): void {
    snapshots.clear();
    fullOnly.clear();
    connectionChanged();
  }

  /** Nothing asked or half-received on one socket belongs to the next. */
  function connectionChanged(): void {
    offers.clear();
    assemblies.clear();
    discarding.clear();
    fullOnly.clear();
  }

  return {
    connectionChanged,
    clear,
    /** The chat was deleted here: none of its rows are kept. */
    forget,
    dispose(): void {
      disposed = true;
      stop();
      clear();
    },
    /** Send a resume, with the proof of what is held when there is one. */
    resume(msg: ClientSessionResume, send: (message: ClientSessionResume) => boolean): boolean {
      const offer = offerable(msg.sessionId);
      if (!offer) return send(msg);
      const sent = send(proving(msg, offer));
      if (sent) offers.set(msg.sessionId, { ...offer, inHello: false });
      return sent;
    },
    /** The resume a connection's hello carries (#6278), ahead of the one `resume` sends. */
    inHello(msg: ClientSessionResume, principalKey: string): ClientSessionResume {
      const offer = offerable(msg.sessionId);
      if (offer?.snapshot.principal !== principalKey) return msg;
      offers.set(msg.sessionId, { ...offer, inHello: true });
      return proving(msg, offer);
    },
    /** Every inbound frame, first: what the rest of the client should see, or null for nothing. */
    receive(msg: ServerMessage): ServerMessage | null {
      if (msg.type === "server_hello") {
        // Another login of the page's account is another key: nothing it did not read itself is reused.
        for (const snapshot of [...snapshots.values()])
          if (snapshot.principal !== (msg.principalKey ?? null))
            snapshots.delete(snapshot.sessionId);
        return msg;
      }
      const { sessionId, turnId } = msg as { sessionId?: string; turnId?: string };
      if (!sessionId) return msg;
      // A deleted chat's late rows are neither kept nor asked for again; nothing after this shows them.
      if (root.stores.deletions.blocked(sessionId)) {
        forget(sessionId);
        return msg;
      }
      if (msg.type === "session_history") return history(msg, sessionId);
      if (msg.type === "chat_retired" || (msg.type === "error" && msg.code === "SESSION_NOT_FOUND"))
        forget(sessionId);
      if (msg.type === "error" && msg.code === "SESSION_LOAD_ERROR") offers.delete(sessionId);
      const assembly = assemblies.get(sessionId);
      if (msg.type === "status" && msg.status !== "queued" && assembly) {
        // The host closed a reply that is still short of its own count.
        assemblies.delete(sessionId);
        if (assembly.incremental) reject(sessionId);
        return msg;
      }
      const snapshot = snapshots.get(sessionId);
      if (!snapshot) return msg;
      if (msg.type === "status" && msg.status !== "queued" && snapshot.open) {
        snapshot.open = false;
        // The rows of a turn still running are not final.
        if (msg.status === "thinking" || msg.status === "tool_executing")
          shrink(snapshot, snapshot.lastUserRow);
      }
      if (turnId && REWRITES_TURN.has(msg.type)) shrink(snapshot, snapshot.turnIds.indexOf(turnId));
      return msg;
    },
  };
}

export type HistoryReplay = ReturnType<typeof createHistoryReplay>;
