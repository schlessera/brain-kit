import type {
  ClientMessage,
  ClientSafetyRead,
  SafetyTarget,
  ServerHello,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { safetySessionKeySchema } from "@schlessera/brain-ui-sdk/schemas";
import type { BrainUiServices } from "../root.js";
type Includes = Omit<ClientSafetyRead, "type" | "version" | "requestId" | "target">;

/** What this host adds to a read: only what it says it can send. */
function includesOf(capabilities: ServerHello["capabilities"]): Includes {
  const has = (name: string) => capabilities?.[name] === true;
  return {
    ...(has("sessionSafetyEntryCorrelation") ? { includeEntries: true } : {}),
    ...(has("sessionSafetyAdmissionEvidence") ? { includeAdmissions: true } : {}),
    ...(has("sessionSafetyNonDelivery") ? { includeNonDelivery: true } : {}),
    // The host decides attribution (#4513); the client never infers it.
    ...(has("sessionSafetyAttribution") ? { includeAttribution: true } : {}),
    // Repository read provenance only from a host that sends it (#3615).
    ...(has("sessionSafetyRepositoryProvenance") ? { includeRepositoryProvenance: true } : {}),
  };
}
const readable = (hello: ServerHello) =>
  hello.capabilities?.sessionSafetyHistory === true && hello.safetyCapabilities?.read === true;

/** One selected read subscription per socket. All reconnects start a fresh snapshot. */
export function createSafetyClient(
  root: BrainUiServices,
  send: (message: ClientMessage) => boolean,
) {
  let target: SafetyTarget | null = null,
    requestId: string | null = null,
    disposed = false,
    awaitingPage = false,
    capacityRecoveryUsed = false;
  const store = root.stores.safety;
  let connected = false;
  let includes: Includes = {};
  /** The read a connection's hello carries (#6278), until this client makes it. */
  let offered: ClientSafetyRead | null = null;
  function disconnected(): void {
    connected = false;
    offered = null;
    requestId = null;
    awaitingPage = true;
    store.getState().disconnected();
  }
  function sendRead(message: ClientMessage): void {
    if (!send(message)) disconnected();
  }
  function read(next: SafetyTarget): void {
    if (disposed || !connected || !store.getState().supported) return;
    target = next;
    let message = readOf(next, includes);
    // The hello asked for exactly this, on a connection that has no other.
    if (
      offered &&
      JSON.stringify({ ...message, requestId: offered.requestId }) === JSON.stringify(offered)
    )
      message = offered;
    else send({ type: "safety_unsubscribe", version: 1 });
    offered = null;
    requestId = message.requestId;
    awaitingPage = true;
    store.getState().begin(requestId);
    sendRead(message);
  }
  const readOf = (of: SafetyTarget, include: Includes): ClientSafetyRead => ({
    type: "safety_read",
    version: 1,
    requestId: crypto.randomUUID(),
    target: of,
    ...include,
  });
  // Host-only voice histories and older persisted keys are chat selections.
  // Validate against the shared wire schema before starting a safety read.
  function selection(): SafetyTarget | null {
    const sessionId = root.stores.chat.getState().activeSessionId;
    return sessionId &&
      safetySessionKeySchema.safeParse({ sessionId, historyOwnerId: "0", historyGeneration: "0" })
        .success
      ? { sessionId }
      : null;
  }
  function selected(): void {
    if (!connected) return;
    capacityRecoveryUsed = false;
    const next = selection();
    if (next) read(next);
    else {
      target = null;
      requestId = null;
      awaitingPage = false;
      store.getState().unavailable("unavailable");
      if (store.getState().supported) send({ type: "safety_unsubscribe", version: 1 });
    }
  }
  const detach = root.stores.chat.subscribe((state, previous) => {
    if (state.activeSessionId === previous.activeSessionId) return;
    if (!connected && target && store.getState().reason === "disconnected") {
      target = null;
      store.getState().unavailable("disconnected");
    } else selected();
  });
  const detachRefresh = store.subscribe((state, previous) => {
    if (state.refreshTick !== previous.refreshTick) selected();
  });
  return {
    frame(msg: ServerMessage): boolean {
      if (disposed) return false;
      if (msg.type === "server_hello") {
        connected = true;
        includes = includesOf(msg.capabilities);
        const future =
          msg.capabilities?.sessionSafetyFutureRules === true &&
          msg.safetyCapabilities?.review === true;
        // A host without the offer never receives the host scope from this client.
        const hostRules = future && msg.capabilities?.sessionSafetyHostRules === true;
        // Nor the domain scope (#5976).
        const domainRules = future && msg.capabilities?.sessionSafetyDomainRules === true;
        // A client without the offer reviews one input at a time (#5979).
        const hostReview =
          msg.safetyCapabilities?.review === true ? (msg.safetyHostReview ?? null) : null;
        const capabilities = msg.safetyCapabilities
          ? {
              ...msg.safetyCapabilities,
              originRules: future,
              recipientRules: future,
              hostRules,
              domainRules,
              hostReview,
              // A repository rule from one verified read, only with live owner review (#3615).
              repositoryFutureRules:
                msg.safetyCapabilities.review === true &&
                msg.capabilities?.sessionSafetyRepositoryRules === true,
              // One host's "Save rule" binds the per-host decision: never without its offer (#5985).
              hostFutureRules:
                future && !!hostReview && msg.capabilities?.sessionSafetyHostFutureRules === true,
            }
          : null;
        requestId = null;
        store
          .getState()
          .reset(
            readable(msg),
            capabilities,
            msg.capabilities?.sessionSafetyEntryCorrelation === true,
            msg.principalKey ? `host:${msg.principalKey}` : `unbound:${crypto.randomUUID()}`,
          );
        selected();
        return false;
      }
      if (msg.type === "chat_retired") {
        store.getState().retire(msg.sessionId, msg.historyOwnerIds);
        if (target && "sessionId" in target && target.sessionId === msg.sessionId) {
          requestId = null;
          target = null;
          store.getState().unavailable("retired");
        }
        return false;
      }
      if (msg.type === "safety_history") {
        if (msg.requestId !== requestId || !target || !awaitingPage) return true;
        if (msg.page.cursor !== store.getState().nextCursor) return true;
        if (!store.getState().page(msg.requestId, msg.page)) {
          read(target);
          return true;
        }
        if (msg.page.nextCursor)
          sendRead({
            type: "safety_read",
            version: 1,
            requestId: msg.requestId,
            target,
            cursor: msg.page.nextCursor,
            ...includes,
          });
        else {
          awaitingPage = false;
          sendRead({
            type: "safety_subscribe",
            version: 1,
            requestId: msg.requestId,
            identity: msg.page.identity,
            afterRevision: msg.page.highWater,
            snapshotId: msg.page.snapshotId,
          });
        }
        return true;
      }
      if (msg.type === "safety_update") {
        // A previous subscription may still have frames in flight. The new
        // snapshot's final subscription replays everything after its watermark.
        if (awaitingPage) return true;
        if (JSON.stringify(store.getState().identity) !== JSON.stringify(msg.update.identity))
          return true;
        const revision = store.getState().revision;
        if (!store.getState().update(msg.update)) {
          if (target) read(target);
        } else if (BigInt(msg.update.toRevision) > BigInt(revision)) capacityRecoveryUsed = false;
        return true;
      }
      if (msg.type === "safety_unavailable") {
        if (msg.requestId && msg.requestId !== requestId) return true;
        const resync = ["gap", "expired", "generation_changed"].includes(msg.reason);
        // Uncorrelated loss notices may belong to the replaced subscription.
        // A refusal of the active read must carry that read's request ID.
        if (awaitingPage && !msg.requestId && (resync || msg.reason === "capacity")) return true;
        // Lost subscriptions need a fresh snapshot; never replay a mutation.
        // The wire does not distinguish a dropped delta from a refused subscribe.
        // Allow one capacity resnapshot until live progress or explicit refresh;
        // completing pages alone cannot prove the subscription was accepted.
        const again =
          target &&
          (resync || (msg.reason === "capacity" && !awaitingPage && !capacityRecoveryUsed));
        if (msg.reason === "capacity") capacityRecoveryUsed = true;
        store.getState().unavailable(msg.reason);
        requestId = null;
        if (again && target) read(target);
        return true;
      }
      return false;
    },
    /** The read this client makes once a host like `hello`'s has greeted it. */
    inHello(hello: ServerHello): ClientSafetyRead | null {
      const next = disposed || !readable(hello) ? null : selection();
      offered = next && readOf(next, includesOf(hello.capabilities));
      return offered;
    },
    refresh(): void {
      selected();
    },
    disconnected,
    dispose(): void {
      disposed = true;
      requestId = null;
      detach();
      detachRefresh();
      store.getState().reset();
    },
  };
}
