import { createStore } from "zustand/vanilla";
import type {
  AttachmentFile,
  ChatSession,
  SharedFileMeta,
} from "@schlessera/brain-ui-sdk/protocol";
import type { StoreEnvironment } from "./store-environment.js";

/**
 * The session handoff (#61): which review sheet is open, what the host
 * has said about it, and the links between sources and destinations.
 *
 * A small standalone store, like the mask request: the sheet is modal, one
 * is open at a time, and nothing here belongs in a transcript. The form the
 * user edits (text, references, destination) is the sheet's own state; this
 * holds what arrives over the socket, so a frame handler can reach it.
 */
interface HandoffSheetTarget {
  sourceSessionId: string;
  /** Minted per open: the idempotency key of everything this review sends. */
  handoffId: string;
  /** The source was opened for this review; snapshot its replayed history. */
  awaitHistory?: boolean;
  /** Recovery from a full session prefers a fresh chat on the same profile. */
  preferSourceProfile?: boolean;
  /** Retry on another profile (#5692): the source's retained failed request rides along. */
  retry?: HandoffRetry;
}

/**
 * The source's retained failed request a Retry-on carries (#5692). The host
 * holds the request itself; what is here is what the owner sees of it.
 */
export interface HandoffRetry {
  /** The failure's `retryOfTurnId`: the host's key for the retained request. */
  failedTurnId: string;
  /** The profile the owner chose on the failure card. */
  providerId: string;
  /** The chat's first message: one click sends it alone, with no review. */
  verbatim: boolean;
  /** The failed message as the source shows it. */
  text: string;
  attachmentFiles?: AttachmentFile[];
  /** Its track files, as the source shows them. */
  files?: SharedFileMeta[];
  /** Its images. */
  attachmentCount?: number;
  /** When it was first sent; absent when unknown. */
  sentAt?: number;
  /** Only ask what became of an unanswered one under its key, never send it again. */
  checkOnly?: boolean;
  /**
   * Where the user's own request starts in `text`, when it is itself a handoff's first message (a chained
   * Retry-on): a Retry-on's offset, or the whole text for a reviewed handoff, which stays a card. Absent means 0.
   */
  firstOffset?: number;
}

/** What became of the last one-click Retry-on that got no destination (#5692), for its failure card. */
interface RetryOnOutcome {
  failedTurnId: string;
  providerId: string;
  kind: "refused" | "uncertain";
  /**
   * The source chat, its key and what it sent: an unanswered one is checked again under the same key, also once a
   * replay has dropped the failure's Retry handle because the host consumed the request.
   */
  sourceSessionId: string;
  handoffId: string;
  retry: HandoffRetry;
  message?: string;
}

/** The model summary for the open sheet (R1: it runs when the sheet opens). */
interface HandoffDraftState {
  state: "idle" | "running" | "ready" | "failed" | "cancelled";
  text?: string;
  message?: string;
  costUsd?: number;
  runId?: string;
}

/** Where `Start new chat` stands. */
type HandoffPhase =
  | { kind: "review" }
  | { kind: "creating" }
  | { kind: "checking" }
  | { kind: "refused"; message: string }
  | { kind: "uncertain" };

/** What the destination was sent, so its first message can be drawn before history. */
interface HandoffSend {
  handoffId: string;
  requestId: string;
  /** Echoed on `session_info`; never the chat draft's, so no draft adopts it. */
  draftId: string;
  text: string;
  providerId: string;
  /** The source's originals the destination's first message carries (#5708). */
  attachmentFiles?: AttachmentFile[];
  /** A Retry-on's first message (#5692): where the retried request starts in `text`, and when it was sent. */
  retried?: { offset: number; sentAt?: number };
  /** And what else the retried request carried: its track files and its images (#5692). */
  files?: SharedFileMeta[];
  attachmentCount?: number;
}

export interface HandoffLink {
  sessionId: string;
  title: string | null;
  backendId?: string;
  /** User messages (turns) the source had when it was handed off; absent means unknown. */
  afterTurns?: number;
}

export interface HandoffState {
  sheet: HandoffSheetTarget | null;
  /**
   * The summary run the sheet is waiting on. Each run (the one at open, and
   * each explicit Refresh) gets its own id, so a late answer from a stopped
   * run can never overwrite the current one.
   */
  prepareId: string | null;
  draft: HandoffDraftState;
  phase: HandoffPhase;
  pendingSend: HandoffSend | null;
  /**
   * Request ids of this client's handoff sends (#5692), kept after their sheet closed: an answer that arrives
   * late and names no session is the handoff's, never a turn of the chat in view. Most recent last, bounded.
   */
  sentRequestIds: readonly string[];
  /** The destination the open review created, once anything names it. */
  created: { handoffId: string; sessionId: string; live: boolean } | null;
  /** Destinations by source session: the source's forward markers. */
  forward: Record<string, HandoffLink[]>;
  /** Source by destination session: the destination's handoff card link. */
  from: Record<string, HandoffLink>;
  /**
   * `server_hello.capabilities.handoffAttachments` (#5708): the host carries the source's attachments. Null until
   * the current socket's hello (or its absence) says, including right after a reconnect.
   */
  attachmentsSupported: boolean | null;
  setAttachmentsSupported(supported: boolean | null): void;
  /**
   * `server_hello.capabilities.handoffRetry` (#5692): the host retries a retained request on another profile. Null
   * until the current socket's hello (or its absence) says.
   */
  retrySupported: boolean | null;
  setRetrySupported(supported: boolean | null): void;
  /**
   * `server_hello.capabilities.handoffSummary` (#3135): false when the host drafts no summary at all. Null until the
   * current socket's hello (or its absence) says.
   */
  summarySupported: boolean | null;
  setSummarySupported(supported: boolean | null): void;
  /**
   * Each one-click Retry-on's key, by failed turn and profile (#5692): a second click after a lost answer reuses it,
   * so the host returns the destination it made rather than starting another. Dropped once refused.
   */
  retryKeys: Record<string, string>;
  /** Mint or reuse the key for a Retry-on of `failedTurnId` on `providerId`. */
  retryKey(failedTurnId: string, providerId: string): string;
  /** The last unanswered or refused one-click Retry-on of each source chat, by its id. */
  retryOutcomes: Readonly<Record<string, RetryOnOutcome>>;
  setRetryOutcome(sourceSessionId: string, outcome: RetryOnOutcome | null): void;

  open(
    sourceSessionId: string,
    handoffId: string,
    options?: { awaitHistory?: boolean; preferSourceProfile?: boolean; retry?: HandoffRetry },
  ): void;
  close(): void;
  /** Begin waiting on a summary run under its own id. */
  startPrepare(prepareId: string): void;
  /** A run's answer; only the current run's is kept. */
  setDraft(prepareId: string, draft: HandoffDraftState): void;
  setPhase(phase: HandoffPhase): void;
  beginSend(send: HandoffSend): void;
  /** A refused send names its request; anything else is not ours. */
  noteRefusal(requestId: string, message: string): void;
  noteReceipt(handoffId: string, state: "created" | "pending" | "none", sessionId?: string): void;
  noteCreated(handoffId: string, sessionId: string, live: boolean): void;
  /** Index the links the session list carries. */
  setLinks(sessions: readonly ChatSession[]): void;
  addLink(sourceSessionId: string, destination: HandoffLink, source: HandoffLink): void;
}

/** How many handoff request ids are remembered for late answers. */
const SENT_REQUEST_IDS = 32;

export function createHandoffStore(_env?: StoreEnvironment, hidden?: (key: string) => boolean) {
  return createStore<HandoffState>((set, get) => ({
    sheet: null,
    prepareId: null,
    draft: { state: "idle" },
    phase: { kind: "review" },
    pendingSend: null,
    sentRequestIds: [],
    created: null,
    forward: {},
    from: {},
    attachmentsSupported: null,
    setAttachmentsSupported: (attachmentsSupported) => set({ attachmentsSupported }),
    retrySupported: null,
    setRetrySupported: (retrySupported) => set({ retrySupported }),
    summarySupported: null,
    setSummarySupported: (summarySupported) => set({ summarySupported }),
    retryKeys: {},
    retryKey: (failedTurnId, providerId) => {
      const slot = `${failedTurnId}:${providerId}`;
      const existing = get().retryKeys[slot];
      if (existing) return existing;
      const key = `h-${crypto.randomUUID()}`;
      set((state) => ({ retryKeys: { ...state.retryKeys, [slot]: key } }));
      return key;
    },
    retryOutcomes: {},
    setRetryOutcome: (sourceSessionId, retryOutcome) =>
      set((state) => {
        const { [sourceSessionId]: _old, ...others } = state.retryOutcomes;
        const retryOutcomes = retryOutcome
          ? { ...others, [sourceSessionId]: retryOutcome }
          : others;
        // A refusal is final for its key: the next click is a new request.
        if (retryOutcome?.kind !== "refused") return { retryOutcomes };
        const { [`${retryOutcome.failedTurnId}:${retryOutcome.providerId}`]: _, ...retryKeys } =
          state.retryKeys;
        return { retryOutcomes, retryKeys };
      }),

    open: (sourceSessionId, handoffId, options) =>
      set({
        sheet: { sourceSessionId, handoffId, ...options },
        prepareId: null,
        draft: { state: "idle" },
        phase: { kind: "review" },
        pendingSend: null,
        created: null,
      }),
    close: () =>
      set({
        sheet: null,
        prepareId: null,
        draft: { state: "idle" },
        phase: { kind: "review" },
        pendingSend: null,
        created: null,
      }),
    startPrepare: (prepareId) => set({ prepareId, draft: { state: "running" } }),
    setDraft: (prepareId, draft) => {
      if (get().prepareId === prepareId) set({ draft });
    },
    setPhase: (phase) => set({ phase }),
    beginSend: (pendingSend) =>
      set((state) => ({
        pendingSend,
        phase: { kind: "creating" },
        sentRequestIds: [...state.sentRequestIds, pendingSend.requestId].slice(-SENT_REQUEST_IDS),
      })),
    noteRefusal: (requestId, message) => {
      if (get().pendingSend?.requestId !== requestId) return;
      set({ phase: { kind: "refused", message } });
    },
    noteReceipt: (handoffId, state, sessionId) => {
      if (get().sheet?.handoffId !== handoffId) return;
      if (state === "created" && sessionId) set({ created: { handoffId, sessionId, live: false } });
      // Nothing exists for this key: the send is refused, the text kept.
      else if (state === "none")
        set({ phase: { kind: "refused", message: "The new chat wasn't created." } });
      else set({ phase: { kind: "uncertain" } });
    },
    noteCreated: (handoffId, sessionId, live) => {
      if (get().sheet?.handoffId !== handoffId) return;
      set({ created: { handoffId, sessionId, live } });
    },
    setLinks: (sessions) => {
      const forward: Record<string, HandoffLink[]> = {};
      const from: Record<string, HandoffLink> = {};
      for (const session of sessions) {
        const link = session.handoffFrom;
        if (!link || hidden?.(session.id) || hidden?.(link.sessionId)) continue;
        from[session.id] = {
          sessionId: link.sessionId,
          title: link.title,
          ...(link.backendId ? { backendId: link.backendId } : {}),
        };
        (forward[link.sessionId] ??= []).push({
          sessionId: session.id,
          title: session.title,
          ...(session.backendId ? { backendId: session.backendId } : {}),
          ...(link.afterTurns !== undefined ? { afterTurns: link.afterTurns } : {}),
        });
      }
      set({ forward, from });
    },
    addLink: (sourceSessionId, destination, source) => {
      if (hidden?.(sourceSessionId) || hidden?.(destination.sessionId)) return;
      set((state) => ({
        forward: {
          ...state.forward,
          [sourceSessionId]: [
            ...(state.forward[sourceSessionId] ?? []).filter(
              (link) => link.sessionId !== destination.sessionId,
            ),
            destination,
          ],
        },
        from: { ...state.from, [destination.sessionId]: source },
      }));
    },
  }));
}
