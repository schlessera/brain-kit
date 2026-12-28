import { createStore } from "zustand/vanilla";
import { z } from "zod";
import {
  CHAT_DELETION_CAPABILITY,
  SESSION_NOT_FOUND,
  type ChatDeletionRequest,
  type ChatDeletionRefusal,
  type ServerChatRetired,
  type ServerHello,
} from "@schlessera/brain-ui-sdk/protocol";
import type { StoreEnvironment } from "./store-environment.js";
import { sessionPageReader, type ListedSession } from "./session-list-state.js";

const id = z.string().min(1).max(2048);
const outcome = z.enum(["pending", "partial", "unknown", "removed"]);
const retained = [
  "independent_content",
  "effects_and_audit",
  "provider_copies",
  "backups",
  "offline_devices",
] as const;
const receipt = z
  .object({
    operationId: id,
    generation: z.int().positive(),
    status: outcome,
    stores: z.object({
      native: outcome.optional(),
      dialogue: outcome,
      tasks: outcome,
      projections: outcome,
      drafts: outcome,
    }),
    retained: z.array(z.enum(retained)),
  })
  .refine(
    (r) =>
      retained.every((k) => r.retained.includes(k)) &&
      (r.status !== "removed" || Object.values(r.stores).every((v) => v === "removed")),
  );

// Pick known fields at both boundaries. Neither the host's free text nor
// anything the browser stored beside these facts belongs in recovery.
const record = z.object({
  operationId: z.uuid(),
  target: z.union([z.strictObject({ sessionId: id }), z.strictObject({ historyOwnerId: id })]),
  expected: z.object({ backendId: id.nullable(), generation: z.int().positive() }),
  requestedAt: z.int(),
  device: z.literal("this device"),
  lastAsked: z.int().optional(),
  closed: z.int().optional(),
  receipt: receipt.optional(),
});
export type DeletionOperation = z.infer<typeof record> & { asking?: boolean };
export type Refusal = ChatDeletionRefusal | "invalid" | "offline";
export type Review = {
  session: ListedSession;
  owner: string;
  login: string;
  principal: string;
  expected: ChatDeletionRequest["expected"];
};
type Hooks = {
  purge(key: string, local: boolean, confirmed: boolean): void;
  retainedKeys(): string[];
  refresh(switched?: boolean): void;
  resume(key: string): void;
  readOwner(key: string, replace: boolean): void;
};
export interface DeletionState {
  /** A replacement login can have the same key as an earlier login. */
  loginEpoch: number;
  principal: string | null;
  reviewing: boolean;
  closedKey: string | null;
  operations: DeletionOperation[];
  notice: string | null;
  /** A closed active chat in another tab has no composer. */
  closedView: "closed" | "removed" | "other" | "unconfirmed" | null;
  validating: ReadonlySet<string>;
  previousLogin: ReadonlySet<string>;
}

const targetKey = (target: ChatDeletionRequest["target"]) =>
  "sessionId" in target ? target.sessionId : `dialogue:${target.historyOwnerId}`;

const refusals: Record<ChatDeletionRefusal, number> = {
  unauthorized: 403,
  unavailable: 404,
  busy: 409,
  unsupported: 409,
  stale: 409,
};

/** The root's lifetime fence precedes every projection, including the list.
 * A local unanswered request hides its target but is never evidence of retirement.
 * Only a host receipt, retirement frame or the history route's specific 404 is. */
export function createChatDeletions(env: StoreEnvironment) {
  const state = createStore<DeletionState>(() => ({
    loginEpoch: 0,
    principal: null,
    reviewing: false,
    closedKey: null,
    operations: [],
    notice: null,
    closedView: null,
    validating: new Set(),
    previousLogin: new Set(),
  }));
  let hooks: Hooks | undefined;
  const checks = new Map<string, Promise<boolean>>();
  let listings = new AbortController();
  function resetChecks() {
    checks.clear();
    listings.abort();
    listings = new AbortController();
  }
  // Until hello identifies the login, quarantine possible submissions without
  // disclosing another principal's operation or deleting its local records.
  const awaiting = new Set<string>();
  const verified = new Set<string>();
  const retired = new Set<string>();
  const pending = new Map<string, string>();
  const prefix = env.storageKey("chat-deletions:v1:");
  const fence = env.storageKey("retired-chat:v1:");
  const storage = () => {
    try {
      return env.storage();
    } catch {
      return null;
    }
  };
  const supported = env.storageKey("chat-deletion-supported");
  const scope = (principal: string) => prefix + encodeURIComponent(principal) + ":";
  const keyOf = (principal: string, operation: string) => scope(principal) + operation;
  const current = (op: string) => state.getState().operations.find((d) => d.operationId === op);
  // The lifetime fence survives dismissal. Its second value prevents
  // an older response in a peer tab from recreating a finished handle.
  // Neither value authorizes a POST or renders a success receipt.
  const fenced = (value: string | null | undefined) => value === "1" || value === "removed";
  const known = (key: string) => {
    if (retired.has(key)) return true;
    try {
      return fenced(storage()?.getItem(fence + key));
    } catch {
      return false;
    }
  };
  // Check storage once on boot, not for every streaming delta.
  try {
    const store = storage();
    if (store)
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key?.startsWith(prefix)) {
          try {
            const op = record.safeParse(JSON.parse(store.getItem(key) ?? "null"));
            if (op.success) awaiting.add(targetKey(op.data.target));
          } catch {
            /* An unreadable handle must not hide another retirement. */
          }
        }
        if (key?.startsWith(fence) && fenced(store.getItem(key)))
          retired.add(key.slice(fence.length));
      }
  } catch {
    /* Revalidate on connection. */
  }
  function blocked(key: string | null | undefined) {
    return !!key && (pending.has(key) || retired.has(key));
  }
  function frameKey(
    frame: {
      sessionId?: string;
      historyOwnerId?: string;
      ownerId?: string;
      sourceSessionId?: string;
    },
    matches: (key: string) => boolean,
  ) {
    for (const key of [frame.sessionId, frame.sourceSessionId]) if (key && matches(key)) return key;
    for (const owner of [frame.historyOwnerId, frame.ownerId])
      if (owner && matches("dialogue:" + owner)) return "dialogue:" + owner;
    return undefined;
  }
  type Scope = Parameters<typeof frameKey>[0];
  const fencedFrame = (frame: Scope) => !!frameKey(frame, blocked);
  const validatingFrame = (frame: Scope) =>
    frameKey(frame, (key) => state.getState().validating.has(key));
  const hidden = (key: string) => awaiting.has(key) || blocked(key) || known(key);
  function visible(rows: ListedSession[]) {
    return rows
      .filter((s) => !hidden(s.id))
      .map((s) => {
        const source = s.handoffFrom?.sessionId;
        return source && hidden(source) ? { ...s, handoffFrom: undefined } : s;
      });
  }
  function peerReceipt(principal: string, op: DeletionOperation) {
    try {
      const raw = storage()?.getItem(keyOf(principal, op.operationId));
      if (!raw) return;
      const stored = record.parse(JSON.parse(raw));
      if (
        stored.operationId === op.operationId &&
        stored.receipt?.operationId === op.operationId &&
        targetKey(stored.target) === targetKey(op.target)
      )
        return stored;
    } catch {
      /* Missing or unreadable records prove nothing. */
    }
    return undefined;
  }
  function write(principal: string, op: DeletionOperation, create = false) {
    try {
      const key = keyOf(principal, op.operationId);
      const store = storage();
      if (!store) return false;
      const marker = fence + targetKey(op.target);
      if (op.receipt?.status === "removed") {
        store.removeItem(key);
        store.setItem(marker, "removed");
      } else if (store.getItem(marker) !== "removed" && (create || store.getItem(key) !== null)) {
        // A metadata-only update, including a failed lookup, cannot
        // overwrite a receipt committed by another tab while it waited.
        if (op.receipt || !peerReceipt(principal, op))
          store.setItem(key, JSON.stringify(record.parse(op)));
      }
      return true;
    } catch {
      return false;
    }
  }
  // A tab may be suspended while a peer finishes. Check the durable
  // fence as well as storage events. It ends stale work, but only a
  // receipt from the host can supply a success message.
  function completed(key: string) {
    try {
      if (storage()?.getItem(fence + key) !== "removed") return false;
    } catch {
      return false;
    }
    for (const op of state.getState().operations)
      if (targetKey(op.target) === key && op.receipt?.status !== "removed") forget(op);
    if (!retired.has(key)) close(key, true, false);
    return true;
  }
  function change(op: DeletionOperation, create = false) {
    const { principal, operations } = state.getState();
    if (!principal || (op.receipt?.status !== "removed" && completed(targetKey(op.target)))) return;
    write(principal, op, create);
    state.setState({
      operations: operations.map((old) => (old.operationId === op.operationId ? op : old)),
    });
  }
  function finishCheck(key: string) {
    checks.delete(key);
    if (!state.getState().validating.has(key)) return;
    const validating = new Set(state.getState().validating);
    validating.delete(key);
    const previousLogin = new Set(state.getState().previousLogin);
    previousLogin.delete(key);
    state.setState({ validating, previousLogin });
  }
  function close(key: string, confirmed: boolean, local: boolean) {
    if (confirmed) {
      retired.add(key);
      try {
        const store = storage();
        if (store && store.getItem(fence + key) !== "removed") store.setItem(fence + key, "1");
      } catch {
        /* keep this lifetime fenced */
      }
    }
    if (
      confirmed &&
      key === state.getState().closedKey &&
      state.getState().closedView === "unconfirmed"
    )
      state.setState({ closedView: local ? "closed" : "other" });
    if (!confirmed) {
      // A peer may still be waiting for its first POST. Keep the work
      // recoverable but invalidate any older list or history check.
      checks.delete(key);
      state.setState((s) => ({ validating: new Set([...s.validating, key]) }));
    }
    hooks?.purge(key, local, confirmed);
    if (confirmed) {
      finishCheck(key);
      // A device fence is a closure fact, never authority to retry a POST.
      for (const op of state.getState().operations)
        if (targetKey(op.target) === key && !op.closed) change({ ...op, closed: Date.now() });
    }
  }
  function retire(msg: Pick<ServerChatRetired, "sessionId" | "historyOwnerIds">) {
    const keys = msg.historyOwnerIds.map((owner) => `dialogue:${owner}`);
    if (msg.sessionId) keys.push(msg.sessionId);
    // Mark all aliases before the first store notifies a subscriber.
    for (const key of keys) retired.add(key);
    for (const key of keys) {
      const op = state.getState().operations.find((d) => targetKey(d.target) === key);
      close(key, true, !!op);
      if (op) verified.add(op.operationId);
    }
  }
  function forget(op: DeletionOperation, notAdmitted = false) {
    const { principal, operations } = state.getState();
    if (!principal) return;
    try {
      storage()?.removeItem(keyOf(principal, op.operationId));
    } catch {
      /* safe to check again */
    }
    const key = targetKey(op.target);
    verified.delete(op.operationId);
    const remaining = operations.filter((o) => o.operationId !== op.operationId);
    const other = remaining.find((o) => targetKey(o.target) === key);
    const release = pending.get(key) === op.operationId && !known(key) && !other;
    if (release) pending.delete(key);
    else if (other) pending.set(key, other.operationId);
    state.setState({
      operations: remaining,
      ...(release && state.getState().closedKey === key
        ? { closedView: null, closedKey: null }
        : {}),
      ...(notAdmitted
        ? {
            notice:
              "Not deleted. The brain didn't receive this request. A delayed request can still arrive.",
          }
        : {}),
    });
    if (release) void validate([key]);
    if (notAdmitted || release) hooks?.refresh();
  }
  // Abort is advisory for an injected request adapter. Race both reads
  // against the same deadline, with all state changes outside the race.
  async function read(url: string, init: RequestInit, signal: AbortSignal) {
    signal.throwIfAborted();
    const timeout = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    const res = await Promise.race([env.request(url, { ...init, signal }), timeout]);
    signal.throwIfAborted();
    const body =
      res.status === 401 ? null : await Promise.race([res.json().catch(() => null), timeout]);
    signal.throwIfAborted();
    return { res, body };
  }
  async function history(key: string, signal = AbortSignal.timeout(10_000)) {
    try {
      const { res, body } = await read(
        `${env.apiBase()}/sessions/${encodeURIComponent(key)}`,
        { cache: "no-store" },
        signal,
      );
      if (res.status === 404 && body?.error === SESSION_NOT_FOUND) return "retired";
      // Unknown and foreign histories have the same empty 200 as each
      // other. Only actual history or the owned list proves availability.
      if (res.status === 200 && body) {
        if (body.id === key && Array.isArray(body.messages) && body.messages.length) return "live";
      }
    } catch {
      /* An unreachable host proves neither state. */
    }
    return "unknown";
  }
  async function probe(op: DeletionOperation) {
    if (!("sessionId" in op.target)) return;
    const expired = env.watchSignIn();
    const key = op.target.sessionId;
    const own = epoch;
    if (
      (await history(key)) === "retired" &&
      epoch === own &&
      !expired() &&
      current(op.operationId)
    )
      retire({ sessionId: key, historyOwnerIds: [] });
  }
  const inFlight = new Map<string, number>();
  async function ask(
    op: DeletionOperation,
    action: "submit" | "check" | "retry",
    signal = AbortSignal.timeout(10_000),
  ): Promise<Refusal | "checking" | "settled" | "signed-out"> {
    const { principal } = state.getState();
    const { operationId, target, expected } = op;
    const key = targetKey(target);
    if (
      !principal ||
      inFlight.get(operationId) === epoch ||
      current(operationId) !== op ||
      op.receipt?.status === "removed" ||
      (action === "retry" && !op.closed)
    )
      return "offline";
    const expired = env.watchSignIn();
    const own = epoch;
    const active = () =>
      own === epoch &&
      !expired() &&
      state.getState().principal === principal &&
      !!current(operationId);
    const reading = action === "check";
    if (completed(key)) return "settled";
    inFlight.set(operationId, own);
    change({ ...op, asking: true, lastAsked: Date.now() });
    try {
      // A recovered record can describe the last result, but local storage
      // alone never authorizes a POST. Verify retirement again on this login.
      if (action === "retry" && !verified.has(operationId)) {
        if (
          !("sessionId" in target) ||
          (await history(key, signal)) !== "retired" ||
          !active() ||
          completed(key) ||
          signal.aborted
        )
          return "offline";
        verified.add(operationId);
      }
      const { res, body } = await read(
        `${env.apiBase()}/chat-deletions${reading ? "/" + encodeURIComponent(operationId) : ""}`,
        {
          method: reading ? "GET" : "POST",
          cache: "no-store",
          headers: { "Content-Type": "application/json", "X-Brain-Principal-Key": principal },
          ...(reading
            ? {}
            : {
                body: JSON.stringify({
                  operationId,
                  target,
                  expected,
                } satisfies ChatDeletionRequest),
              }),
        },
        signal,
      );
      if (res.status === 401 || !active()) return "signed-out";
      if (completed(key)) return "settled";
      const latest = current(operationId)!;
      const parsed = receipt.safeParse(body);
      if (
        res.ok &&
        parsed.success &&
        parsed.data.operationId === operationId &&
        (expected.backendId === null || parsed.data.stores.native)
      ) {
        verified.add(operationId);
        close(key, true, true);
        if (parsed.data.status === "removed" && state.getState().closedKey === key)
          state.setState({ closedView: "removed" });
        // A peer may have observed not_admitted before this first POST
        // reached the host. Its later admission must survive a reload.
        change(
          {
            ...latest,
            asking: false,
            closed: latest.closed ?? Date.now(),
            receipt: parsed.data,
          },
          action === "submit",
        );
        return "settled";
      }
      if (
        reading &&
        res.status === 404 &&
        body?.error === "CHAT_DELETION_NOT_ADMITTED" &&
        body.reason === "not_admitted"
      ) {
        // An older read can race a peer's admission in either direction.
        // Never remove a receipt the other tab has already recorded.
        const stored = peerReceipt(principal, latest);
        if (stored && !latest.receipt) {
          change({
            ...latest,
            closed: stored.closed,
            receipt: stored.receipt,
            asking: false,
          });
          return "settled";
        }
        if (known(key)) close(key, true, false);
        // A retained owner has no session history endpoint to verify an
        // absent operation. End just this request. A peer's retirement
        // fence remains in force and never authorizes a new deletion.
        if ("historyOwnerId" in target && !verified.has(operationId)) forget(latest, !known(key));
        else if (!known(key) && !latest.closed) forget(latest, true);
        return "settled";
      }
      if (!reading) {
        const reason: ChatDeletionRefusal = body?.reason;
        const refusal =
          res.status === 400 && body?.error === "INVALID_CHAT_DELETION"
            ? "invalid"
            : body?.error === "CHAT_DELETION_REFUSED" && refusals[reason] === res.status
              ? reason
              : null;
        if (refusal) {
          if (refusal === "invalid") console.error("Invalid chat deletion request");
          forget(latest);
          return refusal;
        }
      }
      if (reading && res.status === 404) void probe(latest);
    } catch {
      /* A dropped response can follow admission. Never replay a POST. */
    } finally {
      if (inFlight.get(operationId) === own) inFlight.delete(operationId);
      if (active() && current(operationId)?.asking)
        change({ ...current(operationId)!, asking: false }, action === "submit");
    }
    if (!active()) return "signed-out";
    if (action === "submit") {
      if (!known(key)) {
        pending.set(key, operationId);
        close(key, false, true);
        void probe(op);
      }
      return "checking";
    }
    return "settled";
  }
  function submit(review: Review) {
    const { session, expected, principal } = review;
    const op: DeletionOperation = {
      operationId: crypto.randomUUID(),
      target: session.historyOwnerId
        ? { historyOwnerId: session.historyOwnerId }
        : { sessionId: session.id },
      expected,
      requestedAt: Date.now(),
      device: "this device",
    };
    if (
      state.getState().principal !== principal ||
      hidden(session.id) ||
      state.getState().operations.some((o) => targetKey(o.target) === session.id) ||
      !write(principal, op, true)
    )
      return Promise.resolve("offline" as const);
    state.setState((s) => ({ operations: [...s.operations, op], notice: null, reviewing: false }));
    return ask(op, "submit");
  }
  let epoch = 0;
  function beforeLock() {
    const { reviewing, operations } = state.getState();
    // The cookie can expire after admission but before the POST replies.
    // Fence before auth takes a final local-work snapshot.
    for (const op of operations)
      if (op.asking && !op.closed) {
        const key = targetKey(op.target);
        pending.set(key, op.operationId);
        close(key, false, true);
      }
    return operations.some((op) => op.asking)
      ? "You were signed out."
      : reviewing
        ? "You were signed out. Nothing was deleted."
        : null;
  }
  // Boot cannot wait for the socket. Hold restored work by key until the
  // first frame establishes whether this host supports deletion.
  let handshake = false;
  function supportedHost() {
    if (state.getState().principal) return true;
    try {
      return storage()?.getItem(supported) === "1";
    } catch {
      return false;
    }
  }
  function legacy() {
    if (handshake) return;
    handshake = true;
    if (supportedHost()) return;
    for (const key of state.getState().validating) {
      if (hidden(key) || checks.has(key)) continue;
      finishCheck(key);
      hooks?.resume(key);
    }
  }
  function readOperation(store: Storage, principal: string, key: string) {
    if (!key.startsWith(scope(principal))) return;
    try {
      const op = record.parse(JSON.parse(store.getItem(key) ?? "null"));
      if (
        key === keyOf(principal, op.operationId) &&
        op.receipt?.status !== "removed" &&
        (!op.receipt || op.receipt.operationId === op.operationId)
      )
        return op;
    } catch {
      // A damaged record never authorizes a write.
    }
  }

  function peerOperation(key: string) {
    const { principal } = state.getState();
    const store = storage();
    if (!store || !principal || !key.startsWith(scope(principal))) return;
    // Storage events can be delayed, reordered or superseded. Consult the
    // current record. Never adopt another login's handle or replace our
    // own in-flight submission with a peer's copy.
    const held = current(key.slice(scope(principal).length));
    if (held) {
      if (held.asking || held.closed || completed(targetKey(held.target))) return;
      try {
        // A removal could be a refusal, a forgotten operation or a storage
        // clear. Only a read of this operation can release its fence.
        if (store.getItem(key) === null) void ask(held, "check");
      } catch {
        // Keep the operation available for an explicit check.
      }
      return;
    }
    const op = readOperation(store, principal, key);
    if (!op) return;
    const target = targetKey(op.target);
    if (completed(target)) return;
    pending.set(target, op.operationId);
    close(target, known(target), true);
    state.setState((s) => ({ operations: [...s.operations, op] }));
  }

  function hello(msg: ServerHello) {
    const principal =
      msg.principalKey && msg.capabilities?.[CHAT_DELETION_CAPABILITY] ? msg.principalKey : null;

    const old = state.getState();
    const changed = principal !== old.principal;
    const switched = changed && !!old.principal;
    // On the first capable hello, older devices have no remembered
    // capability. Include the work that socket-open could not yet check.
    const recheck = changed
      ? [...new Set([...old.validating, ...(hooks?.retainedKeys() ?? [])])]
      : [...awaiting].filter((key) => old.validating.has(key));
    const hadHandles = awaiting.size > 0;
    awaiting.clear();
    if (changed) {
      const notice = switched ? beforeLock() : null;
      // The first capable hello also supersedes any authenticated HTTP
      // checks started before the socket could establish this login.
      resetChecks();
      verified.clear();
      epoch++;
      pending.clear();
      state.setState({
        ...state.getInitialState(),
        principal,
        loginEpoch: old.loginEpoch + Number(switched),
        validating: switched ? new Set(recheck) : old.validating,
        previousLogin: switched ? new Set(recheck) : old.previousLogin,
        notice,
      });
    }
    if (switched || hadHandles) hooks?.refresh(switched);
    if (!principal) {
      if (!switched) legacy();
      return;
    }
    handshake = true;
    const operations: DeletionOperation[] = [];
    const store = storage();
    if (store) {
      try {
        try {
          store.setItem(supported, "1");
        } catch {
          /* Reading may still work at quota. */
        }
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i);
          const op = key && readOperation(store, principal, key);
          if (!op) continue;
          const held = current(op.operationId);
          operations.push(held?.asking ? held : op);
        }
      } catch {
        /* storage unavailable: sending a new request will refuse */
      }
    }
    if (!changed)
      for (const held of state.getState().operations)
        if (!operations.some((op) => op.operationId === held.operationId)) operations.push(held);
    state.setState({ operations });
    for (const op of operations) {
      // A reconnect in this tab is not a lost POST. A still outstanding
      // first submission can return an authoritative refusal.
      if (op.receipt?.status === "removed" || (op.asking && inFlight.get(op.operationId) === epoch))
        continue;
      const key = targetKey(op.target);
      pending.set(key, op.operationId);
      close(key, known(key), true);
    }
    if (recheck.length) void validate(recheck);
    for (const op of state.getState().operations)
      if (!op.asking && op.receipt?.status !== "removed") void ask(op, "check");
  }
  // A fresh owned listing is positive lifecycle evidence for retained work.
  // It can never lift an operation fence. Only an absent backend session
  // needs a history read, whose specific error distinguishes retirement.
  async function liveSessions() {
    const keys = new Set<string>();
    const read = sessionPageReader(env.api, listings.signal);
    let cursor: string | undefined;
    const visited = new Set<string>();
    try {
      do {
        const page = await read(cursor);
        for (const row of page.sessions) keys.add(row.id);
        for (const owner of page.retainedConversations ?? []) keys.add("dialogue:" + owner.id);
        cursor = page.retainedAfter;
        if (!cursor || visited.has(cursor)) break;
        visited.add(cursor);
      } while (cursor);
    } catch {
      /* A missing listing never proves a deletion. */
    }
    return keys;
  }
  function checkLifetime(key: string, listing: Promise<Set<string>>) {
    const call: Promise<boolean> = listing.then(async (rows) => {
      if (checks.get(key) !== call) return false;
      const result = known(key)
        ? "retired"
        : rows.has(key)
          ? "live"
          : key.startsWith("dialogue:")
            ? "unknown"
            : await history(key);
      if (checks.get(key) !== call) return false;
      checks.delete(key);
      if (result === "retired") close(key, true, false);
      if (result === "live" && !awaiting.has(key)) {
        finishCheck(key);
        hooks?.resume(key);
        return true;
      }
      if (result === "unknown" && key.startsWith("dialogue:")) hooks?.readOwner(key, false);
      return false;
    });
    checks.set(key, call);
    return call;
  }
  async function validate(keys: Iterable<string>, source?: "restore") {
    const candidates = [...new Set(keys)].filter((k) => !blocked(k));
    if (!candidates.length) return;
    const enabled = supportedHost();
    if (!enabled && (handshake || source !== "restore")) return;
    state.setState((s) => ({ validating: new Set([...s.validating, ...candidates]) }));
    if (!enabled) return;
    // Draft recovery can join a reconnect check. Share both its verdict and
    // its outstanding read, with a single list for newly encountered keys.
    let listing: Promise<Set<string>> | undefined;
    await Promise.all(
      candidates.map((key) => checks.get(key) ?? checkLifetime(key, (listing ??= liveSessions()))),
    );
  }
  return Object.assign(state, {
    blocked,
    known,
    visible,
    hidden,
    awaitingHello: () => !handshake,
    legacy,
    fencedFrame,
    validatingFrame,
    retire,
    hello,
    submit,
    adopted(key: string) {
      if (!state.getState().validating.has(key) || blocked(key) || known(key) || awaiting.has(key))
        return;
      finishCheck(key);
      hooks?.resume(key);
    },
    socketDown() {
      // Until a first handshake, failed socket attempts have no authority
      // over an offline restore checking the host independently over HTTP.
      if (handshake) resetChecks();
    },
    beforeLock,
    drop() {
      handshake = false;
      epoch++;
      resetChecks();
      pending.clear();
      verified.clear();
    },
    check: (op: DeletionOperation) => ask(op, "check"),
    async retry(op: DeletionOperation) {
      // Device records are not authority. If the automatic read failed,
      // verify this operation before an explicitly requested cleanup retry.
      if (
        op.closed &&
        !verified.has(op.operationId) &&
        (op.receipt || !("sessionId" in op.target))
      ) {
        if (inFlight.get(op.operationId) === epoch || current(op.operationId) !== op)
          return "offline";
        const own = epoch;
        const signal = AbortSignal.timeout(10_000);
        await ask(op, "check", signal);
        const checked = current(op.operationId);
        if (own !== epoch) return "offline";
        if (!checked) return "settled";
        if (!verified.has(op.operationId) || signal.aborted) return "offline";
        if (checked.receipt?.status === "removed") return "settled";
        return ask(checked, "retry", signal);
      }
      return ask(op, "retry");
    },
    acknowledge: (op: DeletionOperation) => {
      if (op.receipt?.status === "removed") forget(op);
    },
    attach(callbacks: Hooks) {
      hooks = callbacks;
      const onStorage = (event: StorageEvent) => {
        if (event.key?.startsWith(prefix)) peerOperation(event.key);
        if (fenced(event.newValue) && event.key?.startsWith(fence)) {
          const key = event.key.slice(fence.length);
          if (!completed(key) && !retired.has(key)) close(key, true, false);
        }
      };
      if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
      return () => {
        epoch++;
        resetChecks();
        hooks = undefined;
        if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
      };
    },
    defer(key: string, work: () => void, discard?: () => void) {
      if (!state.getState().validating.has(key)) return false;
      const call = checks.get(key);
      const own = epoch;
      if (!call) {
        discard?.();
        return true;
      }
      // A replacement check can finish before the first read even
      // returns. Release its discarded restoration request immediately.
      const signal = listings.signal;
      if (discard) signal.addEventListener("abort", discard, { once: true });
      void call.then((live) => {
        if (discard) signal.removeEventListener("abort", discard);
        if (signal.aborted || own !== epoch || !hooks || blocked(key)) return;
        if (live && !state.getState().validating.has(key)) work();
        else discard?.();
      });
      return true;
    },
    recheck() {
      // The stalled list can be shared by multiple chats. Replace all of
      // its pending reads before any delayed reply can resume queued work.
      const keys = state.getState().validating;
      resetChecks();
      for (const key of keys)
        if (key.startsWith("dialogue:") && !blocked(key)) hooks?.readOwner(key, true);
      return validate(keys);
    },
    validate,
  });
}
