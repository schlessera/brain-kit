/**
 * Explicit local chat deletion (#3230): one owner-authorized operation
 * retires the chat, retires its live readers and holders, then asks every
 * selected store to remove its copies under the same intent. Completion is
 * reported only when every store confirmed removal; anything else stays
 * pending, partial or unknown and is retried under the same operation, by a
 * repeated request or by restart reconciliation. Outcomes carry store
 * categories only: no text, title, raw path or free-form error.
 * Policy: docs/decisions/chat-history-deletion.md.
 */
import { createHash } from "node:crypto";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { ChatDeletionReceipt, ChatDeletionRetained } from "@schlessera/brain-ui-sdk/protocol";
import type {
  RetireChatInput,
  RetireChatResult,
  RetireRefusal,
  RetiredChatIdentities,
} from "./chat-lifecycle.js";
import type { GovernanceEventInput } from "../governance/events.js";
import { boundedCauseText } from "../governance/safety-store.js";
import { HOST_CHAT_STORES, type HostChatStore } from "./chat-store-cleanup.js";
import { removableBackendIds, removeRetiredNativeHistory } from "./native-history-removal.js";
import type { SessionCatalog } from "./session-catalog.js";

type Retired = Extract<RetireChatResult, { status: "retired" }>;

/**
 * What local deletion never removes, in every receipt: independent saved
 * content, effects and their audit, copies a provider already holds, backups
 * (an older one can restore text), and devices that are offline until they
 * reconnect and learn the chat was retired.
 */
const CHAT_DELETION_RETAINED: readonly ChatDeletionRetained[] = [
  "independent_content",
  "effects_and_audit",
  "provider_copies",
  "backups",
  "offline_devices",
];

/** Why a cleanup could not finish, and the deletion and store it was at where they are known. */
interface ChatCleanupFailure {
  error: unknown;
  lifecycleId?: string;
  store?: HostChatStore;
}

/**
 * The governance event that keeps a cleanup's failure where the owner reads it (`GET /api/governance/events`, #6616).
 * The host tries again at each start, so the same failure of the same cleanup keeps one row, not one per start.
 */
export function chatCleanupFailed(
  failure: ChatCleanupFailure,
): GovernanceEventInput<"chat_cleanup_failed"> {
  const { error } = failure;
  const code = (error as { code?: unknown } | null)?.code;
  const payload = {
    lifecycleId: failure.lifecycleId ?? null,
    store: failure.store ?? null,
    errorClass:
      `${(error instanceof Error && error.name) || typeof error}${typeof code === "string" ? `:${code}` : ""}`.slice(
        0,
        64,
      ),
    message: boundedCauseText(error),
  };
  return {
    kind: "chat_cleanup_failed",
    payload,
    sessionId: null,
    turnId: null,
    actor: "server",
    model: null,
    profile: null,
    dedupeKey: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  };
}

export interface ChatDeletionDeps {
  catalog: Pick<
    SessionCatalog,
    | "retireChat"
    | "chatRetirement"
    | "recordChatCleanup"
    | "cleanChatStore"
    | "unfinishedChatRetirements"
    | "chatsWithDraftLeftovers"
  >;
  /** The installed backends; only those advertising and implementing removal are eligible. */
  backends(): Promise<AgentBackend[]>;
  /** Effect-owning work on these identities refuses deletion before retirement. */
  busy(identities: RetiredChatIdentities): boolean;
  /** Retire live holders and tell the owner's clients. Runs on every retired outcome; idempotent. */
  retired(principalId: string, retirement: Retired): void;
  /** Told why a cleanup could not finish; the host logs it and keeps it. What is left is found again at the next start. */
  failed?(cause: ChatCleanupFailure): void;
}

export type ChatDeletionResult =
  | {
      status: "refused";
      reason: RetireRefusal;
      /** Why the write worker could not settle the chat (#5612 item 10); never on the wire. */
      cause?: "google_mark_unreadable";
    }
  | { status: "retired"; receipt: ChatDeletionReceipt };

/** The wire receipt: store categories and outcomes only. */
function chatDeletionReceipt(retirement: Retired): ChatDeletionReceipt {
  return {
    operationId: retirement.operationId,
    generation: retirement.generation,
    status: retirement.cleanup,
    stores: { ...retirement.stores },
    retained: [...CHAT_DELETION_RETAINED],
  };
}

export function createChatDeletion(deps: ChatDeletionDeps) {
  // One cleanup per retirement in this process; a concurrent repeat joins it.
  const running = new Map<string, Promise<void>>();

  async function cleanup(retirement: Retired, backends: readonly AgentBackend[]): Promise<void> {
    const { catalog } = deps;
    if (!catalog.cleanChatStore || !catalog.recordChatCleanup)
      throw new Error("This catalog cannot clean up chats");
    if (retirement.stores.native !== undefined && retirement.stores.native !== "removed") {
      const backend = backends.find((candidate) => candidate.id === retirement.backendId);
      await removeRetiredNativeHistory(catalog, backend, retirement);
    }
    for (const store of HOST_CHAT_STORES) {
      if (retirement.stores[store] === undefined || retirement.stores[store] === "removed")
        continue;
      // A store that cannot run stays partial: content may remain until the retry.
      await catalog.cleanChatStore(retirement.lifecycleId, store).catch((error) => {
        deps.failed?.({ error, lifecycleId: retirement.lifecycleId, store });
        return catalog.recordChatCleanup!(retirement.lifecycleId, store, "partial");
      });
    }
  }

  /**
   * Finish the chats an earlier version deleted without releasing their attachments and unsent text (#6616), with the
   * cleanup a new deletion runs. One that fails stops no other, and is found again at the next start.
   */
  async function cleanDraftLeftovers(): Promise<void> {
    for (const lifecycleId of (await deps.catalog.chatsWithDraftLeftovers?.()) ?? [])
      await deps.catalog
        .cleanChatStore?.(lifecycleId, "drafts")
        .catch((error) => deps.failed?.({ error, lifecycleId, store: "drafts" }));
  }

  function complete(retirement: Retired, backends: readonly AgentBackend[]): Promise<void> {
    const existing = running.get(retirement.lifecycleId);
    if (existing) return existing;
    const work = cleanup(retirement, backends).finally(() => {
      if (running.get(retirement.lifecycleId) === work) running.delete(retirement.lifecycleId);
    });
    running.set(retirement.lifecycleId, work);
    return work;
  }

  return {
    /**
     * Retire and clean up one chat for its authenticated owner. A repeated
     * operation key returns the same operation and retries its unfinished
     * stores; it never authorizes a replacement chat.
     */
    async delete(
      input: Omit<RetireChatInput, "removableBackends" | "at">,
    ): Promise<ChatDeletionResult> {
      const { catalog } = deps;
      if (!catalog.retireChat || !catalog.chatRetirement)
        throw new Error("This catalog cannot retire chats");
      const backends = await deps.backends();
      const result = await catalog.retireChat(
        { ...input, removableBackends: removableBackendIds(backends), at: Date.now() },
        deps.busy,
      );
      if (result.status === "refused") return result;
      deps.retired(input.principalId, result);
      await complete(result, backends);
      const current = await catalog.chatRetirement(result.operationId, input.principalId);
      return { status: "retired", receipt: chatDeletionReceipt((current ?? result) as Retired) };
    },
    /**
     * The caller's current receipt for one operation, or null when nothing is
     * retired under it for this principal (#3455). A pure read: it never
     * admits, retries or resumes cleanup, and it waits for committed catalog
     * writes as `chatRetirement` does.
     */
    async read(operationId: string, principalId: string): Promise<ChatDeletionReceipt | null> {
      const current = await deps.catalog.chatRetirement?.(operationId, principalId);
      return current?.status === "retired" ? chatDeletionReceipt(current) : null;
    },
    /**
     * Continues one retirement whose cleanup is unfinished, under its own
     * operation, as restart reconciliation does: it grants no new authority,
     * because the retirement already committed it. The current receipt, or
     * null when no unfinished retirement has that operation. Google
     * disconnect retries the chats it retired this way (#5124).
     */
    async resume(operationId: string): Promise<ChatDeletionReceipt | null> {
      const pending = ((await deps.catalog.unfinishedChatRetirements?.()) ?? []).find(
        (retirement) => retirement.operationId === operationId,
      );
      if (!pending) return null;
      deps.retired(pending.principalId, pending);
      await complete(pending, await deps.backends());
      const current = await deps.catalog.chatRetirement?.(operationId, pending.principalId);
      return chatDeletionReceipt((current?.status === "retired" ? current : pending) as Retired);
    },
    /**
     * Restart reconciliation: finish every retirement a store has not
     * confirmed, under its original operation. Fences were already durable;
     * live holders of an earlier process are gone with it.
     */
    async reconcile(): Promise<void> {
      await cleanDraftLeftovers().catch((error) => deps.failed?.({ error, store: "drafts" }));
      const pending = (await deps.catalog.unfinishedChatRetirements?.()) ?? [];
      if (!pending.length) return;
      const backends = await deps.backends();
      for (const retirement of pending) {
        deps.retired(retirement.principalId, retirement);
        await complete(retirement, backends).catch((error) =>
          deps.failed?.({ error, lifecycleId: retirement.lifecycleId }),
        );
      }
    },
  };
}
export type ChatDeletion = ReturnType<typeof createChatDeletion>;
