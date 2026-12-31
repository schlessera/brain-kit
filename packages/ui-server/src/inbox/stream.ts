import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Logger } from "@opentelemetry/api-logs";
import type {
  ClientInboxSubscribe,
  ClientInboxUnsubscribe,
  ClientInboxResolve,
  ClientInboxSnooze,
  InboxCatchUp,
  InboxChange,
  InboxSnapshot,
  InboxView,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { isUsablePrincipal, resolvePrincipal } from "../db/principals.js";
import { deliverSerialized, type WSContext } from "../ws/clients.js";
import { MAX_WS_MESSAGE_BYTES } from "../ws/shrink.js";
import type { AuthorizationContext } from "../ws/turns.js";
import type { InboxStore, InboxStoreCatchUp, InboxStoreSnapshot } from "./store.js";
import { createInboxResolver } from "./resolve.js";

const POLL_MS = 100;
const CHANGE_BATCH = 200;
const MAX_BATCHES_PER_PUMP = 5;
const MAX_SUBSCRIPTIONS_PER_CONNECTION = 64;
/** Past this many missed changes a fresh snapshot is the cheaper answer (#6278). */
const MAX_CATCH_UP_CHANGES = 500;

export interface InboxStream {
  handleSubscribe(
    ws: WSContext,
    msg: ClientInboxSubscribe,
    authorization: AuthorizationContext,
    /** The connection declared `inboxCatchUp` (#6278). */
    catchUp?: boolean,
  ): void;
  handleUnsubscribe(ws: WSContext, msg: ClientInboxUnsubscribe): void;
  /** Optional for existing embedded hosts supplying only the durable stream. */
  handleDecision?(
    ws: WSContext,
    msg: ClientInboxResolve | ClientInboxSnooze,
    authorization: AuthorizationContext,
  ): void;
  dropConnection(ws: WSContext): void;
  dropFor(principalId: string): void;
  pump(): void;
  subscriptionCount(): number;
  close(): void;
}
interface Subscription {
  view: InboxView;
  threadId?: string;
  cursor: number;
  highWaterSeq: Record<string, number>;
}
interface Connection {
  ws: WSContext;
  authorization: AuthorizationContext;
  release: () => void;
  subscriptions: Map<string, Subscription>;
}
function key(ws: WSContext): unknown {
  return ws.raw ?? ws;
}
function scope(msg: ClientInboxSubscribe | ClientInboxUnsubscribe): string {
  return JSON.stringify([msg.view, msg.threadId ?? null]);
}
class FrameTooLarge extends Error {}

/** Whether a change concerns subscribers of `view`: an item's upsert reaches its own view only. */
const inView = (change: InboxChange, view: InboxView) =>
  change.kind !== "upsert_item" || change.item.queue === view;

/** A catch-up in as many frames as its bytes need, the last one `complete`. Built before any is sent. */
function catchUpFrames(
  { changes, highWaterSeq, cursor }: InboxStoreCatchUp,
  view: InboxView,
  sinceCursor: number,
): string[] {
  const frames: string[] = [];
  const base = (): InboxCatchUp => ({
    type: "inbox_catch_up",
    view,
    sinceCursor,
    changes: [],
    highWaterSeq: Object.create(null),
    cursor,
    ...(frames.length > 0 ? { append: true as const } : {}),
  });
  // Room for `complete`, which only the last frame carries.
  const limit = MAX_WS_MESSAGE_BYTES - Buffer.byteLength(',"complete":true');
  let frame = base();
  let bytes = Buffer.byteLength(JSON.stringify(frame));
  const add = (recordBytes: number, put: () => void) => {
    // A separator each, whether or not one is needed.
    if (bytes + recordBytes + 1 > limit) {
      frames.push(JSON.stringify(frame));
      frame = base();
      bytes = Buffer.byteLength(JSON.stringify(frame));
      if (bytes + recordBytes + 1 > limit) throw new FrameTooLarge();
    }
    put();
    bytes += recordBytes + 1;
  };
  for (const [id, seq] of Object.entries(highWaterSeq))
    add(Buffer.byteLength(`${JSON.stringify(id)}:${seq}`), () => {
      frame.highWaterSeq[id] = seq;
    });
  for (const change of changes)
    if (inView(change, view))
      add(Buffer.byteLength(JSON.stringify(change)), () => {
        frame.changes.push(change);
      });
  frames.push(JSON.stringify({ ...frame, complete: true }));
  return frames;
}

/**
 * Build every chunk before sending any: one oversized record is an explicit
 * failure. `baseline` goes on the last chunk, so a client that has it has all.
 */
function snapshotFrames(
  snapshot: InboxStoreSnapshot,
  msg: ClientInboxSubscribe,
  baseline: string | undefined,
): string[] {
  const base = (): InboxSnapshot => ({
    type: "inbox_snapshot",
    view: msg.view,
    ...(msg.threadId !== undefined ? { threadId: msg.threadId } : {}),
    threads: [],
    items: [],
    highWaterSeq: Object.create(null),
    cursor: snapshot.cursor,
  });
  const frames: string[] = [];
  let frame = base();
  let bytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
  let highWaterCount = 0;
  // Entries as well as rows are chunked: repeating an unbounded high-water map
  // in every frame would make even a one-row chunk exceed the transport cap.
  const flush = () => {
    frames.push(JSON.stringify(frame));
    frame = { ...base(), append: true };
    bytes = Buffer.byteLength(JSON.stringify(frame), "utf8");
    highWaterCount = 0;
  };
  const add = (
    put: (frame: InboxSnapshot) => void,
    recordBytes: number,
    occupied: () => boolean,
  ) => {
    let extra = recordBytes + (occupied() ? 1 : 0);
    if (bytes + extra > MAX_WS_MESSAGE_BYTES) {
      flush();
      extra = recordBytes;
    }
    if (bytes + extra > MAX_WS_MESSAGE_BYTES) throw new FrameTooLarge();
    put(frame);
    bytes += extra;
  };
  for (const [id, seq] of Object.entries(snapshot.highWaterSeq)) {
    if (msg.threadId !== undefined && id !== msg.threadId) continue;
    add(
      (f) => {
        f.highWaterSeq[id] = seq;
        highWaterCount++;
      },
      Buffer.byteLength(`${JSON.stringify(id)}:${seq}`, "utf8"),
      () => highWaterCount > 0,
    );
  }
  for (const thread of snapshot.threads) {
    if (msg.threadId !== undefined && thread.id !== msg.threadId) continue;
    add(
      (f) => {
        f.threads.push(thread);
      },
      Buffer.byteLength(JSON.stringify(thread), "utf8"),
      () => frame.threads.length > 0,
    );
  }
  for (const item of snapshot.items) {
    if (item.queue !== msg.view || (msg.threadId !== undefined && item.threadId !== msg.threadId))
      continue;
    add(
      (f) => {
        f.items.push(item);
      },
      Buffer.byteLength(JSON.stringify(item), "utf8"),
      () => frame.items.length > 0,
    );
  }
  if (baseline !== undefined) {
    const extra = Buffer.byteLength(`,"baseline":${JSON.stringify(baseline)}`);
    if (bytes + extra > MAX_WS_MESSAGE_BYTES) flush();
    frame.baseline = baseline;
  }
  flush();
  return frames;
}

/**
 * The inbox owns its frozen change log, separate from activity. The global
 * cursor scans writes from every database connection; each subscription owns
 * the transaction boundary captured with its snapshot. A later subscriber
 * must never move the scan cursor past changes still owed to an earlier one.
 */
export function createInboxStream(
  store: InboxStore,
  db: Database,
  log?: Logger,
  resolver = createInboxResolver(db, { allowedOperations: () => [] }),
): InboxStream {
  const connections = new Map<unknown, Connection>();
  /** This process's change log: a restart, and with it a restored database, starts another. */
  const lineage = randomUUID();
  let cursor = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let pumping = false;

  /** Names one account's whole view of this log; opaque to the client (#6278). */
  const baselineOf = (principalId: string, view: InboxView) =>
    createHash("sha256")
      .update(JSON.stringify([lineage, principalId, view]))
      .digest("base64url");

  function stopIfIdle(): void {
    if (connections.size === 0 && timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }
  function dropConnection(ws: WSContext): void {
    const entry = connections.get(key(ws));
    if (!entry) return;
    connections.delete(key(ws));
    entry.release();
    stopIfIdle();
  }
  function closeConnection(entry: Connection, code: number, reason: string): void {
    dropConnection(entry.ws);
    try {
      entry.ws.close?.(code, reason);
    } catch {
      /* Transport already closed. */
    }
  }
  function authorized(entry: Connection): boolean {
    const auth = entry.authorization;
    try {
      const now = Date.now();
      const principal =
        auth.valid && now < auth.expiresAt ? resolvePrincipal(db, auth.principalId) : null;
      if (principal !== null && isUsablePrincipal(principal, now)) return true;
    } catch (error) {
      log?.emit({
        severityText: "ERROR",
        body: "inbox authorization check failed",
        attributes: { error: error instanceof Error ? error.message : String(error) },
      });
    }
    auth.valid = false;
    closeConnection(entry, 1008, "Sessions invalidated");
    return false;
  }
  function send(entry: Connection, json: string, bytes = Buffer.byteLength(json, "utf8")): boolean {
    if (!authorized(entry)) return false;
    try {
      // A dropped frame leaves a gap; the client recovers by a new snapshot.
      if (!deliverSerialized(entry.ws, { json, bytes }))
        throw new Error("Socket dropped inbox frame");
      return true;
    } catch {
      closeConnection(entry, 1011, "Inbox delivery failed; reconnect");
      return false;
    }
  }
  function error(entry: Connection, code: string, message: string): void {
    const frame: ServerMessage = { type: "error", code, message };
    send(entry, JSON.stringify(frame));
  }
  function tooLarge(entry: Connection): void {
    error(
      entry,
      "INBOX_FRAME_TOO_LARGE",
      "Inbox record exceeds the frame limit; subscription stopped.",
    );
    closeConnection(entry, 1009, "Inbox record exceeds frame limit");
  }
  function subscriptionCount(): number {
    let count = 0;
    for (const entry of connections.values()) count += entry.subscriptions.size;
    return count;
  }
  function matches(sub: Subscription, change: InboxChange): boolean {
    return (
      (sub.threadId === undefined || sub.threadId === change.threadId) &&
      change.changeId > sub.cursor &&
      change.seq >
        (Object.hasOwn(sub.highWaterSeq, change.threadId) ? sub.highWaterSeq[change.threadId] : 0)
    );
  }
  function pump(): void {
    if (closed || pumping || connections.size === 0) return;
    pumping = true;
    try {
      // Check idle sockets too: revocation need not coincide with a write.
      for (const entry of [...connections.values()]) authorized(entry);
      for (let batch = 0; batch < MAX_BATCHES_PER_PUMP && connections.size > 0; batch++) {
        const changes = store.changesSince(cursor, CHANGE_BATCH);
        if (changes.length === 0) break;
        for (const change of changes) {
          for (const entry of [...connections.values()]) {
            const views = new Set<InboxView>();
            for (const sub of entry.subscriptions.values()) {
              if (!matches(sub, change)) continue;
              sub.cursor = change.changeId;
              sub.highWaterSeq[change.threadId] = change.seq;
              // Overlapping filters share a single delta per view on this connection.
              if (inView(change, sub.view)) views.add(sub.view);
            }
            for (const view of views) {
              const data = JSON.stringify({ type: "inbox_delta", view, change });
              const bytes = Buffer.byteLength(data, "utf8");
              if (bytes > MAX_WS_MESSAGE_BYTES) {
                tooLarge(entry);
                break;
              }
              if (!send(entry, data, bytes)) break;
            }
          }
          cursor = change.changeId;
        }
        if (changes.length < CHANGE_BATCH) break;
      }
    } catch (error) {
      log?.emit({
        severityText: "ERROR",
        body: "inbox change scan failed",
        attributes: { error: error instanceof Error ? error.message : String(error) },
      });
      // A failed read does not advance the cursor. The next bounded tick retries.
    } finally {
      pumping = false;
    }
  }
  /** The frames that continue a view from `sinceCursor`, or null: then a snapshot answers. */
  function continuation(
    view: InboxView,
    sinceCursor: number,
  ): { frames: string[]; cursor: number } | null {
    try {
      const found = store.catchUp(sinceCursor, MAX_CATCH_UP_CHANGES);
      return found && { frames: catchUpFrames(found, view, sinceCursor), cursor: found.cursor };
    } catch (error) {
      if (!(error instanceof FrameTooLarge)) throw error;
      return null;
    }
  }
  function handleSubscribe(
    ws: WSContext,
    msg: ClientInboxSubscribe,
    authorization: AuthorizationContext,
    catchUp = false,
  ): void {
    if (closed) return;
    const existing = connections.get(key(ws));
    const entry: Connection = existing ?? {
      ws,
      authorization,
      release: authorization.retain(),
      subscriptions: new Map(),
    };
    // Include new entries in cleanup, even when admission or snapshot fails.
    connections.set(key(ws), entry);
    if (!authorized(entry)) return;
    const subKey = scope(msg);
    if (
      !entry.subscriptions.has(subKey) &&
      entry.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION
    ) {
      error(entry, "INBOX_SUBSCRIPTION_LIMIT", "Too many inbox subscriptions on this connection.");
      return;
    }
    const wasIdle = subscriptionCount() === 0;
    const subscribed = (from: number, highWaterSeq: Record<string, number>) => {
      entry.subscriptions.set(subKey, {
        view: msg.view,
        threadId: msg.threadId,
        cursor: from,
        highWaterSeq,
      });
      if (wasIdle) cursor = from;
      if (timer === null) {
        timer = setInterval(pump, POLL_MS);
        timer.unref();
      }
    };
    // Only a whole view is ever continued: a filtered one has no baseline.
    const baseline =
      catchUp && msg.threadId === undefined
        ? baselineOf(authorization.principalId, msg.view)
        : undefined;
    if (baseline !== undefined && msg.baseline === baseline && msg.sinceCursor !== undefined) {
      const continued = continuation(msg.view, msg.sinceCursor);
      if (continued) {
        for (const frame of continued.frames) if (!send(entry, frame)) return;
        // Every later change is above this cursor, so no sequence floor is needed.
        subscribed(continued.cursor, Object.create(null));
        return;
      }
    }
    let snapshot: InboxStoreSnapshot;
    try {
      snapshot = store.snapshot();
    } catch (err) {
      if (entry.subscriptions.size === 0) dropConnection(ws);
      throw err;
    }
    if (msg.threadId !== undefined && !snapshot.threads.some((t) => t.id === msg.threadId)) {
      error(entry, "INBOX_SCOPE_NOT_FOUND", "Inbox thread is unavailable.");
      if (entry.subscriptions.size === 0) dropConnection(ws);
      return;
    }
    let frames: string[];
    try {
      frames = snapshotFrames(snapshot, msg, baseline);
    } catch (err) {
      if (err instanceof FrameTooLarge) {
        tooLarge(entry);
        return;
      }
      if (entry.subscriptions.size === 0) dropConnection(ws);
      throw err;
    }
    for (const frame of frames) if (!send(entry, frame)) return;
    subscribed(snapshot.cursor, Object.assign(Object.create(null), snapshot.highWaterSeq));
  }
  function handleUnsubscribe(ws: WSContext, msg: ClientInboxUnsubscribe): void {
    const entry = connections.get(key(ws));
    if (!entry) return;
    entry.subscriptions.delete(scope(msg));
    if (entry.subscriptions.size === 0) dropConnection(ws);
  }
  async function handleDecision(
    ws: WSContext,
    msg: ClientInboxResolve | ClientInboxSnooze,
    authorization: AuthorizationContext,
  ): Promise<void> {
    if (closed) return;
    const entry: Connection = connections.get(key(ws)) ?? {
      ws,
      authorization,
      release: () => {},
      subscriptions: new Map(),
    };
    if (!authorized(entry)) return;
    try {
      if (msg.type === "inbox_resolve") await resolver.resolveAsync(authorization.principalId, msg);
      else await resolver.snoozeAsync(authorization.principalId, msg.itemId);
      pump();
    } catch {
      error(
        entry,
        "INBOX_DECISION_REFUSED",
        "The decision could not be applied. Refresh the Action and check its current authority.",
      );
    }
  }
  function dropFor(principalId: string): void {
    for (const entry of [...connections.values()]) {
      if (entry.authorization.principalId === principalId) dropConnection(entry.ws);
    }
  }
  function close(): void {
    closed = true;
    for (const entry of [...connections.values()]) dropConnection(entry.ws);
    stopIfIdle();
  }
  return {
    handleSubscribe,
    handleUnsubscribe,
    handleDecision,
    dropConnection,
    dropFor,
    pump,
    subscriptionCount,
    close,
  };
}
