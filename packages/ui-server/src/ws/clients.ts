import { legacyBudget } from "../brain/budget-coverage.js";
import { BUDGET_COMPUTE_CAPABILITY, type ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { deltaFragment, DeltaLane, type DeltaFragment } from "./delta-lane.js";
import { MAX_WS_MESSAGE_BYTES, shrinkAndSerialize } from "./shrink.js";

/**
 * Minimal structural view of a live socket — all we need to write to it.
 * `raw` is the underlying Bun ServerWebSocket when hono's Bun adapter built
 * the context; its `send` RETURNS a status instead of throwing.
 */
export type WSContext = {
  send: (data: string, options?: { compress: boolean }) => void;
  close?: (code?: number, reason?: string) => void;
  raw?: unknown;
};

interface AttachedClient {
  ws: WSContext;
  principalId: string;
  onRemove?: () => void;
  /** Opt-in flags this connection declared in `client_hello`. */
  capabilities?: Readonly<Record<string, boolean>>;
  /** Frames for a capability this connection has not declared or left out yet. */
  held?: { msg: ServerMessage; capability: string }[];
}

/** More than this, and the connection is closed: its next one reads everything afresh. */
const MAX_HELD_FRAMES = 100;
const HELD_FRAMES_CLOSE_CODE = 1013;

function canSendRaw(raw: unknown): raw is { send: (data: string, compress: boolean) => unknown } {
  return typeof raw === "object" && raw !== null && "send" in raw && typeof raw.send === "function";
}

/** Only these live frames carry budget receipts. History is projected before chunking. */
function legacyBudgetFrame(msg: ServerMessage): ServerMessage {
  if (msg.type === "usage" && msg.budget) {
    const budget = legacyBudget(msg.budget);
    if (budget !== msg.budget) return { ...msg, budget };
  }
  if (msg.type === "turn_journal" && msg.journal.budget) {
    const budget = legacyBudget(msg.journal.budget);
    if (budget !== msg.journal.budget) return { ...msg, journal: { ...msg.journal, budget } };
  }
  return msg;
}

// Hono forwards options.compress to Bun. One-argument structural sockets
// ignore the options. Small frames skip stateless codec work and overhead.
const MIN_DEFLATE_BYTES = 256;
function checkedCompression(bytes: number) {
  // A protocol identifier cannot be shortened safely. Surface the same
  // per-send failure as an adapter refusal, including on the raw Bun path.
  if (bytes > MAX_WS_MESSAGE_BYTES) throw new RangeError("WebSocket frame exceeds byte limit");
  return bytes >= MIN_DEFLATE_BYTES;
}
/**
 * The outbound order of each attached socket, by its raw identity. Every write
 * goes through `sendSerialized` or `deliverSerialized`, which send the text a
 * lane holds first, so a direct send, a history chunk or another stream's frame
 * never overtakes it (#6279).
 */
const lanes = new WeakMap<object, DeltaLane>();
const laneOf = (ws: { raw?: unknown }) => lanes.get((ws.raw ?? ws) as object);

export function sendSerialized(
  ws: { send(data: string, options?: { compress: boolean }): void; raw?: unknown },
  { json, bytes }: { json: string; bytes: number },
) {
  laneOf(ws)?.flush();
  ws.send(json, { compress: checkedCompression(bytes) });
}

/** A session's history was replaced on this socket: its next journal frame goes out whatever it says. */
export function forgetJournal(ws: WSContext, sessionId: string): void {
  laneOf(ws)?.forgetJournal(sessionId);
}

/**
 * Send a serialized frame and learn whether Bun took it. Bun's ServerWebSocket
 * reports a dropped write by RETURNING 0 (closed connection or a full queue)
 * rather than throwing, and hono's WSContext.send discards that status, so
 * write through the raw socket where one exists. -1 is backpressure: the frame
 * is queued, not lost, and counts as delivered.
 */
export function deliverSerialized(
  ws: WSContext,
  payload: { json: string; bytes: number },
): boolean {
  laneOf(ws)?.flush();
  return write(ws, payload);
}

function write(ws: WSContext, payload: { json: string; bytes: number }): boolean {
  if (canSendRaw(ws.raw)) return ws.raw.send(payload.json, checkedCompression(payload.bytes)) !== 0;
  ws.send(payload.json, { compress: checkedCompression(payload.bytes) });
  return true;
}

/** Serialize + size-bound a frame, then send it to one specific socket. */
export function sendTo(ws: WSContext, msg: ServerMessage): void {
  const payload = shrinkAndSerialize(msg);
  sendSerialized(ws, payload);
  laneOf(ws)?.sent(msg, payload.json);
}

/**
 * Which attached connections one fan-out reaches (#4594): one principal's
 * connections, those of every principal a predicate admits, or, for host-wide
 * state that carries no turn's or session's material, `EVERY_CONNECTION`.
 * `broadcast` requires one, so a new fan-out cannot reach every account by
 * leaving it out.
 */
export const EVERY_CONNECTION = Symbol("every connection");
type BroadcastAudience = string | ((principalId: string) => boolean) | typeof EVERY_CONNECTION;

function admits(audience: BroadcastAudience, principalId: string): boolean {
  if (audience === EVERY_CONNECTION) return true;
  return typeof audience === "string" ? audience === principalId : audience(principalId);
}

/**
 * The set of currently-attached client sockets belonging to ONE WsHost. A
 * turn's streamed output fans out to the sockets of its account (#4594), host
 * state to all of them. (Previously the server held a single `activeWs`, so a
 * second connection silently orphaned the first — and later a module-global
 * set, which would have cross-wired two coexisting app instances.)
 */
export class ClientSet {
  // Hono creates a new WSContext for every Bun open/message/close callback.
  // The raw socket remains stable across those wrappers, so it is the identity
  // that admission and removal must share.
  private readonly clients = new Map<unknown, AttachedClient>();

  constructor(
    readonly maxConnections: number = 32,
    private readonly invalidateAuthorizations: (
      principalIds: ReadonlySet<string>,
    ) => void = () => {},
  ) {}

  add(ws: WSContext, principalId: string, options?: { onRemove?: () => void }): boolean {
    const identity = ws.raw ?? ws;
    if (!this.clients.has(identity) && this.clients.size >= this.maxConnections) return false;
    this.release(identity);
    this.clients.set(identity, { ws, principalId, ...options });
    lanes.set(identity as object, new DeltaLane((payload) => write(ws, payload)));
    return true;
  }

  remove(ws: WSContext): void {
    const identity = ws.raw ?? ws;
    const client = this.clients.get(identity);
    this.clients.delete(identity);
    this.release(identity);
    client?.onRemove?.();
  }

  /** Text still held for a socket that leaves is not written, and its timer ends. */
  private release(identity: unknown): void {
    lanes.get(identity as object)?.cancel();
    lanes.delete(identity as object);
  }

  /**
   * Record what a connection declared in `client_hello`. Negotiated frames
   * (`tool_resolution`) go only to connections that asked for them. Frames
   * held for this declaration are sent now, or dropped when it leaves them out.
   */
  setCapabilities(
    ws: WSContext,
    capabilities: Readonly<Record<string, boolean>> | undefined,
  ): void {
    const client = this.clients.get(ws.raw ?? ws);
    if (!client) return;
    client.capabilities = { ...(capabilities ?? {}) };
    const held = client.held ?? [];
    client.held = undefined;
    for (const { msg, capability } of held)
      if (client.capabilities[capability] === true) this.send(ws, msg);
  }

  /** Whether this socket declared one opt-in capability. */
  declares(ws: WSContext, capability: string): boolean {
    return this.clients.get(ws.raw ?? ws)?.capabilities?.[capability] === true;
  }

  count(): number {
    return this.clients.size;
  }

  /** Whether another distinct socket can be admitted without exceeding the cap. */
  hasCapacity(): boolean {
    return this.clients.size < this.maxConnections;
  }

  /** Whether any socket is attached, or with `audience`, any socket of a principal it admits. */
  hasClients(audience: BroadcastAudience = EVERY_CONNECTION): boolean {
    for (const client of this.clients.values())
      if (admits(audience, client.principalId)) return true;
    return false;
  }

  /** The principals with at least one attached socket, each once. */
  principalIds(): string[] {
    return [...new Set([...this.clients.values()].map((client) => client.principalId))];
  }

  /** Whether any attached socket of `principalId` declared `capability`. */
  anyDeclares(capability: string, principalId?: string): boolean {
    for (const client of this.clients.values()) {
      if (principalId !== undefined && client.principalId !== principalId) continue;
      if (client.capabilities?.[capability] === true) return true;
    }
    return false;
  }

  /**
   * Close and forget only sockets admitted for one principal.
   */
  closeFor(principalId: string, code: number, reason: string): void {
    const closing: AttachedClient[] = [];
    // Same boundary as closeAll: invalidate through the coordinator FIRST,
    // while the socket-owned references still make every pending dispatch
    // discoverable. Releasing them first would let a frame parsed before this
    // call start a turn after it — measured as 0 starts before this became a
    // registry, 1 after.
    this.invalidateAuthorizations(new Set([principalId]));
    for (const [identity, client] of this.clients) {
      if (client.principalId !== principalId) continue;
      this.clients.delete(identity);
      this.release(identity);
      client.onRemove?.();
      closing.push(client);
    }
    for (const { ws } of closing) {
      try {
        ws.close?.(code, reason);
      } catch {
        // Best effort per socket; revocation of sibling sockets must continue.
      }
    }
  }

  /**
   * Close and forget every attached socket. The set is cleared before close
   * callbacks can run, and one broken socket cannot prevent the others from
   * being invalidated.
   */
  closeAll(code: number, reason: string): void {
    const clients = [...this.clients.values()];
    // Forced closure is also an authorization boundary. Invalidate through
    // the coordinator while socket-owned references still keep every pending
    // dispatch discoverable; the loop below remains transport cleanup only.
    this.invalidateAuthorizations(new Set(clients.map((client) => client.principalId)));
    for (const identity of this.clients.keys()) this.release(identity);
    this.clients.clear();
    for (const client of clients) client.onRemove?.();
    for (const { ws } of clients) {
      try {
        ws.close?.(code, reason);
      } catch {
        // Best effort per socket; revocation of the remaining clients must
        // continue even when one adapter throws during close.
      }
    }
  }

  send(ws: WSContext, msg: ServerMessage): void {
    sendTo(ws, this.declares(ws, BUDGET_COMPUTE_CAPABILITY) ? msg : legacyBudgetFrame(msg));
  }

  /**
   * Send a frame to every attached client `audience` admits. Serializes once per variant.
   * A streamed fragment may wait up to 25 ms for more of the same text (`DeltaLane`).
   * A failing socket is skipped (its `onClose` will prune it) so one dead peer
   * can't block delivery to the others; `onSendError` lets the owner count the
   * skip.
   */
  broadcast(
    msg: ServerMessage,
    audience: BroadcastAudience,
    options: {
      onSendError?: (err: unknown) => void;
      /** Only connections that declared this `client_hello` capability. */
      requiredCapability?: string;
      /**
       * Keep the frame for a connection whose `client_hello` has not arrived.
       * For a fact the client would otherwise learn only by reconnecting: what
       * it read before that hello may already be out of date.
       */
      holdUntilDeclared?: boolean;
    } = {},
  ): void {
    if (this.clients.size === 0) return;
    const { onSendError, requiredCapability, holdUntilDeclared } = options;
    let legacy: ServerMessage | undefined;
    let current: ReturnType<typeof shrinkAndSerialize<ServerMessage>> | undefined;
    let fallback: ReturnType<typeof shrinkAndSerialize<ServerMessage>> | undefined;
    // One fragment for every socket: a delta has no legacy variant.
    let fragment: DeltaFragment | null | undefined;
    for (const client of this.clients.values()) {
      const { ws, capabilities, principalId } = client;
      if (!admits(audience, principalId)) continue;
      if (holdUntilDeclared && requiredCapability !== undefined && !capabilities) {
        const held = (client.held ??= []);
        if (held.length < MAX_HELD_FRAMES) held.push({ msg, capability: requiredCapability });
        else {
          this.remove(ws);
          ws.close?.(HELD_FRAMES_CLOSE_CODE, "Reconnect to refresh");
        }
        continue;
      }
      if (requiredCapability !== undefined && capabilities?.[requiredCapability] !== true) continue;
      if (
        msg.type === "dialogue_history" &&
        !capabilities?.dialogueTools &&
        msg.records.some((r) => r.evidence.kind === "tool")
      )
        continue;
      const variant =
        capabilities?.[BUDGET_COMPUTE_CAPABILITY] === true
          ? msg
          : (legacy ??= legacyBudgetFrame(msg));
      const payload =
        variant === msg
          ? (current ??= shrinkAndSerialize(msg))
          : (fallback ??= shrinkAndSerialize(variant));
      const lane = laneOf(ws);
      if (lane?.repeats(msg, payload.json)) continue;
      // One cut to size is a text of its own, never part of another.
      fragment ??= payload.value === msg ? deltaFragment(payload) : null;
      if (fragment && lane?.hold(fragment, onSendError)) continue;
      try {
        // A fragment that opens a window has sent what waited before it.
        if (!(fragment ? write : deliverSerialized)(ws, payload)) {
          onSendError?.(new Error("send dropped: connection closed"));
        } else lane?.sent(msg, payload.json);
      } catch (err) {
        // Drop; the socket's onClose handler removes it from the set.
        onSendError?.(err);
      }
    }
  }
}
