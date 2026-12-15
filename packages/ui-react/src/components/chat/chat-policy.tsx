import { GoogleAllowancesPanel } from "./google-allowances.js";
import type { SafetyHistoryProjection } from "@schlessera/brain-ui-sdk/protocol";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { useStore } from "zustand";
import {
  ChatPolicyPanel,
  ChatProfileGroup,
  PolicyDisc,
  PolicyFilters,
  PolicyHostDetail,
  PolicyHostList,
  PolicyHostRow,
  PolicyInnerView,
  PolicyPlaceholderRow,
  PolicySpend,
  chatPolicyTitle,
  type ChatPolicyState,
  type ChatPolicyUnknown,
  type ChatProfileFacts,
  type PolicyDetailAction,
  type PolicyDetailReason,
  type PolicyFilter,
  type PolicyLimitLine,
  type PolicyOccurrence,
  type PolicyOccurrenceState,
} from "@schlessera/brain-ui-kit";
import { useBrainUiRoot } from "../../root-context.js";
import { activeChat, useChatStore } from "../../stores/chat-store.js";
import type { SafetyState } from "../../stores/safety-state.js";
import { safetyEvidence, type SafetyEvidence } from "../../lib/safety-evidence.js";
import { createSafetyReviewer, type SafetyReviewProgress } from "../../lib/safety-reviewer.js";
import { RESTRICTION_EFFECTS } from "../files/untrusted-marks.js";
import { turnToolIndex } from "./turn-tool-index.js";
import { getToolLabel } from "./tool-views.js";
import { registerBuiltinRenderers } from "./renderers/index.js";
import type { ToolCall } from "../../stores/chat-store.js";
import {
  RepositoryRuleScreen,
  RuleScreen,
  useHostRules,
  type HostRule,
} from "./chat-policy-rules.js";
import {
  dayAndTime,
  groupMeta,
  timeRange,
  inFilter,
  latestReceipt,
  policyCounts,
  policyGroups,
  spendSummary,
  type PolicyGroup,
  type PolicyInput,
} from "./chat-policy-groups.js";

/**
 * The chat policy disc and panel (D59), on the kit's overview and inner views
 * (`docs/decisions/chat-policy-overview.md`, #5983). The disc prints the
 * chat's policy state at every width; the panel is the one place its inputs
 * are reviewed. One host's inputs are accepted as one decision, all or
 * nothing (`docs/decisions/per-host-safety-review.md`). Every other input is
 * drawn with the others of its source and detector in its turn (#6025), and
 * is reviewed one at a time, as is every input of a host that does not offer
 * that call. Every review goes through `createSafetyReviewer`.
 */

const formatAuthority = ({ host, port }: { host: string; port: number }) =>
  `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;

const SOURCES: Record<SafetyEvidence["occurrence"]["source"], string> = {
  web_fetch: "Web fetch",
  web_search: "Web search",
  staged_share: "Shared input",
  chat_attachment: "Chat attachment",
  workspace_read: "Workspace read",
  mcp_document: "External tool input",
  user_marked: "Marked untrusted",
  fetching_command: "Fetching command",
  unclassified_command: "Unclassified command",
  compute_output: "Compute output",
  apify_result: "Apify result",
  github_result: "GitHub result",
  google_result: "Google content",
  egress_connection: "Network input",
  legacy_unknown: "Input with an unknown source",
};

/**
 * Why a search result needs review, in words: the source of the matches it
 * returned (#6025). Never only "Local search result".
 */
const SEARCH_SOURCES: Record<SafetyEvidence["occurrence"]["source"], string> = {
  web_fetch: "a fetched web page",
  web_search: "web search results",
  staged_share: "a shared file",
  chat_attachment: "a chat attachment",
  workspace_read: "files in a workspace",
  mcp_document: "an external tool's document",
  user_marked: "a path marked untrusted",
  fetching_command: "a fetching command's output",
  unclassified_command: "an unclassified command's output",
  compute_output: "compute output",
  apify_result: "an Apify result",
  github_result: "a GitHub result",
  google_result: "Google content",
  egress_connection: "a network connection",
  legacy_unknown: "not proven inside the brain",
};

/** An input waiting for review: delivered, not accepted, not trusted at admission. */
export function unresolvedInput(entry: SafetyEvidence) {
  return (
    entry.exposure !== "not_delivered" && !entry.decision && !entry.occurrence.admission?.trusted
  );
}

/** Why the host reports an input's tool as unknown (#4513): it saw several
 * names under its tool-use ID, or could not check every ID of the turn. */
function unknownAttribution(
  flags: readonly { bindingId: string; toolUseIds: readonly string[] | null }[] | undefined,
  entry: SafetyEvidence,
): "id" | "turn" | undefined {
  const id = entry.occurrence.entry?.toolUseId;
  if (!id) return undefined;
  const flag = flags?.find((f) => f.bindingId === entry.occurrence.bindingId);
  return !flag
    ? undefined
    : flag.toolUseIds === null
      ? "turn"
      : flag.toolUseIds.includes(id)
        ? "id"
        : undefined;
}

/**
 * What a restricted chat does (D59 P2), as the host enforces it: recognised
 * outward actions ask first (`prepareOutwardPlan`,
 * `packages/host-runtime/src/server/outward-policy.ts`; a voice turn refuses them,
 * and an opaque script is not one), protected changes
 * are journaled, and the egress proxy admits the untrusted allow-list, hosts
 * this chat already contacted, a source the owner allows sending to while
 * restricted, a connection the owner approves on its Network card, and a host
 * named by a read the extraction check approved, plus the host's inference
 * and provider relays, which never taint (`prepareTurnEgress`,
 * `packages/ui-server/src/brain/turn-egress.ts`). The band's tooltip says
 * each in one line; "Exact rules" opens these words.
 */
const CHAT_RESTRICTION_EFFECTS = [
  "Recognised outward actions (visible git pushes, GitHub writes, outward tools, and curl or wget sends) ask you first, even ones your policy allows; in a voice turn they are refused. An opaque script is not recognised as one.",
  RESTRICTION_EFFECTS[1],
  "On turns that run through the egress proxy, web access is limited to the untrusted allow-list, sites this chat already contacted, sources you allow sending to while restricted, connections you approve when asked, hosts named by a read the extraction check approved, and the host's own model-provider relays. Your other web rules still apply.",
];

/** The three restriction lines of the band's tooltip, in short. */
const LIMIT_LINES: PolicyLimitLine[] = [
  {
    icon: "link",
    text: "Pushes, GitHub writes and sends ask you first. In a voice turn they're refused",
  },
  { icon: "edit", text: "Skill, instruction and memory edits are flagged" },
  {
    icon: "repeat",
    text: "Web only to sites this chat already used, or that you allow",
  },
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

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
  openAt(target?: readonly string[]): void;
  close(): void;
}

const ChatPolicyContext = createContext<ChatPolicyPanelController | null>(null);
export const ChatPolicyProvider = ChatPolicyContext.Provider;
/** Null outside Chat: a step mark there opens nothing. */
export function useChatPolicyPanel() {
  return useContext(ChatPolicyContext);
}

export function useChatPolicyController(): ChatPolicyPanelController {
  const [state, setState] = useState<{
    open: boolean;
    target: readonly string[] | null;
    request: number;
  }>({
    open: false,
    target: null,
    request: 0,
  });
  const openAt = useCallback(
    (target?: readonly string[]) =>
      setState((s) => ({
        open: true,
        target: target?.length ? [...target] : null,
        request: s.request + 1,
      })),
    [],
  );
  // A no-op when already closed: the same state keeps the controller stable.
  const close = useCallback(
    () => setState((s) => (s.open || s.target ? { ...s, open: false, target: null } : s)),
    [],
  );
  return useMemo(() => ({ ...state, openAt, close }), [state, openAt, close]);
}

/** The chat's profile facts, published by the composer's one `useSessionProfile` (D59 P5). */
export interface ChatProfileSlot {
  chat: ChatProfileFacts;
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

/** The store-derived facts, retained through a refresh within one history scope. */
function useChatPolicyFacts() {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety),
    sessionId = useChatStore((s) => s.activeSessionId),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const scope = `${sessionId}\0${root.authLock.epoch()}\0${state.historyScopeKey}`;
  const allowed =
    auth === "active" &&
    state.supported &&
    (state.status !== "unavailable" || state.reason === "disconnected");
  // A refresh clears records and projection until its first page: keep the
  // last read for this scope, read-only, so rows and marks do not flicker.
  type RetainedPolicy = {
    scope: string;
    entries: SafetyEvidence[];
    projection: SafetyHistoryProjection | null;
    complete: boolean;
  };
  const live = useMemo(() => [...safetyEvidence(state.records).values()], [state.records]);
  const computeRetained = (prev: RetainedPolicy): RetainedPolicy => {
    if (!allowed) {
      if (
        prev.scope === scope &&
        prev.entries.length === 0 &&
        prev.projection === null &&
        !prev.complete
      ) {
        return prev;
      }
      return { scope, entries: [], projection: null, complete: false };
    }
    const base: RetainedPolicy =
      prev.scope !== scope ? { scope, entries: [], projection: null, complete: false } : prev;
    // Once a complete read is held, only another complete read replaces it: a
    // refresh's first page can hold an input without the verdict that resolved
    // it. Before then, each page is the best evidence there is.
    const nextEntries =
      state.status === "ready" ? live : !base.complete && live.length ? live : base.entries;
    const nextComplete = state.status === "ready" ? true : base.complete;
    const nextProjection = state.projection ?? base.projection;
    if (
      base === prev &&
      nextEntries === prev.entries &&
      nextComplete === prev.complete &&
      nextProjection === prev.projection
    ) {
      return prev;
    }
    return {
      scope,
      entries: nextEntries,
      projection: nextProjection,
      complete: nextComplete,
    };
  };
  const [retained, setRetained] = useState<RetainedPolicy>(() =>
    computeRetained({
      scope: "",
      entries: [],
      projection: null,
      complete: false,
    }),
  );
  const currentRetained = computeRetained(retained);
  if (currentRetained !== retained) {
    setRetained(currentRetained);
  }
  const entries = allowed ? currentRetained.entries : [];
  const projection = allowed ? (state.projection ?? currentRetained.projection) : null;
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
    scope,
    openEpochs,
    complete: currentRetained.complete,
  };
}

/**
 * The open chat is restricted (#5208): the host's own taint predicate
 * (`sessionTaint`), read from the last projection this client holds, which
 * a refresh or a disconnect keeps. A card shown in it carries the banner.
 * With no projection at all, nothing is claimed.
 */
export function useActiveChatTainted(): boolean {
  return useChatPolicyFacts().facts.restricted;
}

interface ChatPolicyControlProps {
  controller: ChatPolicyPanelController;
  phone: boolean;
  onNewChat(): void;
  /** Whether the input's turn is in this transcript. */
  canShow(turnId: string): boolean;
  /** Reveal and focus the input's step, or its turn when no step is drawn. */
  onShow(turnId: string, occurrenceId: string): void;
  style?: CSSProperties;
}

/** A review's result: who it named, so its inputs show it together. */
type ReviewOutcome = SafetyReviewProgress & {
  ids: readonly string[];
  /** The host of a per-host accept; null for one input's review. */
  host: string | null;
  /** A turn's inputs of one source accepted as one decision (#6023): the group in words. */
  group?: string;
};
type Outcomes = Readonly<Record<string, ReviewOutcome>>;
type Report = (targetScope: string, key: string, value: ReviewOutcome | null) => void;

const EMPTY_OUTCOMES: Outcomes = {};

/** An inner view: a row's detail, the long-form restriction rules, or the chat's limits. */
/** A repository rule's outcome key: one input's own save, never a host (#3615). */
const REPOSITORY_RULE = "repository-rule:";
type PolicyView =
  | { kind: "detail"; key: string }
  /** A host's rule screen, with the inputs its detail drew that can be accepted. */
  | { kind: "rule"; key: string; ids: readonly string[] }
  | { kind: "exact" }
  | { kind: "limits" };

/** The disc, its panel and the one live region that announces a state change. */
export function ChatPolicyControl(p: ChatPolicyControlProps) {
  const root = useBrainUiRoot();
  const { facts, entries, projection, state, allowed, auth, scope, openEpochs, complete } =
    useChatPolicyFacts();
  const sessionId = useChatStore((s) => s.activeSessionId);
  // Review results outlive their rows: closing the panel or a live verdict
  // unmounts a detail while its review is still in flight. Keying by scope
  // ensures a settling reviewer from a previous chat never overwrites the
  // active chat's outcomes and stays visible if the owner returns to that
  // chat (#5142).
  const [outcomes, setOutcomes] = useState<Readonly<Record<string, Outcomes>>>({});
  if (auth !== "active" && scope in outcomes) {
    setOutcomes((current) => {
      if (!(scope in current)) return current;
      const next = { ...current };
      delete next[scope];
      return next;
    });
  }
  const outcomeMap = auth === "active" ? (outcomes[scope] ?? EMPTY_OUTCOMES) : EMPTY_OUTCOMES;
  const [announced, setAnnounced] = useState("");
  // An event's words: the region empties first, so the same words said again
  // ("Rule removed" for a second host) are a change it announces (#5987 review).
  // Called only from settled async work, never while React renders.
  const say = useCallback((text: string) => {
    flushSync(() => setAnnounced(""));
    setAnnounced(text);
  }, []);
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const reportForScope = useCallback<Report>(
    (targetScope, key, value) => {
      setOutcomes((current) => {
        const existing = current[targetScope];
        if (value && value.stage !== "review")
          return { ...current, [targetScope]: { ...existing, [key]: value } };
        if (!existing || !(key in existing)) return current;
        const nextScope = { ...existing };
        delete nextScope[key];
        if (Object.keys(nextScope).length === 0) {
          const next = { ...current };
          delete next[targetScope];
          return next;
        }
        return { ...current, [targetScope]: nextScope };
      });
      // A committed per-host accept is said once, in the chat it was made in.
      if (value?.stage === "committed" && value.host && targetScope === scopeNow.current)
        say(`Accepted ${value.ids.length} from ${value.host}`);
      // A turn's inputs of one source, likewise (#6023).
      if (value?.stage === "committed" && value.group && targetScope === scopeNow.current)
        say(`Accepted ${value.ids.length} ${value.group}`);
      // A rule saved from the panel, likewise (#5987).
      if (
        value?.stage === "committed" &&
        (key.startsWith("rule:") || key.startsWith(REPOSITORY_RULE)) &&
        targetScope === scopeNow.current
      )
        say("Rule saved");
    },
    [say],
  );
  const reportRule = useCallback(
    (targetScope: string, key: string, value: SafetyReviewProgress | null) =>
      reportForScope(targetScope, key, value ? { ...value, ids: [], host: null } : null),
    [reportForScope],
  );
  const profile = useChatProfileSlot()?.value ?? null;
  const strict = profile?.chat.profile === "strict";
  const disc = useRef<HTMLButtonElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    initial = useRef<HTMLElement | null>(null);
  const showing = useRef(false);
  const { open, target } = p.controller;
  useEffect(() => {
    if (open) profile?.refresh();
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- refresh profile facts only when the policy panel opens, not on every profile object update.
  }, [open]);
  useEffect(() => {
    if (auth !== "active") p.controller.close();
  }, [auth, p.controller]);

  // One polite announcement per settled state: a refresh that passes through
  // "unknown" for a moment says nothing.
  const title = chatPolicyTitle(facts.state, { count: facts.count, strict });
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    const timer = setTimeout(() => setAnnounced(`Chat policy: ${title}`), 700);
    return () => clearTimeout(timer);
  }, [title]);

  const messages = useChatStore((s) => activeChat(s).messages);
  const index = turnToolIndex(messages);
  const attribution = projection?.attributionUnknown,
    attributionLoaded = !!projection;
  // The drawn step that carries the mark is the input's call, as the step
  // popover reads it (#4513): none when the host could not attribute it.
  const callOf = (entry: SafetyEvidence): ToolCall | null | undefined =>
    unknownAttribution(attribution, entry)
      ? null
      : !attributionLoaded && entry.occurrence.entry
        ? undefined
        : (() => {
            const turn = index.get(entry.occurrence.turnId),
              id = entry.occurrence.entry?.toolUseId;
            return id
              ? (turn?.firstStep.get(id) ?? turn?.calls.find((tool) => tool.id === id))
              : undefined;
          })();
  const toolName = (entry: SafetyEvidence) => {
    const call = callOf(entry);
    return call === null ? null : call?.name;
  };
  // A step's label as the transcript draws it (#6025): the renderer's name for
  // the tool and its summary of the call, plus the path a search ran in.
  registerBuiltinRenderers(root.renderers);
  const backendId = useChatStore(
    (s) => (s.activeSessionId ? s.backendIds[s.activeSessionId] : undefined) ?? "claude",
  );
  const stepOf = (entry: SafetyEvidence): PolicyOccurrence["step"] => {
    const call = callOf(entry);
    if (!call) return undefined;
    try {
      const renderer = root.renderers.resolve(call, backendId);
      const tool =
        typeof renderer?.label === "function"
          ? renderer.label(call)
          : (renderer?.label ?? getToolLabel(call.name));
      const path = typeof call.input?.path === "string" ? call.input.path : null;
      const argument = [renderer?.summary?.(call) ?? null, path].filter(Boolean).join(" ");
      return { tool, argument: argument || undefined };
    } catch {
      // A renderer that fails here fails in the chat too, where its boundary says so.
      return { tool: getToolLabel(call.name) };
    }
  };
  // Each turn's number in the transcript, for the rows of inputs per turn.
  const turnNumbers = useMemo(() => {
    const numbers = new Map<string, number>();
    for (const m of messages) {
      const turn = m.turnId ?? m.streamTurnId;
      if (turn && !numbers.has(turn)) numbers.set(turn, numbers.size + 1);
    }
    return numbers;
  }, [messages]);
  const turnOf = (g: PolicyGroup) =>
    g.host ? undefined : turnNumbers.get(g.inputs[0]!.entry.occurrence.turnId);

  const groups = useMemo(() => policyGroups(entries, openEpochs), [entries, openEpochs]);
  const { total, counts } = policyCounts(groups);

  // Which view is open, the one filter, and how many rows are drawn. All
  // three start afresh each time the panel opens.
  const [view, setView] = useState<PolicyView | null>(null);
  const [filter, setFilter] = useState<PolicyFilter | null>(null);
  const [shown, setShown] = useState(20);
  const [handled, setHandled] = useState<string | null>(null);
  const targetKey = target?.join(" ") ?? "";
  // Each request is handled once, the same mark pressed again included.
  const requestKey = `${p.controller.request ?? 0}\0${targetKey}`;
  if (!open && (view || filter || shown !== 20 || handled !== null)) {
    setView(null);
    setFilter(null);
    setShown(20);
    setHandled(null);
  }
  const targets = useMemo(() => new Set(targetKey ? targetKey.split(" ") : []), [targetKey]);
  const targeted = groups.filter((g) => g.inputs.some((i) => targets.has(i.entry.occurrence.id)));
  // A step mark's inputs: one row opens straight into its detail, several
  // open the overview with those rows highlighted and drawn.
  if (open && handled !== requestKey) {
    setHandled(requestKey);
    setFilter(null);
    setView(targeted.length === 1 ? { kind: "detail", key: targeted[0]!.key } : null);
    // The targeted rows are drawn, so Back from a detail finds its row.
    const last = Math.max(-1, ...targeted.map((g) => groups.indexOf(g)));
    if (last >= 0) setShown((n) => Math.max(n, Math.ceil((last + 1) / 20) * 20));
  }
  const viewGroup =
    view?.kind === "detail" || view?.kind === "rule"
      ? groups.find((g) => g.key === view.key)
      : undefined;
  // The repository of the one read a repository rule screen was opened for (#3615).
  const viewRead =
    view?.kind === "rule" && viewGroup && !viewGroup.host
      ? repositoryReadOf(viewGroup.inputs.find((i) => i.entry.occurrence.id === view.ids[0])?.entry)
      : null;
  // A row that no longer exists (another chat, a sign-out) has no detail.
  if ((view?.kind === "detail" || view?.kind === "rule") && !viewGroup) setView(null);

  // Rules saved from the panel (#5987), read for every host, so the rules
  // count and filter cover them all, not only the drawn page.
  const hostRules = useHostRules(
    groups.flatMap((g) => (g.host ? [g.host] : [])),
    open,
    say,
  );
  const ruleOf = (g: PolicyGroup): HostRule | undefined =>
    g.host ? hostRules.rules[g.host] : undefined;
  const hasRule = (g: PolicyGroup) => {
    const rule = ruleOf(g);
    return rule?.state === "saved" || rule?.state === "removing" || rule?.state === "unconfirmed";
  };
  const ruleCount = groups.filter(hasRule).length;

  const rows = useRef(new Map<string, HTMLElement>());
  const visibleGroups = groups.filter((g) =>
    filter === "rules" ? hasRule(g) : inFilter(g, filter),
  );
  const page = visibleGroups.slice(0, shown);
  const firstTargeted = targeted.length > 1 ? page.find((g) => targeted.includes(g)) : undefined;
  const highlightNode = useRef<HTMLElement | null>(null);
  // A new callback for each target, so the kit attaches it afresh: the first
  // occurrence it gives it to, in drawn order, is the one focused.
  const highlightRef = useMemo(() => {
    let assigned = false;
    return (node: HTMLLIElement | null) => {
      if (!node || assigned) return;
      assigned = true;
      highlightNode.current = node;
      // Set while the panel commits: the phone sheet reads it in its own layout effect.
      initial.current = node;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- a new callback for each request is the point: the kit attaches it afresh.
  }, [requestKey]);
  // Opened from a mark, focus starts on its input: the occurrence in a
  // detail, or the first highlighted row. Read by the panel once it is placed.
  const focusDetail = view?.kind === "detail" && targeted.length === 1;
  const wantsFocus = focusDetail || !!firstTargeted;
  useLayoutEffect(() => {
    initial.current = focusDetail
      ? highlightNode.current?.isConnected
        ? highlightNode.current
        : null
      : firstTargeted
        ? (rows.current.get(firstTargeted.key) ?? null)
        : null;
  });

  // A mark pressed while the panel is already open moves focus to its input.
  const openedWith = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      openedWith.current = null;
      return;
    }
    if (openedWith.current === null) {
      openedWith.current = requestKey;
      return;
    }
    if (openedWith.current === requestKey) return;
    openedWith.current = requestKey;
    const node = focusDetail
      ? highlightNode.current
      : firstTargeted
        ? rows.current.get(firstTargeted.key)
        : null;
    if (node?.isConnected) {
      node.focus({ preventScroll: true });
      node.scrollIntoView({ block: "nearest" });
    }
  });

  // Back from a row's detail or rule screen returns focus to that row,
  // wherever the view was opened from.
  const detailOf = useRef<string | null>(null);
  useLayoutEffect(() => {
    const was = detailOf.current;
    detailOf.current = view?.kind === "detail" || view?.kind === "rule" ? view.key : null;
    if (was && !view) rows.current.get(was)?.focus({ preventScroll: true });
  }, [view]);

  // A save settles on the rule screen: a saved rule returns to its row, now a
  // receipt; a rule not confirmed says so on its row until Check reads it.
  const ruleOutcomes = Object.entries(outcomeMap)
    .filter(
      ([key, o]) =>
        (key.startsWith("rule:") || key.startsWith(REPOSITORY_RULE)) && o.stage !== "pending",
    )
    .map(([key, o]) => `${key}\0${o.stage}`)
    .join("\n");
  const seenRules = useRef("");
  useEffect(() => {
    if (ruleOutcomes === seenRules.current) return;
    const before = new Set(seenRules.current.split("\n"));
    seenRules.current = ruleOutcomes;
    for (const line of ruleOutcomes ? ruleOutcomes.split("\n") : []) {
      if (before.has(line)) continue;
      const [key, stage] = line.split("\0") as [string, string];
      // A repository save closes its own screen once committed; its screen says
      // when it is not confirmed. It never reads a host's rule status.
      if (key.startsWith(REPOSITORY_RULE)) {
        const id = key.slice(REPOSITORY_RULE.length);
        if (stage === "committed")
          setView((v) => (v?.kind === "rule" && v.ids[0] === id ? null : v));
        continue;
      }
      const host = key.slice("rule:".length);
      if (stage === "committed") {
        hostRules.check(host);
        setView((v) => (v?.kind === "rule" && v.key === `host:${host}` ? null : v));
      } else if (stage === "unknown" || stage === "partial")
        hostRules.mark(host, { state: "unconfirmed" });
    }
  }, [ruleOutcomes, hostRules]);

  // Focus after a committed accept: the detail closes, and focus moves to the
  // next row with inputs to review, or to the heading when none is left. A
  // live verdict can settle the inputs before the commit's own refresh, which
  // then redraws the rows: the target is kept, and focus restored if that read
  // dropped it, until the refresh after the commit has settled.
  const after = useRef<{
    key: string;
    /** The outcome this accept reports under. */
    outcome: string;
    ids: readonly string[];
    closed: boolean;
    order: string[];
    tick: number;
    focused: boolean;
    reading: boolean;
  } | null>(null);
  const reviewIds = useMemo(
    () =>
      new Set(
        groups.flatMap((g) =>
          g.inputs.filter((i) => i.state === "review").map((i) => i.entry.occurrence.id),
        ),
      ),
    [groups],
  );
  useLayoutEffect(() => {
    const pending = after.current;
    if (!pending) return;
    if (state.refreshTick > pending.tick && state.status !== "ready") pending.reading = true;
    if (state.status !== "ready" || pending.ids.some((id) => reviewIds.has(id))) return;
    if (!pending.closed && view?.kind === "detail" && view.key === pending.key) {
      pending.closed = true;
      setView(null);
      return;
    }
    pending.closed = true;
    const active = document.activeElement;
    if (!pending.focused || !active || active === document.body || !active.isConnected) {
      const toReview = new Set(groups.filter((g) => g.counts.review > 0).map((g) => g.key));
      const next =
        pending.order.slice(pending.order.indexOf(pending.key) + 1).find((k) => toReview.has(k)) ??
        groups.find((g) => toReview.has(g.key))?.key;
      const row = next ? rows.current.get(next) : undefined;
      (row ?? heading.current)?.focus({ preventScroll: false });
      pending.focused = true;
    }
    // No read follows an accept whose result is unknown or refused.
    const settled = outcomeMap[pending.outcome];
    if (
      pending.reading ||
      (settled && settled.stage !== "pending" && settled.stage !== "committed")
    )
      after.current = null;
  }, [groups, reviewIds, state.status, state.refreshTick, view, outcomeMap]);
  useEffect(() => {
    if (!open) after.current = null;
  }, [open]);

  const show = (entry: SafetyEvidence) => {
    showing.current = true;
    p.controller.close();
    p.onShow(entry.occurrence.turnId, entry.occurrence.id); // The sheet returns focus in a microtask after it closes; the reveal has focused the input by then.
    setTimeout(() => {
      showing.current = false;
    }, 0);
  };
  const trustedSources = () => {
    p.controller.close();
    root.stores.ui.getState().openSettings("security");
  };
  const newChat = () => {
    p.controller.close();
    p.onNewChat();
  };

  // Unknown never looks normal: the first read, offline with the last read
  // shown, or a read that failed.
  const unknown: ChatPolicyUnknown | undefined =
    facts.state !== "unknown"
      ? undefined
      : state.reason === "disconnected" && allowed
        ? "offline"
        : allowed && (state.status === "loading" || state.status === "partial")
          ? "reading"
          : "unavailable";
  const dimmed = facts.state === "unknown";
  // The band's Review opens the largest group to review; the first such row on a tie.
  const firstToReview = groups.reduce<PolicyGroup | undefined>(
    (best, g) => (g.counts.review > (best?.counts.review ?? 0) ? g : best),
    undefined,
  );
  const [gmail, setGmail] = useState(0);
  const limits: PolicyLimitLine[] = [
    ...LIMIT_LINES,
    ...(gmail > 0
      ? [
          {
            icon: "mail" as const,
            text: `Gmail: ${plural(
              gmail,
              "allowance",
            )} you gave this chat still ${gmail === 1 ? "applies" : "apply"}`,
          },
        ]
      : []),
    ...(strict
      ? [
          {
            icon: "scope" as const,
            text: "Strict mode: the brain is read-only, and edits go through server tools",
          },
        ]
      : []),
  ];
  const subtitle =
    facts.state === "review"
      ? "Clear them to return to normal"
      : facts.state === "restricted"
        ? facts.blocked
          ? `${plural(facts.blocked, "input")} can't be cleared`
          : facts.structural
            ? "Accepting inputs can't lift it"
            : facts.reason
        : facts.state === "recording"
          ? facts.starting
            ? "Restricted until the host confirms recording"
            : "New actions stay restricted until it finishes"
          : facts.state === "normal"
            ? entries.length
              ? "Every input is accepted, trusted or refused"
              : "No untrusted input in this chat"
            : unknown === "reading"
              ? "Reading input history…"
              : unknown === "offline"
                ? "Showing the last read · refreshes on reconnect"
                : facts.reason;
  const bandAction =
    facts.state === "review" && firstToReview
      ? () => setView({ kind: "detail", key: firstToReview.key })
      : facts.state === "restricted" && facts.newChatGuidance
        ? newChat
        : unknown === "unavailable" && facts.canRefresh
          ? state.refresh
          : undefined;

  // A row whose accept has an unknown result says so, even once its inputs moved on.
  const unsettled = (g: PolicyGroup) =>
    Object.values(outcomeMap).some(
      (o) =>
        (o.stage === "unknown" || o.stage === "partial") &&
        g.inputs.some((i) => o.ids.includes(i.entry.occurrence.id)),
    );
  // A settled host with a rule saved from the panel is a receipt: Undo, or
  // Check while the rule is not confirmed (#5987).
  const rowOf = (
    g: PolicyGroup,
  ): Pick<Parameters<typeof PolicyHostRow>[0], "state" | "meta" | "action"> => {
    const meta = unsettled(g)
      ? `${groupMeta(g, turnOf(g))} · result unknown`
      : groupMeta(g, turnOf(g));
    const rule = ruleOf(g);
    const settledRow = g.counts.review === 0 && g.counts.arriving === 0;
    if (rule?.state === "unconfirmed")
      return {
        state: "unconfirmed",
        meta: "Rule not confirmed",
        action: {
          label: "Check",
          ariaLabel: `Check the rule for ${g.host}`,
          onPress: () => hostRules.check(g.host!),
        },
      };
    if (rule?.state === "removed") {
      // What the rule accepted stays accepted: its save's own decision, and
      // every input it trusted at admission since (Q3 on #5914).
      const stay = new Set([
        ...rule.accepted,
        ...g.inputs
          .filter(
            (i) =>
              i.entry.occurrence.admission?.trusted &&
              i.entry.occurrence.admission.ruleId === rule.ruleId,
          )
          .map((i) => i.entry.occurrence.id),
      ]).size;
      return {
        state: g.state,
        meta: `Rule removed · ${stay} ${stay === 1 ? "input stays" : "inputs stay"} accepted`,
      };
    }
    if (rule?.state === "removing")
      return { state: settledRow ? "rule" : g.state, meta: `${meta} · removing the rule…` };
    if (rule?.state === "saved")
      return settledRow
        ? {
            state: g.counts.cleared === g.inputs.length ? "cleared" : "rule",
            meta: `${meta} · trusted from now on`,
            action: {
              label: "Undo",
              ariaLabel: `Undo the rule for ${g.host}`,
              onPress: () => void hostRules.undo(g.host!),
            },
          }
        : { state: g.state, meta: `${meta} · trusted from now on` };
    return { state: g.state, meta };
  };
  const allHosts = visibleGroups.every((g) => g.host);
  const word = filter === "review" ? "to review" : filter;
  const note = filter
    ? visibleGroups.length
      ? `Showing ${word} only · ${plural(visibleGroups.length, allHosts ? "host" : "row")}`
      : `Nothing ${word} in this chat.`
    : groups.length === 0 && unknown === "reading"
      ? "Reading…"
      : groups.length === 0 && (facts.state === "review" || facts.state === "recording")
        ? "No inputs yet."
        : groups.length === 0 && unknown === "unavailable"
          ? "Treat this chat as restricted until it can be read."
          : undefined;
  const list = (
    <>
      {groups.length || note ? (
        <PolicyHostList
          note={note}
          onShowAll={filter ? () => setFilter(null) : undefined}
          more={
            visibleGroups.length > page.length
              ? {
                  left: visibleGroups.length - page.length,
                  onMore: () => setShown(shown + 20),
                }
              : undefined
          }
        >
          {page.length
            ? page.map((g) => (
                <PolicyHostRow
                  key={`${scope}:${g.key}`}
                  ref={(node) => {
                    if (node) rows.current.set(g.key, node);
                    else rows.current.delete(g.key);
                    // Set while the panel commits: the phone sheet reads it in its own layout effect.
                    if (node && g === firstTargeted) initial.current = node;
                  }}
                  {...rowOf(g)}
                  label={g.host ?? sourceOf(g.inputs[0]!.entry)}
                  highlighted={targets.size > 0 && targeted.includes(g)}
                  dimmed={dimmed}
                  onOpen={() => setView({ kind: "detail", key: g.key })}
                />
              ))
            : !groups.length && unknown === "reading"
              ? [0, 1].map((i) => <PolicyPlaceholderRow key={i} />)
              : null}
        </PolicyHostList>
      ) : null}
      {/* What the owner still allowed while restricted: the chat's Gmail allowances (#4212), remounted per chat, owner and restricted interval. */}
      {facts.restricted && sessionId && (
        <GoogleAllowancesPanel key={scope} sessionId={sessionId} onCount={setGmail} />
      )}
    </>
  );

  const receipt = useChatStore((s) => {
    const buffer = activeChat(s);
    return latestReceipt([
      ...Object.values(buffer.journals ?? {}),
      ...buffer.messages.map((m) => m.journal),
    ]);
  });
  const spend = spendSummary(receipt);
  const profileName = profile?.chat.profile;

  const live = (
    <p role="status" aria-live="polite" className="sr-only" data-chat-policy-live="">
      {announced}
    </p>
  );
  // One live region. While the phone sheet is open the rest of the page is
  // inert, so the region moves into the sheet: into the inner view while one
  // is open, since the overview is hidden then.
  const liveIn = !(open && p.phone) ? "page" : view ? "view" : "overview";

  const inner =
    view?.kind === "detail" && viewGroup ? (
      <HostDetail
        key={`${scope}:${viewGroup.key}`}
        scope={scope}
        group={viewGroup}
        ready={complete && state.status === "ready"}
        targets={targets}
        highlightRef={highlightRef}
        toolName={toolName}
        stepOf={stepOf}
        turn={turnOf(viewGroup)}
        attribution={(entry) => unknownAttribution(attribution, entry)}
        canShow={p.canShow}
        onShow={show}
        outcomes={outcomeMap}
        reportForScope={reportForScope}
        onBack={() => setView(null)}
        onNewChat={newChat}
        onTrustedSources={trustedSources}
        onRule={(ids) => setView({ kind: "rule", key: viewGroup.key, ids })}
        onCommit={(key, outcome, ids) => {
          after.current = {
            key,
            outcome,
            ids,
            closed: false,
            order: groups.map((g) => g.key),
            tick: root.stores.safety.getState().refreshTick,
            focused: false,
            reading: false,
          };
        }}
        live={liveIn === "view" ? live : null}
      />
    ) : view?.kind === "rule" && viewGroup?.host ? (
      <RuleScreen
        key={`${scope}:rule:${viewGroup.key}`}
        scope={scope}
        host={viewGroup.host}
        ruleOccurrenceId={viewGroup.inputs[0]!.entry.occurrence.id}
        exact={describe(viewGroup.inputs[0]!.entry, null).destination ?? viewGroup.host}
        accept={view.ids}
        blocked={viewGroup.counts.blocked}
        others={Math.max(
          0,
          counts.review + counts.blocked - view.ids.length - viewGroup.counts.blocked,
        )}
        outcome={outcomeMap[`rule:${viewGroup.host}`] ?? null}
        stays={!!facts.structural || facts.state === "unknown"}
        report={reportRule}
        onBack={() => setView({ kind: "detail", key: viewGroup.key })}
        live={liveIn === "view" ? live : null}
      />
    ) : view?.kind === "rule" && viewGroup && viewRead ? (
      <RepositoryRuleScreen
        key={`${scope}:rule:${viewGroup.key}`}
        scope={scope}
        occurrenceId={view.ids[0]}
        repository={repositoryName(viewRead)}
        others={Math.max(0, counts.review + counts.blocked - 1)}
        outcome={outcomeMap[`${REPOSITORY_RULE}${view.ids[0]}`] ?? null}
        stays={!!facts.structural || facts.state === "unknown"}
        report={reportRule}
        backLabel={sourceOf(viewGroup.inputs[0]!.entry)}
        onBack={() => setView({ kind: "detail", key: viewGroup.key })}
        live={liveIn === "view" ? live : null}
      />
    ) : view?.kind === "exact" ? (
      <PolicyInnerView backLabel="Chat policy" onBack={() => setView(null)}>
        {liveIn === "view" && live}
        <ul
          className="m-0 list-disc space-y-1 py-0 pl-5 text-xs text-foreground"
          data-policy-exact-rules=""
        >
          {CHAT_RESTRICTION_EFFECTS.map((effect) => (
            <li key={effect}>{effect}</li>
          ))}
        </ul>
        <p className="m-0 text-xs text-muted-foreground">
          Coverage describes the host's supported detectors. It does not verify content safety.
          Proxied shell local reads and opaque transport may have no tool attribution.
        </p>
      </PolicyInnerView>
    ) : view?.kind === "limits" && profile ? (
      <PolicyInnerView backLabel="Chat policy" onBack={() => setView(null)}>
        {liveIn === "view" && live}
        <div data-policy-limits-view="">
          <ChatProfileGroup chat={profile.chat} />
        </div>
      </PolicyInnerView>
    ) : null;

  return (
    <>
      <PolicyDisc
        ref={disc}
        state={facts.state}
        count={facts.count}
        strict={strict}
        expanded={open}
        controls="chat-policy-panel"
        onClick={() => (open ? p.controller.close() : p.controller.openAt())}
        style={p.style}
      />
      {liveIn === "page" && live}
      <ChatPolicyPanel
        id="chat-policy-panel"
        open={open}
        phone={p.phone}
        anchor={disc}
        state={facts.state}
        count={facts.count}
        strict={strict}
        title={facts.starting ? "Starting recording" : undefined}
        headingRef={heading}
        initialFocus={wantsFocus ? initial : undefined}
        returnFocus={() => (showing.current ? null : disc.current)}
        band={{
          unknown,
          subtitle,
          reason: facts.structural ? facts.reason : undefined,
          limits: facts.restricted
            ? { lines: limits, onExactRules: () => setView({ kind: "exact" }) }
            : undefined,
          onAction: bandAction,
        }}
        filters={
          total > 0 ? (
            <PolicyFilters
              total={total}
              counts={{ ...counts, rules: ruleCount }}
              active={filter}
              dimmed={dimmed}
              onFilter={(next) => {
                setFilter(next);
                setShown(20);
              }}
            />
          ) : undefined
        }
        list={list}
        spend={
          <>
            {liveIn === "overview" && live}
            <PolicySpend
              figures={spend.figures}
              asOf={spend.asOf}
              note={spend.note}
              linkLabel={`${
                profileName === "strict"
                  ? "Strict"
                  : profileName === "governed"
                    ? "Governed"
                    : "Profile"
              } · Limits`}
              onLink={profile ? () => setView({ kind: "limits" }) : undefined}
            />
          </>
        }
        view={inner}
        onClose={() => p.controller.close()}
      />
    </>
  );
}

type RepositoryRead = Extract<SafetyEvidence["occurrence"]["provenance"], { kind: "github_read" }>;
/** The repository of one immutable read, as its verified record names it (#3615). */
function repositoryName(p: RepositoryRead) {
  return `github.com/${p.repository.owner}/${p.repository.repository}`;
}
/** One immutable repository read: its repository and the commit the host read (#3615). */
function repositoryRead(p: RepositoryRead) {
  return `${repositoryName(p)} @ ${p.commit.slice(0, 12)}`;
}
/** One immutable repository read, by its own verified record (#3615), in any row. */
function repositoryReadOf(entry: SafetyEvidence | undefined) {
  const r = entry?.occurrence;
  return r?.detector === "tool_file_input" && r.provenance?.kind === "github_read"
    ? r.provenance
    : null;
}
/** A row's source in words; a search result says where its matches came from (#6025). */
function sourceOf(entry: SafetyEvidence) {
  const r = entry.occurrence;
  return r.detector === "tool_search_output"
    ? `Search result · ${SEARCH_SOURCES[r.source]}`
    : SOURCES[r.source];
}

function describe(entry: SafetyEvidence, toolName: string | null | undefined) {
  const r = entry.occurrence;
  const destination =
    r.provenance?.kind === "web_origin"
      ? `${r.provenance.origin.scheme}://${formatAuthority(r.provenance.origin)}`
      : r.provenance?.kind === "tunnel_authority"
        ? formatAuthority(r.provenance.authority)
        : r.provenance?.kind === "github_read"
          ? repositoryRead(r.provenance)
          : null;
  const action = toolName
    ? ["Grep", "grep", "Glob"].includes(toolName)
      ? `Local search (${toolName})`
      : toolName
    : null;
  return { destination, source: sourceOf(entry), action };
}

/**
 * What a row of inputs that is not a host's is: its source, in a sentence,
 * and, for several, the turn and the times they span.
 */
function inputSummary(group: PolicyGroup, toolName: string | null | undefined, turn?: number) {
  const r = group.inputs[0]!.entry.occurrence,
    many = group.inputs.length > 1;
  const what =
    r.source === "egress_connection" && toolName === undefined
      ? many
        ? "The proxy saw these connections. It could not identify which tool opened them."
        : "The proxy saw this connection. It could not identify which tool opened it."
      : r.detector === "tool_search_output"
        ? r.source === "workspace_read"
          ? "A matched path is in the workspace. Its external origin wasn't verified."
          : r.source === "user_marked"
            ? "A matched path is marked untrusted."
            : r.source === "legacy_unknown"
              ? "The host could not prove that every returned match is inside the brain."
              : `The matches came from ${SEARCH_SOURCES[r.source]}.`
        : r.source === "legacy_unknown"
          ? `The host couldn't identify the source of ${many ? "these inputs" : "this input"}.`
          : `${SOURCES[r.source]} in this chat.`;
  if (!many) return what;
  const from = turn ? ` from turn ${turn}` : "";
  return `${what} ${group.inputs.length} inputs${from}, ${timeRange(group.first, group.last)}.`;
}

/** The reviewer a detail sends through, outliving the detail while a review is in flight. */
function useDetailReviewer(scope: string, groupKey: string, reportForScope: Report) {
  const root = useBrainUiRoot();
  const reviewer = useRef<{
    /** `group` names a turn's inputs of one source, accepted as one decision (#6023). */
    accept(key: string, ids: readonly string[], host: string | null, group?: string): void;
  } | null>(null);
  // A live verdict can settle the inputs before the commit response arrives.
  // The reviewer outlives the detail until its review settles, reporting only
  // into its captured scope so a later chat's outcomes stay intact.
  useEffect(() => {
    let unmounted = false,
      busy = false;
    const job = {
      key: "",
      ids: [] as readonly string[],
      host: null as string | null,
      group: undefined as string | undefined,
    };
    const r = createSafetyReviewer(root, (value) => {
      busy = value.stage === "pending";
      reportForScope(scope, job.key, {
        ...value,
        ids: job.ids,
        host: job.host,
        ...(job.group ? { group: job.group } : {}),
      });
      if (unmounted && !busy) r.dispose();
    });
    reviewer.current = {
      accept(key, ids, host, group) {
        // One review at a time: the reviewer ignores another while one is in
        // flight, so its job is not replaced either.
        if (busy) return;
        job.key = key;
        job.ids = ids;
        job.host = host;
        job.group = group;
        void (host
          ? r.markHostSafe(host, ids)
          : group
            ? r.markGroupSafe(ids)
            : r.markSafe(ids[0]!));
      },
    };
    return () => {
      unmounted = true;
      reviewer.current = null;
      if (!busy) r.dispose();
    };
  }, [root, reportForScope, scope, groupKey]);
  return reviewer;
}

const OCCURRENCE: Record<PolicyInput["state"], PolicyOccurrenceState> = {
  review: "review",
  arriving: "arriving",
  blocked: "blocked",
  cleared: "accepted",
};

/**
 * One row's detail: a host's occurrences and its one "Accept N", one input
 * and its own Accept, or a turn's inputs of one source, each with its step and
 * its own Accept (#6025). The inputs drawn are the inputs accepted: an input
 * that arrives after the detail was drawn is not in it, and stays to review
 * (#5983).
 */
function HostDetail(p: {
  scope: string;
  group: PolicyGroup;
  /** A complete read is held: what is drawn from now on is fixed. */
  ready: boolean;
  targets: ReadonlySet<string>;
  highlightRef: (node: HTMLLIElement | null) => void;
  toolName(entry: SafetyEvidence): string | null | undefined;
  /** The input's step, as the transcript labels it. */
  stepOf(entry: SafetyEvidence): PolicyOccurrence["step"];
  /** The group's turn number in the transcript, for a row of inputs that is not a host's. */
  turn?: number;
  attribution(entry: SafetyEvidence): "id" | "turn" | undefined;
  canShow(turnId: string): boolean;
  onShow(entry: SafetyEvidence): void;
  outcomes: Outcomes;
  reportForScope: Report;
  onBack(): void;
  onNewChat(): void;
  onTrustedSources(): void;
  /** Opens the host's rule screen with the inputs this detail drew that can be accepted. */
  onRule(ids: readonly string[]): void;
  onCommit(key: string, outcome: string, ids: readonly string[]): void;
  live: ReactNode;
}) {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const { group } = p;
  const ids = (g: PolicyGroup) => new Set(g.inputs.map((i) => i.entry.occurrence.id));
  // What the owner sees is fixed once a complete read is held.
  const [drawn, setDrawn] = useState<ReadonlySet<string>>(() => ids(group));
  const [fixed, setFixed] = useState(p.ready);
  if (!fixed) {
    const next = ids(group);
    if (next.size !== drawn.size || [...next].some((id) => !drawn.has(id))) setDrawn(next);
    if (p.ready) setFixed(true);
  }
  // An input a step mark opens the detail at is shown, and so is drawn, even
  // when it arrived after the detail was first drawn.
  const opened = group.inputs.filter(
    (i) => p.targets.has(i.entry.occurrence.id) && !drawn.has(i.entry.occurrence.id),
  );
  if (fixed && opened.length)
    setDrawn(new Set([...drawn, ...opened.map((i) => i.entry.occurrence.id)]));
  const reviewer = useDetailReviewer(p.scope, group.key, p.reportForScope);
  const kept = group.inputs.filter((i) => drawn.has(i.entry.occurrence.id));
  const inputs = kept.length ? kept : group.inputs;
  const session = state.identity && "sessionId" in state.identity ? state.identity : null;
  const readable = state.status === "ready" && !!session,
    owner = state.capabilities?.review === true && auth === "active";
  const recordingFailed = state.projection?.reasons.includes("recording_failed");
  const recording = Boolean(state.projection?.pendingCount);
  const offer = state.capabilities?.hostReview;

  // The review in flight or unsettled for these inputs: the group's, or one
  // input's. A committed one is done, so it never hides another in flight.
  const named = (id: string) =>
    [p.outcomes[group.key], p.outcomes[id]].find((o) => o && o.ids.includes(id));
  const current = [
    p.outcomes[group.key],
    ...inputs.map((i) => p.outcomes[i.entry.occurrence.id]),
  ].find((o) => o && o.stage !== "committed");
  const busy = current?.stage === "pending";
  const unsettled =
    current &&
    (current.stage === "unknown" || current.stage === "refused" || current.stage === "partial");

  const review = inputs.filter((i) => i.state === "review");
  const arriving = inputs.filter((i) => i.state === "arriving");
  const blocked = inputs.filter((i) => i.state === "blocked");
  const reviewIds = review.map((i) => i.entry.occurrence.id);
  const perHost = !!group.host && !!offer && review.length > 0 && review.length <= offer.maxInputs;
  // A turn's inputs of one source: each is accepted on its own, from its own row,
  // and, where the host takes them as one decision, together (#6023).
  const perInput = !group.host && inputs.length > 1;
  const perGroup =
    perInput &&
    !!offer?.groupKinds?.includes("source_turn") &&
    review.length > 1 &&
    review.length <= offer.maxInputs;
  const groupWords = `${sourceOf(inputs[0]!.entry)} inputs${p.turn ? ` from turn ${p.turn}` : ""}`;
  // One input at a time: the highlighted one when it can be accepted, else the most recent.
  const single = review.find((i) => p.targets.has(i.entry.occurrence.id)) ?? review[0];
  const first = inputs[0]!.entry;
  const accept = () => {
    if (perHost) {
      p.onCommit(group.key, group.key, reviewIds);
      reviewer.current?.accept(group.key, reviewIds, group.host);
    } else if (perGroup) {
      p.onCommit(group.key, group.key, reviewIds);
      reviewer.current?.accept(group.key, reviewIds, null, groupWords);
    } else if (single) {
      const id = single.entry.occurrence.id;
      p.onCommit(group.key, id, [id]);
      reviewer.current?.accept(id, [id], null);
    }
  };
  // One input of a group, from its row. The detail stays open while others
  // are left to review; the last one closes it, as an accept of the row does.
  const refocus = useRef<string | null>(null);
  const acceptOne = (id: string) => {
    if (review.every((i) => i.entry.occurrence.id === id)) p.onCommit(group.key, id, [id]);
    else refocus.current = id;
    reviewer.current?.accept(id, [id], null);
  };
  const detailNode = useRef<HTMLDivElement>(null);
  // Continue from the accepted input after the read. At the end of the list,
  // prefer the nearest earlier Accept. A pointer press must never scroll the panel.
  useLayoutEffect(() => {
    const id = refocus.current;
    if (!id || busy || !readable) return;
    refocus.current = null;
    const view = detailNode.current?.closest("[data-policy-view]");
    if (!view) return;
    const index = inputs.findIndex((i) => i.entry.occurrence.id === id);
    const rows = [...view.querySelectorAll("[data-occurrence]")];
    const buttons = rows.map((row) =>
      row.querySelector<HTMLButtonElement>("[data-occurrence-accept]:not([disabled])"),
    );
    const target =
      buttons.slice(index + 1).find(Boolean) ??
      buttons.slice(0, index + 1).findLast(Boolean) ??
      view.querySelector<HTMLElement>("[data-policy-back]");
    target?.focus({ preventScroll: true });
    if (target?.matches(":focus-visible")) target.scrollIntoView({ block: "nearest" });
  });
  const refresh = () => {
    if (current) {
      const key = p.outcomes[group.key] === current ? group.key : current.ids[0]!;
      p.reportForScope(p.scope, key, null);
    }
    state.refresh();
  };
  const trusted: PolicyDetailAction = {
    label: "Trusted sources",
    look: "plain",
    icon: "next",
    onPress: p.onTrustedSources,
  };
  // A host's own rule screen, where the host offers "Save rule" (#5987); any
  // other row, or a host without the offer, links to Trusted sources.
  const rules = !!group.host && state.capabilities?.hostFutureRules === true && owner && readable;
  // "Trust this repository" (#3615) for the one immutable read this detail
  // would accept: a row of its own, or the selected input of a turn's group.
  const repository = !group.host ? repositoryReadOf(single?.entry) : null;
  const repositoryRule =
    !!repository && state.capabilities?.repositoryFutureRules === true && owner && readable;
  const acceptable =
    review.length && !recording && !recordingFailed && review.length <= (offer?.maxInputs ?? 0)
      ? reviewIds
      : [];
  const always: PolicyDetailAction = {
    label: "Always allow…",
    look: "rule",
    ariaLabel: `Always allow ${repository ? repositoryName(repository) : group.host}…`,
    onPress: () => p.onRule(repositoryRule ? [single!.entry.occurrence.id] : acceptable),
  };
  const link = rules || repositoryRule ? always : trusted;

  let reason: PolicyDetailReason | undefined,
    primary: PolicyDetailAction | undefined,
    secondary: PolicyDetailAction | undefined;
  // An input of a group can be accepted from its row exactly when the
  // detail would offer an Accept that is not disabled.
  const acceptsOne =
    perInput && !busy && !unsettled && readable && owner && !recordingFailed && !recording;
  // Keep the action column through the decision and its follow-up read.
  // The read clears the session temporarily, so only acceptsOne can enable it.
  const refreshing = fixed && owner && (state.status === "loading" || state.status === "partial");
  const showAccept = perInput && (acceptsOne || busy || unsettled || refreshing);
  if (busy) primary = { label: "Accepting…", disabled: true, onPress: () => {} };
  else if (unsettled) {
    reason = {
      kind: current!.stage === "refused" ? "unavailable" : "unknown",
      text: current!.message,
    };
    if (readable) primary = { label: "Refresh", look: "plain", onPress: refresh };
  } else if (!readable)
    reason = {
      kind: "unavailable",
      text:
        state.reason === "disconnected"
          ? "Current evidence is unavailable while disconnected. It will refresh on reconnect."
          : "Current evidence is unavailable or incomplete.",
    };
  else if (!owner)
    reason = {
      kind: "unavailable",
      text:
        state.capabilities?.readOnlyReason === "owner_required"
          ? "Only the authenticated owner can accept inputs."
          : "This host has not enabled safety reviews. These inputs stay restricted.",
    };
  else if (recordingFailed) {
    reason = {
      kind: "blocked",
      text: "Recording failed. This chat stays restricted, whatever you accept here.",
    };
    primary = { label: "New chat", onPress: p.onNewChat };
  } else if (review.length && recording) {
    reason = {
      kind: "arriving",
      text: "Still being recorded. You can accept when recording finishes.",
    };
    primary = { label: "Accept", disabled: true, onPress: () => {} };
    secondary = link;
  } else if (review.length && perInput) {
    // Each input's row has its own Accept; where the host takes the turn's
    // inputs as one decision, the group has one too (#6023). One still
    // arriving has none, and the detail says why.
    if (arriving.length)
      reason = {
        kind: "arriving",
        text: "Still arriving. You can accept it when delivery finishes.",
      };
    if (perGroup)
      primary = {
        label: `Accept ${review.length}`,
        ariaLabel: `Accept ${review.length} ${groupWords}`,
        onPress: accept,
      };
    secondary = link;
  } else if (review.length) {
    const { source } = describe(single!.entry, null);
    primary = perHost
      ? {
          label: review.length === 1 ? "Accept" : `Accept ${review.length}`,
          ariaLabel: `Accept ${plural(review.length, "input")} from ${group.host}`,
          onPress: accept,
        }
      : {
          label: "Accept",
          ariaLabel: `Accept ${source} from ${dayAndTime(single!.entry.occurrence.observedAt)}`,
          onPress: accept,
        };
    secondary = link;
  } else if (arriving.length) {
    reason = {
      kind: "arriving",
      text: "Still arriving. You can accept it when delivery finishes.",
    };
    primary = { label: "Accept", disabled: true, onPress: () => {} };
    secondary = link;
  } else if (blocked.length) {
    reason = {
      kind: "blocked",
      text: `${blocked.length === 1 ? "This was" : "These were"} never confirmed as delivered, so ${
        blocked.length === 1 ? "it" : "they"
      } can't be accepted.`,
    };
    if (rules) {
      primary = { ...always, look: "fill" };
      secondary = { label: "New chat", look: "plain", onPress: p.onNewChat };
    } else {
      primary = { label: "New chat", onPress: p.onNewChat };
      secondary = link;
    }
  } else secondary = link;
  if (!primary && secondary) {
    primary = secondary;
    secondary = undefined;
  }

  const occurrences: PolicyOccurrence[] = inputs.map(({ entry, state: s }) => {
    const r = entry.occurrence,
      o = named(r.id);
    // An input of a group accepted on its own is accepted once its decision is
    // committed, before the read that carries it arrives.
    const committed = perInput && s === "review" && o?.stage === "committed";
    const shown: PolicyOccurrenceState =
      o?.stage === "pending"
        ? "accepting"
        : o && (o.stage === "unknown" || o.stage === "partial")
          ? "unknown"
          : committed
            ? "accepted"
            : OCCURRENCE[s];
    const { action, destination } = describe(entry, p.toolName(entry));
    // Every input that is not a host's names its step: the row already names the source.
    const step = !group.host ? p.stepOf(entry) : undefined;
    // A host's row names the host: each occurrence says its scheme and port.
    // Any other row's input says its whole address, when the host recorded one.
    const where = !group.host
      ? (destination ??
        (!perInput
          ? sourceOf(entry)
          : r.detector === "tool_search_output"
            ? SEARCH_SOURCES[r.source]
            : null))
      : r.provenance?.kind === "web_origin"
        ? `${r.provenance.origin.scheme} · :${r.provenance.origin.port}`
        : r.provenance?.kind === "tunnel_authority"
          ? `tunnel · :${r.provenance.authority.port}`
          : null;
    const words =
      shown === "accepting"
        ? "accepting"
        : shown === "unknown"
          ? "result unknown"
          : s === "arriving"
            ? "arriving"
            : s === "blocked"
              ? "not confirmed"
              : s === "cleared" || committed
                ? entry.exposure === "not_delivered"
                  ? "refused before delivery"
                  : r.admission?.trusted
                    ? "trusted at admission"
                    : "accepted by you"
                : null;
    const tool = step ? null : action;
    return {
      id: r.id,
      state: shown,
      time: dayAndTime(r.observedAt),
      meta: [where, tool, words].filter(Boolean).join(" · ") || undefined,
      step,
      onShow: p.canShow(r.turnId) ? () => p.onShow(entry) : undefined,
      accept:
        showAccept && s === "review" && !committed
          ? {
              disabled: !acceptsOne,
              onPress: () => acceptOne(r.id),
              ariaLabel: `Accept the input from ${dayAndTime(r.observedAt)}`,
            }
          : undefined,
      highlighted: p.targets.has(r.id),
    };
  });

  // The unusual facts, only when they apply.
  const facts: { label: string; text: string }[] = [];
  const unattributed = inputs.map((i) => p.attribution(i.entry)).find(Boolean);
  if (unattributed)
    facts.push({
      label: "Tool",
      text:
        unattributed === "turn"
          ? "Unknown. The host could not verify that only one tool used this call ID in this turn."
          : "Unknown. More than one tool used this call ID, so none is proven to be the source.",
    });
  if (inputs.some((i) => i.entry.occurrence.detailPruned))
    facts.push({
      label: "Detail",
      text: "Some source detail has expired. The input and any decision stay recorded.",
    });
  if (
    inputs.some(
      (i) =>
        !i.entry.occurrence.provenance &&
        i.entry.exposure !== "not_delivered" &&
        i.entry.occurrence.detector !== "tool_search_output",
    )
  )
    facts.push({
      label: "Origin",
      text: "The host did not record a verified origin for this input.",
    });
  const rule = inputs.find((i) => i.entry.occurrence.admission?.trusted)?.entry.occurrence
    .admission;
  if (rule?.trusted)
    facts.push({
      label: "Rule",
      text: `Trusted at admission · source rule ${rule.ruleId} · trust revision ${rule.trustRevision}. This historical decision grants no current recipient permission.`,
    });

  const counted = [
    ...(review.length ? [`${review.length} to review`] : []),
    ...(arriving.length ? ["Arriving"] : []),
    ...(blocked.length ? [`${blocked.length} blocked`] : []),
  ];
  const status = busy
    ? `Accepting ${current!.ids.length}`
    : current?.stage === "unknown"
      ? `${current.ids.length} unknown`
      : counted.length
        ? counted.join(" · ")
        : "Cleared";
  const tone =
    busy || status === "Cleared" ? "teal" : review.length || arriving.length ? "amber" : "muted";
  const egressOnly = inputs.every(
    (i) => i.entry.occurrence.source === "egress_connection" && p.toolName(i.entry) === undefined,
  );
  return (
    <PolicyInnerView backLabel="Inputs" onBack={p.onBack} status={status} statusTone={tone}>
      {p.live}
      <div ref={detailNode} style={{ display: "contents" }} />
      <PolicyHostDetail
        source={
          group.host ? (egressOnly ? "Network" : sourceOf(first)) : perInput ? "Inputs" : "Input"
        }
        label={group.host ?? sourceOf(first)}
        summary={
          group.host
            ? egressOnly
              ? "The proxy saw these connections but couldn't tell which tool opened them."
              : "Inputs from this host in this chat."
            : inputSummary(group, p.toolName(first), p.turn)
        }
        facts={facts}
        seenCount={inputs.length > 1 ? inputs.length : undefined}
        occurrences={occurrences}
        reason={reason}
        primary={primary}
        secondary={secondary}
        highlightRef={p.highlightRef}
      />
    </PolicyInnerView>
  );
}
