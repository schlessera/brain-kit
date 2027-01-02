import type { SafetyHistoryProjection } from "@schlessera/brain-ui-sdk/protocol";
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import type { ChatPolicyState, ChatProfileFacts } from "@schlessera/brain-ui-kit";
import type { ChatCodeState } from "../../hooks/use-code-changes.js";
import { useBrainUiRoot } from "../../root-context.js";
import { useChatStore, type ToolCall } from "../../stores/chat-store.js";
import type { SafetyState } from "../../stores/safety-state.js";
import { safetyEvidence, type SafetyEvidence } from "../../lib/safety-evidence.js";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** An input waiting for review: delivered, not accepted, not trusted at admission. */
export function unresolvedInput(entry: SafetyEvidence) {
  return (
    entry.exposure !== "not_delivered" && !entry.decision && !entry.occurrence.admission?.trusted
  );
}

interface ChatPolicyFacts {
  state: ChatPolicyState;
  /** Inputs waiting for review, from the host's projection (0 when unknown). */
  count: number;
  /** P1: the most important reason, in words. */
  reason: string;
  /** The projection says the chat is restricted (P2 is drawn). */
  restricted: boolean;
  /** S5's Refresh: the read failed for a reason a fresh read can fix. */
  canRefresh: boolean;
  /** Something in the chat can never be cleared: a new chat is the way to a separate history. */
  newChatGuidance: boolean;
  /** A restriction nothing accepted can lift: recording failed, a gap, capacity. */
  structural?: boolean;
  /** Inputs whose delivery was never confirmed: they can never be accepted. */
  blocked?: number;
  /** The recorder has not acknowledged yet: recording is starting. */
  starting?: boolean;
}

/**
 * S1–S5 from the safety store, with the conditions the transcript's safety
 * summary used: only a complete, healthy, current read with nothing
 * unresolved or pending is normal, and an unknown never becomes normal. An
 * input whose delivery was never confirmed (`blocked`) can never be accepted,
 * so the chat can never return to normal: restricted, before recording.
 */
export function deriveChatPolicy(input: {
  allowed: boolean;
  status: SafetyState["status"];
  reason: string | null;
  normal: boolean;
  projection: SafetyHistoryProjection | null;
  openExposure: boolean;
  /** Unresolved inputs whose delivery can never be confirmed. */
  blocked?: number;
}): ChatPolicyFacts {
  const p = input.allowed ? input.projection : null;
  const count = p?.unresolvedCount ?? 0;
  const restricted = p?.restriction === "restricted";
  const base = { count, restricted, canRefresh: false, newChatGuidance: false };
  if (!input.allowed || !p) {
    const canRefresh =
      input.allowed && input.status === "unavailable" && input.reason !== "disconnected";
    const reason = !input.allowed
      ? "Input safety evidence is unavailable for this chat."
      : input.status === "unavailable" && input.reason === "disconnected"
        ? "Input history will refresh on reconnect."
        : input.status === "unavailable"
          ? "Input safety evidence is unavailable."
          : "Reading input history.";
    return { ...base, state: "unknown", reason, canRefresh };
  }
  if (input.status !== "ready") {
    return {
      ...base,
      state: "unknown",
      canRefresh: input.status === "unavailable" && input.reason !== "disconnected",
      reason:
        input.reason === "disconnected"
          ? `Disconnected · last read · ${plural(
              count,
              "unresolved input",
            )}. It will refresh on reconnect.`
          : `Evidence unavailable · last read · ${plural(count, "unresolved input")}.`,
    };
  }
  const partial = p.coverage.epochs.filter((epoch) => epoch.status !== "complete");
  const gap = partial.some(
    (epoch) => epoch.endSequence !== null || epoch.reason !== "missing_detector_acknowledgement",
  );
  const waiting = partial.some(
    (epoch) => epoch.endSequence === null && epoch.reason === "missing_detector_acknowledgement",
  );
  const structural = {
    ...base,
    state: "restricted" as const,
    newChatGuidance: true,
  };
  // An input never confirmed as delivered can never be accepted: like a
  // structural restriction, it outranks any recording, a starting recorder too.
  const blocked = input.blocked ?? 0;
  const blockedFacts: ChatPolicyFacts = {
    ...structural,
    blocked,
    reason: `${
      blocked === 1 ? "One input was" : `${blocked} inputs were`
    } never confirmed as delivered, so ${
      blocked === 1 ? "it" : "they"
    } can't be accepted. This chat stays restricted.`,
  };
  // A failed recorder is the cause of the gap it leaves, so it is the reason shown.
  if (p.reasons.includes("recording_failed"))
    return {
      ...structural,
      structural: true,
      reason: "Recording is unavailable. Restrictions remain in effect.",
    };
  if (p.coverage.state !== "complete") {
    return gap
      ? {
          ...structural,
          structural: true,
          reason:
            "Earlier inputs were not fully recorded. Accepting known inputs cannot restore normal policy.",
        }
      : blocked > 0
        ? blockedFacts
        : // A recorder that has not acknowledged yet can still start: wait, do not leave.
          waiting
          ? {
              ...base,
              state: "recording",
              starting: true,
              reason:
                "Waiting for the host to confirm input recording. This chat stays restricted while it starts.",
            }
          : {
              ...structural,
              structural: true,
              reason: "The host cannot confirm complete input history. This chat stays restricted.",
            };
  }
  if (p.reasons.includes("capacity"))
    return {
      ...structural,
      structural: true,
      reason:
        "This chat's input history is too large to track completely. Restrictions remain in effect.",
    };
  if (blocked > 0) return blockedFacts;
  // Recording is transient; a restriction that accepting cannot lift outranks it.
  if (p.pendingCount > 0 || input.openExposure)
    return {
      ...base,
      state: "recording",
      reason:
        input.openExposure && !p.pendingCount
          ? p.restriction === "restricted"
            ? "Input is still arriving. This chat stays restricted until delivery is finalized."
            : "Input from a trusted source is still arriving. It is recorded when delivery finishes."
          : "Input is being recorded; new actions remain restricted.",
    };
  if (count > 0)
    return {
      ...base,
      state: "review",
      reason: `${count === 1 ? "One input is" : `${count} inputs are`} waiting for review.`,
    };
  if (input.normal && p.restriction === "normal")
    return {
      ...base,
      state: "normal",
      reason: "Every input in this chat is accepted, trusted or refused.",
    };
  return {
    ...base,
    state: "restricted",
    reason: "The host reports this chat as restricted.",
  };
}

/** The controller the disc, the panel and the step marks share. */
interface ChatPolicyPanelController {
  open: boolean;
  /** Occurrences to focus on open: a step mark's inputs. */
  target: readonly string[] | null;
  /** Counts `openAt`: the same mark pressed again is a new request. */
  request?: number;
  /** The history that supplied the clicked mark, even during a refresh. */
  targetScope?: string;
  openAt(target?: readonly string[], targetScope?: string): void;
  /** The last request asked for the chat's own settings, not the overview (#4296). */
  limits?: boolean;
  openLimits?(): void;
  close(): void;
}

const ChatPolicyContext = createContext<ChatPolicyPanelController | null>(null);
const RetainedRead = createContext<PolicyRead | null>(null);

/** A step revealed mid-refresh needs the same committed evidence as the disc. */
export function ChatPolicyProvider({
  value,
  children,
}: {
  value: ChatPolicyPanelController;
  children: ReactNode;
}) {
  const { read } = usePolicyRead();
  // Bind the press to the rendered evidence. A replacement snapshot can
  // arrive in the same update, before even the eager disc renders again.
  const scope = policyScope(read);
  const controller = useMemo(
    () => ({ ...value, openAt: (target?: readonly string[]) => value.openAt(target, scope) }),
    [value, scope],
  );
  return (
    <ChatPolicyContext.Provider value={controller}>
      <RetainedRead.Provider value={read}>{children}</RetainedRead.Provider>
    </ChatPolicyContext.Provider>
  );
}
/** Null outside Chat: a step mark there opens nothing. */
export function useChatPolicyPanel() {
  return useContext(ChatPolicyContext);
}

export function useChatPolicyController(): ChatPolicyPanelController {
  const [state, setState] = useState<{
    open: boolean;
    target: readonly string[] | null;
    targetScope?: string;
    request: number;
    limits?: boolean;
  }>({
    open: false,
    target: null,
    request: 0,
  });
  const openAt = useCallback(
    (target?: readonly string[], targetScope?: string) =>
      setState((s) => ({
        open: true,
        targetScope,
        target: target?.length ? [...target] : null,
        request: s.request + 1,
      })),
    [],
  );
  const openLimits = useCallback(
    () => setState((s) => ({ open: true, target: null, limits: true, request: s.request + 1 })),
    [],
  );
  // A no-op when already closed: the same state keeps the controller stable.
  const close = useCallback(
    () =>
      setState((s) => (s.open || s.target ? { open: false, target: null, request: s.request } : s)),
    [],
  );
  return useMemo(
    () => ({ ...state, openAt, openLimits, close }),
    [state, openAt, openLimits, close],
  );
}

/** The chat's profile facts, published by the composer's one `useSessionProfile` (D59 P5). */
export interface ChatProfileSlot {
  chat: ChatProfileFacts & { code?: ChatCodeState };
  refresh(): void;
}
const ProfileSlotContext = createContext<{
  value: ChatProfileSlot | null;
  publish(value: ChatProfileSlot | null): void;
} | null>(null);
export const ChatProfileSlotProvider = ProfileSlotContext.Provider;
export function useChatProfileSlot() {
  return useContext(ProfileSlotContext);
}

interface PolicyRead {
  scope: string;
  records: SafetyState["records"];
  source: SafetyState["records"];
  status: SafetyState["status"];
  projection: SafetyHistoryProjection | null;
  complete: boolean;
}

const policyScope = (read: PolicyRead) =>
  `${read.scope}\0${JSON.stringify(read.projection?.session)}`;
const NO_RECORDS: SafetyState["records"] = {};

/** A partial read can add evidence until the first complete read. After
 * that, only a complete read replaces it: a verdict may be on a later page.
 * Keep this in React state so discarded renders cannot publish evidence. */
export function usePolicyRead() {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety),
    sessionId = useChatStore((s) => s.activeSessionId),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const scope = `${sessionId}\0${root.authLock.epoch()}\0${state.historyScopeKey}`;
  const allowed =
    auth === "active" &&
    state.supported &&
    (state.status !== "unavailable" || state.reason === "disconnected");
  const shared = useContext(RetainedRead);
  const [held, setHeld] = useState<PolicyRead | null>(null);
  // begin() clears the projection while reconnecting. The first replacement
  // page, even a partial one, must belong to the same history to retain rows.
  const sameHistory =
    !state.projection ||
    !held?.projection ||
    JSON.stringify(state.projection.session) === JSON.stringify(held.projection.session);
  const base = allowed && sameHistory && held?.scope === scope ? held : null;
  const ready = state.status === "ready";
  const source = allowed ? state.records : NO_RECORDS;
  const projection = allowed ? (state.projection ?? base?.projection ?? null) : null;
  let read = shared ?? held;
  if (
    !read ||
    (!shared &&
      (read.scope !== scope ||
        read.source !== source ||
        read.projection !== projection ||
        read.status !== state.status ||
        (!allowed && read.complete)))
  ) {
    const records =
      !base || ready
        ? source
        : base.complete || state.status !== "partial"
          ? base.records
          : // A reconnect starts pagination over. A different page arriving first
            // must not erase a step already shown. These rows remain read-only.
            { ...base.records, ...source };
    read = {
      scope,
      records,
      status: state.status,
      source,
      projection,
      complete: allowed && (ready || !!base?.complete),
    };
    setHeld(read);
  }
  return { state, sessionId, auth, scope, allowed, read };
}

/** The store-derived facts, retained through a refresh within one history scope. */
export function useChatPolicyFacts() {
  const { state, sessionId, auth, allowed, read } = usePolicyRead();
  const { records, projection } = read;
  const entries = useMemo(() => [...safetyEvidence(records).values()], [records]);
  // Any delivery still open is recording, including one trusted at admission,
  // which the host leaves out of the unresolved count.
  // An open exposure in an ended epoch has no delivery left to wait for; its
  // row says delivery could not be confirmed.
  const openKey =
    projection?.coverage.epochs
      .filter((epoch) => epoch.endSequence === null)
      .map((epoch) => epoch.id)
      .join("\0") ?? "";
  const openEpochs = useMemo(() => new Set(openKey ? openKey.split("\0") : []), [openKey]);
  const openExposure = entries.some(
    (e) => e.exposure === "open" && !e.decision && openEpochs.has(e.occurrence.epochId),
  );
  const blocked = entries.filter(
    (e) =>
      unresolvedInput(e) &&
      e.exposure !== "finalized" &&
      !(e.exposure === "open" && openEpochs.has(e.occurrence.epochId)),
  ).length;
  const derived = deriveChatPolicy({
    allowed,
    status: state.status,
    reason: state.reason,
    normal: state.normal,
    projection,
    openExposure,
    blocked,
  });
  // A failed read the owner can retry offers Refresh even though it shows no
  // evidence, as the transcript's summary did; sign-out, retirement and a
  // disconnect recover by themselves.
  // A new chat has no history to read: Refresh would send nothing.
  const canRefresh =
    auth === "active" &&
    state.supported &&
    state.status === "unavailable" &&
    !!sessionId &&
    /^[A-Za-z0-9_-]{1,128}$/.test(sessionId) &&
    !["disconnected", "unauthorized", "retired"].includes(state.reason ?? "");
  const facts = {
    ...derived,
    canRefresh,
    reason:
      canRefresh && !allowed
        ? "Input safety evidence is unavailable. Refresh to read it again."
        : derived.reason,
  };
  return {
    facts,
    entries,
    projection,
    state,
    allowed,
    auth,
    scope: policyScope(read),
    openEpochs,
    complete: read.complete,
  };
}

export type ChatPolicyFactsResult = ReturnType<typeof useChatPolicyFacts>;

/**
 * The open chat is restricted (#5208): the host's own taint predicate
 * (`sessionTaint`), read from the last projection this client holds, which
 * a refresh or a disconnect keeps. A card shown in it carries the banner.
 * With no projection at all, nothing is claimed.
 */
export function useActiveChatTainted(): boolean {
  return useChatPolicyFacts().facts.restricted;
}

export interface ChatPolicyControlProps {
  controller: ChatPolicyPanelController;
  phone: boolean;
  onNewChat(): void;
  /** Present while the transcript can still gain earlier turns. */
  earlier?: {
    status: "offline" | "loading" | "failed" | "ready";
    load(): boolean;
  };
  /** Whether the input's turn is in this transcript. */
  canShow(turnId: string): boolean;
  /** Reveal and focus the input's step, or its turn when no step is drawn. */
  onShow(turnId: string, occurrenceId: string, step?: ToolCall): void;
  style?: CSSProperties;
}
