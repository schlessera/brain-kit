import { GoogleAllowancesPanel } from "./google-allowances.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import {
  ChatPolicyPanel,
  ChatProfileGroup,
  PolicyFilters,
  PolicyHostDetail,
  PolicyHostList,
  PolicyHostRow,
  PolicyInnerView,
  PolicyPlaceholderRow,
  PolicySpend,
  TextButton,
  type ChatPolicyUnknown,
  type PolicyDetailAction,
  type PolicyDetailReason,
  type PolicyFilter,
  type PolicyLimitLine,
  type PolicyOccurrence,
  type PolicyOccurrenceState,
} from "@schlessera/brain-ui-kit";
import { useBrainUiRoot } from "../../root-context.js";
import { activeChat, useChatStore } from "../../stores/chat-store.js";
import type { SafetyEvidence } from "../../lib/safety-evidence.js";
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
  usePrunedRules,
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
import { ChatPolicyDisc, type ChatPolicySheetProps } from "./chat-policy-disc.js";
import {
  ChatPolicyProvider,
  ChatProfileSlotProvider,
  deriveChatPolicy,
  unresolvedInput,
  useActiveChatTainted,
  useChatPolicyController,
  useChatPolicyPanel,
  useChatProfileSlot,
  type ChatPolicyControlProps,
  type ChatProfileSlot,
} from "./chat-policy-state.js";

export {
  ChatPolicyProvider,
  ChatProfileSlotProvider,
  deriveChatPolicy,
  unresolvedInput,
  useActiveChatTainted,
  useChatPolicyController,
  useChatPolicyPanel,
  useChatProfileSlot,
  type ChatProfileSlot,
};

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

/** A review's result: who it named, so its inputs show it together. */
type ReviewOutcome = SafetyReviewProgress & {
  ids: readonly string[];
  /** The host of a per-host accept; null for one input's review. */
  host: string | null;
  /** A turn's inputs of one source accepted as one decision (#6023): the group in words. */
  group?: string;
  /** A rule save's host, independent of the current grouping of its inputs. */
  ruleHost?: string | null;
  ruleRequest?: string;
};
type Outcomes = ReadonlyMap<string, ReviewOutcome>;
type NamedOutcome = { key: string; outcome: ReviewOutcome };
const needsRecovery = (result?: ReviewOutcome) =>
  result?.stage === "pending" || result?.stage === "unknown" || result?.stage === "partial";
/** A decision made here, not a partial save that a status read discovered. */
const isLocal = (key: string) => !key.startsWith("partial:");
const outcomePriority = { pending: 4, unknown: 3, partial: 3, refused: 2, committed: 1, review: 0 };

type Report = (targetScope: string, key: string, value: ReviewOutcome | null) => void;

const EMPTY_OUTCOMES: Outcomes = new Map();
const PARTIAL_RULE =
  "The rule was saved. Acceptance is incomplete. Refresh to see the current result.";

/** An inner view: a row's detail, the long-form restriction rules, or the chat's limits. */
type PolicyView =
  | { kind: "detail"; key: string; fromMark?: boolean }
  /** A host's rule screen, with the inputs its detail drew that can be accepted. */
  | { kind: "rule"; key: string; ids: readonly string[]; host: string | null; outcome: string }
  | { kind: "exact" }
  /** `access`: opened to change what the chat may do to repositories, so focus starts there. */
  | { kind: "limits"; access?: boolean };

// Keep the review order, reserving places on this page for the requested
// inputs. "Show more" fills the gaps without repeating any row.
function policyPage<T>(
  items: readonly T[],
  size: number,
  pinned: readonly T[],
  marked: readonly T[],
  recovery: readonly T[],
  review?: readonly T[],
) {
  if (items.length <= size) return items;
  // A new mark needs its first destination. After navigation the pinned
  // row takes that role. Keep local warnings ahead of the other highlights.
  const destination = pinned.length ? pinned : marked.slice(0, 1);
  const priority = [...destination, ...recovery, ...marked, ...(review ?? [])];
  // A highlighted item may also be pinned or up for review. Only distinct
  // items consume a slot, so an earlier duplicate never drops a later one.
  const included = new Set<T>();
  for (const item of priority) {
    if (included.size >= size) break;
    included.add(item);
  }
  for (const item of items) {
    if (included.size >= size) break;
    included.add(item);
  }
  // A decision names the inputs it draws. Where all it needs fits in one page,
  // rows drawn only for navigation come on top of it, never in place of it.
  const decision = review && new Set([...recovery, ...review]);
  if (decision && decision.size <= size) for (const item of decision) included.add(item);
  return items.filter((item) => included.has(item));
}

/** The disc, its panel and the one live region that announces a state change. */
export function ChatPolicyControl(p: ChatPolicyControlProps) {
  return <ChatPolicyDisc {...p} Sheet={ChatPolicySheet} />;
}

/** The chat policy panel body, loaded lazily by `ChatPolicyDisc` on first open. */
export function ChatPolicySheet(p: ChatPolicySheetProps) {
  const root = useBrainUiRoot();
  const { facts, entries, projection, state, allowed, auth, scope, openEpochs, complete } =
    p.factsResult;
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
  const { announced, say, disc, profile } = p;
  const scopeNow = useRef(scope);
  scopeNow.current = scope;
  const reportForScope = useCallback<Report>(
    (targetScope, key, value) => {
      setOutcomes((current) => {
        const existing = current[targetScope];
        const nextScope = new Map(existing);
        if (value && value.stage !== "review") nextScope.set(key, value);
        else if (!nextScope.delete(key)) return current;
        if (!nextScope.size) {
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
        key.startsWith("rule:") &&
        targetScope === scopeNow.current
      )
        say("Rule saved");
    },
    [say],
  );
  const strict = profile?.chat.profile === "strict";
  const heading = useRef<HTMLHeadingElement>(null),
    initial = useRef<HTMLElement | null>(null);
  const showing = useRef(false);
  const { open } = p.controller;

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
    g.host || p.earlier ? undefined : turnNumbers.get(g.inputs[0]!.entry.occurrence.turnId);

  const groups = useMemo(() => policyGroups(entries, openEpochs), [entries, openEpochs]);
  const { total, counts } = policyCounts(groups);

  // Which view is open, the one filter, and how many rows are drawn. All
  // three start afresh each time the panel opens.
  const [view, setView] = useState<PolicyView | null>(null);
  const hostRules = useHostRules(open, scope, say);
  // Each rule screen owns one save. A later prepare at the same host
  // cannot replace an earlier result, even if its inputs have moved.
  const nextRule = useRef(0);
  const rule = view?.kind === "rule" ? view : null;
  const { saved } = hostRules;
  const reportRule = useCallback(
    (value: SafetyReviewProgress, requestId?: string) => {
      if (!rule) return;
      // Sent, and again once settled: a read in between can predate the save.
      if (rule.host && requestId) saved(rule.host, requestId);
      // Prepare and Save both report pending. Only a submitted save owns
      // these inputs when the owner leaves the screen before its reply.
      const ids =
        (value.stage === "pending" && requestId) ||
        value.stage === "partial" ||
        value.stage === "unknown"
          ? rule.ids
          : [];
      reportForScope(scope, rule.outcome, {
        ...value,
        ids,
        host: null,
        ruleHost: rule.host,
        ruleRequest: requestId,
        // A combined host save is partial only after proved publication.
        message: rule.host && value.stage === "partial" ? PARTIAL_RULE : value.message,
      });
    },
    [reportForScope, rule, saved, scope],
  );
  const [selection, setFilter] = useState<{
    value: PolicyFilter;
    hidden: ReadonlyMap<string, ReviewOutcome>;
  } | null>(null);
  const filter = selection?.value ?? null;
  const [shown, setShown] = useState(20);
  const [pinned, setPinned] = useState<string | null>(null);
  const [handled, setHandled] = useState<ChatPolicySheetProps["navigation"]>(null);
  const request = p.navigation?.request ?? "";
  const targetKey = p.navigation?.targetKey ?? "";
  const requestKey = `${scope}\0${request}`;
  if (!open && (view || filter || shown !== 20 || handled !== null)) {
    setView(null);
    setFilter(null);
    setShown(20);
    setHandled(null);
    setPinned(null);
  }
  const targets = useMemo(() => new Set(targetKey ? targetKey.split(" ") : []), [targetKey]);
  const targeted = groups.filter((g) => g.inputs.some((i) => targets.has(i.entry.occurrence.id)));
  const markedKey = targeted.length === 1 ? targeted[0]!.key : null;
  const markedDetail = markedKey
    ? { kind: "detail" as const, key: markedKey, fromMark: true }
    : null;
  // A step mark's inputs: one row opens straight into its detail, several
  // open the overview with those rows highlighted and drawn.
  if (open && handled !== p.navigation) {
    setHandled(p.navigation);
    setFilter(null);
    // Limits and the restriction explanation contain no input selection.
    // They stay open and read the active chat's own facts on a switch.
    if (handled?.request !== request || view?.kind === "detail" || view?.kind === "rule")
      setView(p.navigation?.limits ? { kind: "limits", access: true } : markedDetail);
    setShown(20);
    setPinned(null);
  } else if (open && view?.kind === "detail" && view.fromMark && view.key !== markedKey) {
    // A retained input can move while its former host survives. Only the
    // detail opened by this mark follows it, never one chosen afterwards.
    setView(markedDetail);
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
  if (((view?.kind === "detail" && !view.fromMark) || view?.kind === "rule") && !viewGroup)
    setView(null);

  // Publication can still be in flight when the inputs have moved, or
  // when a blocked host had no input to accept in the first place.
  const savingHosts = new Set<string>();
  for (const result of outcomeMap.values())
    if (result.stage === "pending" && result.ruleRequest && result.ruleHost)
      savingHosts.add(result.ruleHost);
  const ruleOf = (g: PolicyGroup) =>
    g.host && Object.hasOwn(hostRules.rules, g.host) ? hostRules.rules[g.host] : undefined;
  const hasRule = (g: PolicyGroup) => {
    const rule = ruleOf(g);
    return rule?.state === "saved" || rule?.state === "removing" || rule?.state === "unconfirmed";
  };
  const ruleCount = groups.filter(hasRule).length;

  const rows = useRef(new Map<string, HTMLElement>());
  // The kit replaces a row's main button with Check or Undo as a rule
  // arrives. Only transfer focus lost in this commit, never a later press.
  const replaced = useRef<{ key: string; requestKey: string } | null>(null);
  useLayoutEffect(() => {
    const lost = replaced.current;
    replaced.current = null;
    if (
      !lost ||
      lost.requestKey !== requestKey ||
      !open ||
      view ||
      document.activeElement !== document.body
    )
      return;
    const row = rows.current.get(lost.key) ?? (filter === "rules" ? heading.current : null);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  });
  const matches = (group: PolicyGroup, value: PolicyFilter | null) =>
    value === "rules" ? hasRule(group) : inFilter(group, value);
  const visibleGroups = groups.filter((g) => matches(g, filter));
  // Follow each local decision by input, including after Back or regrouping.
  // Never let a background status read repage itself. When space runs out,
  // reserve the newest decisions first and leave the rest on Show more.
  const recovery = useMemo(() => {
    const local = [...outcomeMap].filter(([key, result]) => isLocal(key) && needsRecovery(result));
    if (!local.length) return [];
    const byId = new Map<string, PolicyGroup>();
    for (const group of groups)
      for (const { entry } of group.inputs) byId.set(entry.occurrence.id, group);
    return local.reverse().flatMap(([, result]) =>
      result.ids.flatMap((id) => {
        const group = byId.get(id);
        return group ? [{ id, group, result }] : [];
      }),
    );
  }, [groups, outcomeMap]);
  // Reveal a newly hidden warning, but respect a filter deliberately chosen
  // after that warning appeared. Keep a completed save's receipt behind its
  // rule screen too, even when the live verdict precedes the reply.
  if (
    (rule && viewGroup && filter === "review" && !visibleGroups.includes(viewGroup)) ||
    (selection &&
      recovery.some(
        ({ id, group, result }) =>
          result.stage !== "pending" &&
          selection.hidden.get(id) !== result &&
          !matches(group, filter),
      ))
  )
    setFilter(null);
  const page = policyPage(
    visibleGroups,
    shown,
    visibleGroups.filter((g) => g.key === pinned || g === viewGroup),
    filter ? [] : targeted,
    recovery.filter(({ group }) => matches(group, filter)).map(({ group }) => group),
  );
  // A status response can change any page by resolving a retained warning.
  // Refresh for navigation and new evidence, never for a change in the rows
  // selected by that very response. Focus always snapshots the current page.
  const drawnHosts = useRef<string[]>([]);
  const hosts = page.flatMap((g) => (g.host ? [g.host] : []));
  useLayoutEffect(() => {
    drawnHosts.current = hosts;
  });
  const [pageRequest, setPageRequest] = useState(0);
  const hostOrder = useMemo(() => groups.map((g) => g.host).join("\0"), [groups]);
  const { enabled, check } = hostRules;
  // Counts retain earlier results. Which hosts have been checked this pass
  // is separate, so even a previously empty status can be checked again.
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  // Opening, focus and new evidence start a pass. A filter, "Show more" or a
  // mark reads the rows it draws, but keeps what this pass already checked.
  const pass = useRef<string | null>(null);
  useEffect(() => {
    const evidence = enabled ? `${scope}\0${hostOrder}` : null;
    const readPage = (fresh: boolean) => {
      const batch = drawnHosts.current;
      setChecked((previous) => new Set([...(fresh ? [] : previous), ...batch]));
      batch.forEach(check);
    };
    const fresh = pass.current !== evidence;
    pass.current = evidence;
    if (evidence === null) return;
    readPage(fresh);
    const focused = () => readPage(true);
    window.addEventListener("focus", focused);
    return () => window.removeEventListener("focus", focused);
  }, [enabled, scope, requestKey, pageRequest, shown, hostOrder, check]);
  const unchecked = enabled
    ? groups.flatMap((g) => (g.host && !checked.has(g.host) ? [g.host] : []))
    : [];
  const checking =
    enabled && groups.some((g) => g.host && checked.has(g.host) && hostRules.reading.has(g.host));
  const incomplete = unchecked.length > 0 || checking;
  const checkMore = () => {
    const batch = unchecked.slice(0, 20);
    setChecked((previous) => new Set([...previous, ...batch]));
    batch.forEach(check);
  };
  const dimmed = facts.state === "unknown";
  const firstTargeted =
    !view && targeted.length ? page.find((g) => targeted.includes(g)) : undefined;
  const highlightNode = useRef<HTMLElement | null>(null);
  const lostMark = useRef<string | null>(null);
  // A new callback for each target, so the kit attaches it afresh: the first
  // occurrence it gives it to, in drawn order, is the one focused.
  const highlightRef = useMemo(() => {
    let assigned = false;
    return (node: HTMLLIElement | null) => {
      if (!node && document.activeElement === highlightNode.current) lostMark.current = requestKey;
      if (!node || assigned) return;
      assigned = true;
      highlightNode.current = node;
      // Set while the panel commits: the phone sheet reads it in its own layout effect.
      initial.current = node;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- a new callback for each request is the point: the kit attaches it afresh.
  }, [requestKey, markedKey]);
  // Opened from a mark, focus starts on its input: the occurrence in a
  // detail, or the first highlighted row. Read by the panel once it is placed.
  const focusDetail = view?.kind === "detail" && view.key === markedKey;
  const accessChoice = useRef<HTMLElement | null>(null);
  const focusAccess = view?.kind === "limits" && !!view.access && !!profile;
  const accessRef = useCallback((node: HTMLElement | null) => {
    accessChoice.current =
      node?.querySelector<HTMLElement>("input[data-code-mode]:checked:not(:disabled)") ?? null;
    // Set while the panel commits, as for a highlighted input.
    if (accessChoice.current) initial.current = accessChoice.current;
  }, []);
  const wantsFocus = focusDetail || !!firstTargeted || focusAccess;
  useLayoutEffect(() => {
    if (focusAccess) {
      initial.current = accessChoice.current;
      return;
    }
    initial.current = focusDetail
      ? highlightNode.current?.isConnected
        ? highlightNode.current
        : null
      : firstTargeted
        ? (rows.current.get(firstTargeted.key) ?? null)
        : null;
  });

  // A retained overview has no row buttons during a refresh. Start at the
  // heading and reveal the mark once its button mounts, unless the owner
  // has moved focus, left the overview or changed history in the meantime.
  const openedWith = useRef<{ request: string; waiting: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!open) {
      openedWith.current = null;
      return;
    }
    const last = openedWith.current;
    if (last?.request !== requestKey) {
      const waiting = !!firstTargeted && dimmed;
      openedWith.current = { request: requestKey, waiting };
      // The panel places focus on first open. Repeat presses are ours.
      if (!last) return;
      if (waiting) {
        heading.current?.focus();
        return;
      }
    } else {
      if (!last.waiting || dimmed) return;
      last.waiting = false;
      if (view || document.activeElement !== heading.current) return;
    }
    const node = focusAccess
      ? accessChoice.current
      : focusDetail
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
  const detailOf = useRef<{ key: string; requestKey: string } | null>(null);
  useLayoutEffect(() => {
    const was = detailOf.current;
    const restoreMark = lostMark.current === requestKey;
    lostMark.current = null;
    detailOf.current =
      view?.kind === "detail" || view?.kind === "rule" ? { key: view.key, requestKey } : null;
    if (was?.requestKey !== requestKey) return;
    if (restoreMark && was.key !== markedKey && initial.current?.isConnected) {
      initial.current.focus({ preventScroll: true });
      initial.current.scrollIntoView({ block: "nearest" });
    } else if (!view) rows.current.get(was.key)?.focus();
  });

  // A save settles on the rule screen: a saved rule returns to its row, now a
  // receipt; a rule not confirmed says so on its row until Check reads it.
  const seenRules = useRef(new WeakSet<ReviewOutcome>());
  const seenPartial = useRef(new Set<string>());
  useEffect(() => {
    for (const [key, outcome] of outcomeMap) {
      if (!key.startsWith("rule:") || seenRules.current.has(outcome)) continue;
      seenRules.current.add(outcome);
      const { stage, ruleHost, ruleRequest } = outcome;
      if (stage === "committed")
        setView((v) => (v?.kind === "rule" && v.outcome === key ? null : v));
      // A repository rule never reads a host's status. Partial means
      // publication was proved, but the input decision did not complete.
      if (!ruleHost) continue;
      if (stage === "partial" && ruleRequest) {
        const token = `${scope}\0${ruleHost}\0${ruleRequest}`;
        // A partial discovered by Check is already the current read.
        if (seenPartial.current.has(token)) continue;
        seenPartial.current.add(token);
      }
      if (stage === "committed" || stage === "partial") hostRules.check(ruleHost);
      else if (stage === "unknown") hostRules.unconfirmed(ruleHost, ruleRequest, outcome.ids);
    }
  }, [outcomeMap, hostRules, scope]);

  const reviewIds = useMemo(
    () =>
      new Set(
        groups.flatMap((g) =>
          g.inputs.filter((i) => i.state === "review").map((i) => i.entry.occurrence.id),
        ),
      ),
    [groups],
  );
  const decisions = useMemo(
    () =>
      new Map(
        entries.flatMap(({ occurrence, decision }) =>
          decision ? [[occurrence.id, BigInt(decision.sequence)] as const] : [],
        ),
      ),
    [entries],
  );
  const confirmed = useRef(new Set<string>());
  const { refresh: refreshEvidence } = state;
  // Check or a fresh panel can be the first to learn that publication
  // succeeded. Retain the named decision just once per receipt, so another
  // status read cannot replay it after the owner has used Refresh.
  useEffect(() => {
    const byRequest = new Map<string, NamedOutcome>();
    for (const [key, outcome] of outcomeMap) {
      if (outcome.ruleRequest && outcome.ruleHost)
        byRequest.set(`${outcome.ruleHost}\0${outcome.ruleRequest}`, { key, outcome });
    }
    for (const [host, receipt] of Object.entries(hostRules.rules)) {
      if (!receipt?.decision) continue;
      const { requestId, stage, ids, revision } = receipt.decision;
      const request = `${host}\0${requestId}`;
      const prior = byRequest.get(request);
      if (
        prior &&
        (prior.outcome.stage === "pending" ||
          (isLocal(prior.key) && prior.outcome.ids.join(" ") !== ids.join(" ")))
      )
        continue;
      // A verdict for the same input under another request does not
      // settle this operation. Only its own completed receipt does.
      if (stage === "verdict_committed" || stage === "rule_saved") {
        if (prior) {
          // The host recorded the decision before this evidence did. Keep the
          // warning, which holds every Accept, and read the evidence once.
          // That read would cancel a review in flight: wait for it to settle.
          if (ids.some((id) => reviewIds.has(id))) {
            const token = `${scope}\0${request}`;
            const busy = [...outcomeMap.values()].some((o) => o.stage === "pending");
            if (!busy && !confirmed.current.has(token)) {
              confirmed.current.add(token);
              refreshEvidence();
            }
            continue;
          }
          // A recovered save returns to the same receipt as a direct reply.
          // Leave a newer rule screen or another detail alone.
          setView((v) => (v?.kind === "rule" && v.outcome === prior.key ? null : v));
          reportForScope(scope, prior.key, null);
        }
        continue;
      }
      // The host keeps "partial" for good: no later request completes this one.
      // A verdict it had already recorded when it said so came from another
      // request, so that input is accepted and nothing about it is open. A
      // verdict newer than this status proves nothing: it can be this save's
      // own. A save made here keeps its result until the owner refreshes.
      const local = !!prior && isLocal(prior.key);
      const open = local
        ? ids
        : ids.filter((id) => {
            const decided = decisions.get(id);
            return decided === undefined || decided > BigInt(revision);
          });
      const key = prior?.key ?? `partial:${request}`;
      if (!open.length) {
        if (prior) reportForScope(scope, key, null);
        continue;
      }
      const token = `${scope}\0${request}`;
      const narrowed = prior && !local && prior.outcome.ids.join(" ") !== open.join(" ");
      if (seenPartial.current.has(token) && !narrowed) continue;
      seenPartial.current.add(token);
      reportForScope(scope, key, {
        stage: "partial",
        message: PARTIAL_RULE,
        host: null,
        ruleHost: host,
        ruleRequest: requestId,
        ids: open,
      });
    }
  }, [scope, hostRules.rules, outcomeMap, reportForScope, reviewIds, decisions, refreshEvidence]);

  // Focus after a committed accept: the detail closes, and focus moves to the
  // next row with inputs to review, or to the heading when none is left. A
  // live verdict can settle the inputs before the commit's own refresh, which
  // then redraws the rows: the target is kept, and focus restored if that read
  // dropped it, until the refresh after the commit has settled.
  const after = useRef<{
    key: string;
    requestKey: string;
    /** The outcome this accept reports under. */
    outcome: string;
    ids: readonly string[];
    closed: boolean;
    order: string[];
    tick: number;
    focused: boolean;
    reading: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const pending = after.current;
    if (!pending) return;
    if (pending.requestKey !== requestKey) {
      after.current = null;
      return;
    }
    if (state.refreshTick > pending.tick && state.status !== "ready") pending.reading = true;
    if (state.status !== "ready" || pending.ids.some((id) => reviewIds.has(id))) return;
    // A detail opened by this request follows a marked input as provenance
    // expires. Keep the original key only for finding the next row in order.
    if (!pending.closed && view?.kind === "detail" && (view.key === pending.key || view.fromMark)) {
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
      // Keep this destination even if a late result also needs a place
      // on the page or takes the owner out of the review-only filter.
      if (next) setPinned(next);
      if (next && !row) {
        setFilter(null);
        return;
      }
      (row ?? heading.current)?.focus({ preventScroll: false });
      pending.focused = true;
    }
    // No read follows an accept whose result is unknown or refused.
    const settled = outcomeMap.get(pending.outcome);
    if (
      pending.reading ||
      (settled && settled.stage !== "pending" && settled.stage !== "committed")
    )
      after.current = null;
  }, [
    groups,
    reviewIds,
    state.status,
    state.refreshTick,
    view,
    outcomeMap,
    pinned,
    filter,
    requestKey,
  ]);
  useEffect(() => {
    if (!open) after.current = null;
  }, [open]);

  const show = (entry: SafetyEvidence) => {
    showing.current = true;
    p.controller.close();
    // Placement follows the first drawn step even if the host withheld
    // attribution because another step used the same ID.
    const { turnId, id, entry: tool } = entry.occurrence;
    p.onShow(turnId, id, tool && index.get(turnId)?.firstStep.get(tool.toolUseId));
    setTimeout(() => {
      showing.current = false;
    }, 0);
  };
  const trustedSources = () => {
    p.controller.close();
    root.stores.ui.getState().openSettings("security", "trust");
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
      ? () => {
          after.current = null;
          setPageRequest((n) => n + 1);
          setFilter(null);
          setPinned(firstToReview.key);
          setView({ kind: "detail", key: firstToReview.key });
        }
      : facts.state === "restricted" && facts.newChatGuidance
        ? newChat
        : unknown === "unavailable" && facts.canRefresh
          ? state.refresh
          : undefined;

  // An occurrence can move from a host to a source row as provenance
  // expires. Both views resolve the same named inputs within this history,
  // keeping the original review key so Refresh clears exactly that result.
  const byInput = useMemo(() => {
    const index = new Map<string, NamedOutcome>();
    for (const [key, outcome] of outcomeMap) {
      if (!outcome.ids.length) continue;
      for (const id of outcome.ids) {
        const prior = index.get(id);
        if (!prior || outcomePriority[outcome.stage] > outcomePriority[prior.outcome.stage])
          index.set(id, { key, outcome });
      }
    }
    return index;
  }, [outcomeMap]);
  const unsettled = (g: PolicyGroup) => {
    for (const input of g.inputs) {
      const result = byInput.get(input.entry.occurrence.id)?.outcome;
      // On the row, Check is the recovery for an unknown publication while
      // the inputs still wait at that host. A live verdict or a partial save
      // needs the input's own Refresh, even if the host is unchanged.
      if (
        result?.stage === "unknown" &&
        result.ruleHost &&
        result.ruleHost === g.host &&
        input.state === "review" &&
        ruleOf(g)?.state === "unconfirmed"
      )
        continue;
      if (result?.stage === "unknown" || result?.stage === "partial") return result;
    }
  };
  // The detail and its rule screen can be reached without the row's Check,
  // from the band, a mark or Back. A save that names no input, or an input
  // recorded after it, still belongs to that host's unknown publication.
  const unknownRule = (g: PolicyGroup): NamedOutcome | undefined => {
    if (!g.host || (ruleOf(g)?.state !== "unconfirmed" && !hostRules.superseded.has(g.host)))
      return undefined;
    for (const [key, outcome] of outcomeMap)
      if (outcome.stage === "unknown" && outcome.ruleHost === g.host) return { key, outcome };
  };
  const unconfirmedRow = (host: string) => ({
    state: "unconfirmed" as const,
    meta: "Rule not confirmed",
    action: {
      label: "Check",
      ariaLabel: `Check the rule for ${host}`,
      onPress: () => hostRules.check(host),
    },
  });
  // A settled host with a rule saved from the panel is a receipt: Undo, or
  // Check while the rule is not confirmed (#5987).
  const rowOf = (
    g: PolicyGroup,
  ): Pick<Parameters<typeof PolicyHostRow>[0], "state" | "meta" | "action"> => {
    const result = unsettled(g);
    const meta =
      groupMeta(g, turnOf(g)) +
      (result ? (result.stage === "partial" ? " · result incomplete" : " · result unknown") : "");
    // A receipt action replaces the detail opener. Keep Refresh reachable
    // until the review settles, then show the rule's receipt again.
    if (result) return { state: g.state, meta };
    if (g.host && savingHosts.has(g.host))
      return { state: g.state, meta: `${meta} · saving the rule…` };
    const rule = ruleOf(g);
    const settledRow = g.counts.review === 0 && g.counts.arriving === 0;
    if (rule?.state === "unconfirmed") return unconfirmedRow(g.host!);
    if (rule && hostRules.superseded.has(g.host!))
      return hostRules.reading.has(g.host!) || checked.has(g.host!)
        ? { state: g.state, meta: `${meta} · checking the rule…` }
        : unconfirmedRow(g.host!);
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
  const filteredNote = (active: PolicyFilter) => {
    if (active === "rules") {
      if (!enabled) return "Rule status unavailable.";
      if (!visibleGroups.length)
        return incomplete ? "No rules found yet." : "No rules in this chat.";
    }
    const word =
      active === "review" ? "to review" : active === "rules" && incomplete ? "known rules" : active;
    return visibleGroups.length
      ? `Showing ${word} only · ${plural(visibleGroups.length, allHosts ? "host" : "row")}`
      : `Nothing ${word} in this chat.`;
  };
  const note = filter
    ? filteredNote(filter)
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
          onShowAll={
            filter
              ? () => {
                  after.current = null;
                  setPageRequest((n) => n + 1);
                  setFilter(null);
                }
              : undefined
          }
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
                    else {
                      if (rows.current.get(g.key) === document.activeElement)
                        replaced.current = { key: g.key, requestKey };
                      rows.current.delete(g.key);
                    }
                    // Set while the panel commits: the phone sheet reads it in its own layout effect.
                    if (node && g === firstTargeted) initial.current = node;
                  }}
                  {...rowOf(g)}
                  label={g.host ?? sourceOf(g.inputs[0]!.entry)}
                  highlighted={targets.size > 0 && targeted.includes(g)}
                  dimmed={dimmed}
                  onOpen={() => {
                    after.current = null;
                    setPinned(g.key);
                    setView({ kind: "detail", key: g.key });
                  }}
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
        requestKey={requestKey}
        highlightRef={highlightRef}
        toolName={toolName}
        stepOf={stepOf}
        turn={turnOf(viewGroup)}
        attribution={(entry) => unknownAttribution(attribution, entry)}
        earlier={open ? p.earlier : undefined}
        canShow={p.canShow}
        onShow={show}
        byInput={byInput}
        savingRule={!!viewGroup.host && savingHosts.has(viewGroup.host)}
        unknownRule={unknownRule(viewGroup)}
        checkingRule={
          ruleOf(viewGroup)?.state === "unconfirmed" && hostRules.reading.has(viewGroup.host!)
        }
        reportForScope={reportForScope}
        onBack={() => {
          after.current = null;
          setView(null);
        }}
        onNewChat={newChat}
        onTrustedSources={trustedSources}
        onRule={(ids) =>
          setView({
            kind: "rule",
            key: viewGroup.key,
            ids,
            host: viewGroup.host,
            outcome: `rule:${++nextRule.current}`,
          })
        }
        onCommit={(key, outcome, ids) => {
          after.current = {
            requestKey,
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
        key={`${scope}:${view.outcome}`}
        host={viewGroup.host}
        ruleOccurrenceId={viewGroup.inputs[0]!.entry.occurrence.id}
        exact={describe(viewGroup.inputs[0]!.entry, null).destination ?? viewGroup.host}
        accept={view.ids}
        blocked={viewGroup.counts.blocked}
        others={Math.max(
          0,
          counts.review + counts.blocked - view.ids.length - viewGroup.counts.blocked,
        )}
        outcome={outcomeMap.get(view.outcome) ?? null}
        stays={!!facts.structural || facts.state === "unknown"}
        report={reportRule}
        onBack={() => setView({ kind: "detail", key: viewGroup.key })}
        live={liveIn === "view" ? live : null}
      />
    ) : view?.kind === "rule" && viewGroup && viewRead ? (
      <RepositoryRuleScreen
        key={`${scope}:${view.outcome}`}
        occurrenceId={view.ids[0]}
        repository={repositoryName(viewRead)}
        others={Math.max(0, counts.review + counts.blocked - 1)}
        outcome={outcomeMap.get(view.outcome) ?? null}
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
        <div data-policy-limits-view="" ref={view.access ? accessRef : undefined}>
          <ChatProfileGroup chat={profile.chat} />
        </div>
      </PolicyInnerView>
    ) : null;

  return (
    <>
      {liveIn === "page" && live}
      <ChatPolicyPanel
        id={p.panelId}
        open={open}
        phone={p.phone}
        anchor={disc}
        state={facts.state}
        count={facts.count}
        strict={strict}
        title={facts.starting ? "Starting recording" : undefined}
        headingRef={heading}
        initialFocus={firstTargeted && dimmed ? heading : wantsFocus ? initial : undefined}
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
            <div
              role="group"
              aria-labelledby={incomplete ? `${p.panelId}-rule-progress` : undefined}
            >
              <PolicyFilters
                total={total}
                counts={{ ...counts, rules: ruleCount }}
                active={filter}
                dimmed={dimmed}
                onFilter={(next) => {
                  after.current = null;
                  setPageRequest((n) => n + 1);
                  const hidden = new Map<string, ReviewOutcome>();
                  for (const { id, group, result } of recovery)
                    if (!matches(group, next)) hidden.set(id, result);
                  setFilter(next ? { value: next, hidden } : null);
                  setPinned(null);
                  setShown(20);
                }}
              />
              {incomplete && (
                <p
                  data-rule-progress=""
                  id={`${p.panelId}-rule-progress`}
                  className="m-0 px-3 text-xs text-muted-foreground"
                >
                  Rule count incomplete ·{" "}
                  {checking
                    ? "Checking hosts…"
                    : plural(unchecked.length, "host") + " left to check"}
                </p>
              )}
              {unchecked.length > 0 && (
                <TextButton
                  data-check-rules=""
                  label={`Check rules for ${plural(Math.min(20, unchecked.length), "more host")} (${unchecked.length} left)`}
                  onClick={checkMore}
                />
              )}
            </div>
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
  requestKey: string;
  highlightRef: (node: HTMLLIElement | null) => void;
  toolName(entry: SafetyEvidence): string | null | undefined;
  /** The input's step, as the transcript labels it. */
  stepOf(entry: SafetyEvidence): PolicyOccurrence["step"];
  /** The group's turn number in the transcript, for a row of inputs that is not a host's. */
  turn?: number;
  attribution(entry: SafetyEvidence): "id" | "turn" | undefined;
  earlier?: ChatPolicyControlProps["earlier"];
  canShow(turnId: string): boolean;
  onShow(entry: SafetyEvidence): void;
  byInput: ReadonlyMap<string, NamedOutcome>;
  savingRule: boolean;
  /** The host's rule save whose publication is unknown. */
  unknownRule?: NamedOutcome;
  /** That publication is being read again. */
  checkingRule: boolean;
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
  // Look only while this detail is open. An earlier page may contain
  // the input's turn and its actual tool step. A fully loaded transcript
  // remains the authority for whether Show in chat is possible.
  const earlier =
    p.earlier && inputs.some((i) => !p.canShow(i.entry.occurrence.turnId)) ? p.earlier : undefined;
  const load = earlier?.load;
  const statusEarlier = earlier?.status;
  useEffect(() => {
    if (statusEarlier === "ready") load?.();
  }, [statusEarlier, load]);
  // Bound even a single very large group. Keep the whole named decision
  // visible up to the host ceiling, whichever rows a mark or a pin adds, and
  // never commit an input off the page.
  const [limit, setLimit] = useState(100);
  const [pin, setPin] = useState<{ id: string; requestKey: string } | null>(null);
  const visible = policyPage(
    inputs,
    limit,
    inputs.filter((i) => pin?.requestKey === p.requestKey && i.entry.occurrence.id === pin.id),
    inputs.filter((i) => p.targets.has(i.entry.occurrence.id)),
    // As on the overview, a result that only a status read discovered never
    // moves the rows. The detail says it, and "Show more" reaches its input.
    inputs.filter((i) => {
      const result = p.byInput.get(i.entry.occurrence.id);
      return !!result && isLocal(result.key) && needsRecovery(result.outcome);
    }),
    inputs.filter((i) => i.state === "review"),
  );
  const session = state.identity && "sessionId" in state.identity ? state.identity : null;
  const readable = state.status === "ready" && !!session,
    owner = state.capabilities?.review === true && auth === "active";
  const prunedRules = usePrunedRules(
    owner &&
      readable &&
      (state.capabilities?.originRules || state.capabilities?.repositoryFutureRules)
      ? session
      : null,
    state.revision,
    visible.flatMap(({ entry: { occurrence } }) =>
      occurrence.detailPruned ? [occurrence.id] : [],
    ),
  );
  const recordingFailed = state.projection?.reasons.includes("recording_failed");
  const recording = Boolean(state.projection?.pendingCount);
  const offer = state.capabilities?.hostReview;

  const named = useCallback((id: string) => p.byInput.get(id)?.outcome, [p.byInput]);
  // Several formerly separate decisions may now share a detail. Show
  // pending work first and leave each unsettled result recoverable in turn.
  let active: NamedOutcome | undefined;
  for (const i of inputs) {
    const item = p.byInput.get(i.entry.occurrence.id);
    if (
      item &&
      (!active || outcomePriority[item.outcome.stage] > outcomePriority[active.outcome.stage])
    )
      active = item;
  }
  // A pending decision keeps its own state. Otherwise the host's unknown
  // save holds the whole detail, as Check does on its row.
  if (p.unknownRule && active?.outcome.stage !== "pending" && !needsRecovery(active?.outcome))
    active = p.unknownRule;
  const current = active?.outcome;
  const busy = current?.stage === "pending";
  const unsettled =
    current &&
    (current.stage === "unknown" || current.stage === "refused" || current.stage === "partial");

  const review = visible.filter((i) => i.state === "review");
  const reviewCount = inputs.filter((i) => i.state === "review").length;
  const wholeReview = review.length === reviewCount;
  const arriving = inputs.filter((i) => i.state === "arriving");
  const blocked = inputs.filter((i) => i.state === "blocked");
  const reviewIds = review.map((i) => i.entry.occurrence.id);
  const perHost =
    wholeReview && !!group.host && !!offer && review.length > 0 && review.length <= offer.maxInputs;
  // A turn's inputs of one source: each is accepted on its own, from its own row,
  // and, where the host takes them as one decision, together (#6023).
  const perInput = !group.host && inputs.length > 1;
  const perGroup =
    perInput &&
    wholeReview &&
    !!offer?.groupKinds?.includes("source_turn") &&
    review.length > 1 &&
    review.length <= offer.maxInputs;
  const groupWords = `${sourceOf(inputs[0]!.entry)} inputs${p.turn ? ` from turn ${p.turn}` : ""}`;
  // One input at a time: the highlighted one when it can be accepted, else the most recent.
  const single = review.find((i) => p.targets.has(i.entry.occurrence.id)) ?? review[0];
  const first = inputs[0]!.entry;
  const accept = () => {
    if (perHost || perGroup) {
      // A later review at the same host may name entirely new inputs.
      const key = `${group.key}\0${reviewIds.join(" ")}`;
      p.onCommit(group.key, key, reviewIds);
      reviewer.current?.accept(key, reviewIds, group.host, perGroup ? groupWords : undefined);
    } else if (single) {
      const id = single.entry.occurrence.id;
      p.onCommit(group.key, id, [id]);
      reviewer.current?.accept(id, [id], null);
    }
  };
  // One input of a group, from its row. The detail stays open while others
  // are left to review; the last one closes it, as an accept of the row does.
  const refocus = useRef<{ id: string; requestKey: string } | null>(null);
  const acceptOne = (id: string) => {
    if (wholeReview && review.every((i) => i.entry.occurrence.id === id))
      p.onCommit(group.key, id, [id]);
    else refocus.current = { id, requestKey: p.requestKey };
    reviewer.current?.accept(id, [id], null);
  };
  // An input of a group can be accepted from its row exactly when the
  // detail would offer an Accept that is not disabled.
  const acceptsOne =
    perInput && !busy && !unsettled && readable && owner && !recordingFailed && !recording;
  const detailNode = useRef<HTMLDivElement>(null);
  // Continue from the accepted input after the read. At the end of the list,
  // prefer the nearest earlier Accept. A pointer press must never scroll the panel.
  useLayoutEffect(() => {
    const pending = refocus.current;
    if (!pending || pending.requestKey !== p.requestKey || busy || !readable) return;
    const view = detailNode.current?.closest("[data-policy-view]");
    if (!view) return;
    // Search the decision's full order. The next Accept may not be mounted.
    const index = inputs.findIndex((i) => i.entry.occurrence.id === pending.id);
    const available = (i: PolicyInput) =>
      i.state === "review" && named(i.entry.occurrence.id)?.stage !== "committed";
    const next =
      acceptsOne &&
      (inputs.slice(index + 1).find(available) ?? inputs.slice(0, index).findLast(available));
    if (next && !visible.includes(next)) {
      setPin({ id: next.entry.occurrence.id, requestKey: p.requestKey });
      return;
    }
    refocus.current = null;
    const target =
      (next
        ? view
            .querySelectorAll("[data-occurrence]")
            [visible.indexOf(next)]?.querySelector<HTMLButtonElement>(
              "[data-occurrence-accept]:not([disabled])",
            )
        : null) ?? view.querySelector<HTMLElement>("[data-policy-back]");
    target?.focus({ preventScroll: true });
    if (target?.matches(":focus-visible")) target.scrollIntoView({ block: "nearest" });
  }, [acceptsOne, busy, inputs, named, p.requestKey, readable, visible]);
  const refresh = () => {
    if (active) p.reportForScope(p.scope, active.key, null);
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
    wholeReview &&
    review.length &&
    !recording &&
    !recordingFailed &&
    review.length <= (offer?.maxInputs ?? 0)
      ? reviewIds
      : [];
  const saving: PolicyDetailAction = { label: "Saving rule…", disabled: true, onPress: () => {} };
  const always: PolicyDetailAction = p.savingRule
    ? saving
    : {
        label: "Always allow…",
        look: "rule",
        ariaLabel: `Always allow ${repository ? repositoryName(repository) : group.host}…`,
        onPress: () => p.onRule(repositoryRule ? [single!.entry.occurrence.id] : acceptable),
      };
  const link = rules || repositoryRule ? always : trusted;

  let reason: PolicyDetailReason | undefined,
    primary: PolicyDetailAction | undefined,
    secondary: PolicyDetailAction | undefined;
  // Keep the action column through the decision and its follow-up read.
  // The read clears the session temporarily, so only acceptsOne can enable it.
  const refreshing = fixed && owner && (state.status === "loading" || state.status === "partial");
  const showAccept = perInput && (acceptsOne || busy || unsettled || refreshing);
  if (busy)
    primary = current.ruleRequest
      ? saving
      : { label: "Accepting…", disabled: true, onPress: () => {} };
  else if (unsettled) {
    reason = {
      kind: current!.stage === "refused" ? "unavailable" : "unknown",
      text:
        current!.stage === "unknown" && current!.ruleHost
          ? "Couldn't confirm the rule was saved. Refresh to see where it stands; it will not be sent again."
          : current!.message,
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
  else if (p.checkingRule) {
    reason = { kind: "unknown", text: "Checking whether the earlier rule was saved…" };
    primary = { label: "Checking…", disabled: true, onPress: () => {} };
  } else if (recordingFailed) {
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

  const occurrences: PolicyOccurrence[] = visible.map(({ entry, state: s }) => {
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
          ? o?.stage === "partial"
            ? "result incomplete"
            : "result unknown"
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
      meta: [where, tool, words, prunedRules.get(r.id)].filter(Boolean).join(" · ") || undefined,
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
    ...(reviewCount ? [`${reviewCount} to review`] : []),
    ...(arriving.length ? ["Arriving"] : []),
    ...(blocked.length ? [`${blocked.length} blocked`] : []),
  ];
  const status = busy
    ? `Accepting ${current!.ids.length}`
    : (current?.stage === "unknown" || current?.stage === "partial") && current.ids.length
      ? `${current.ids.length} ${current.stage === "partial" ? "incomplete" : "unknown"}`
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
      {earlier &&
        (earlier.status === "failed" ? (
          <TextButton label="Retry earlier messages" onClick={earlier.load} />
        ) : (
          <p role="status" className="text-sm">
            {earlier.status === "offline"
              ? "Reconnect to find these inputs in earlier messages."
              : "Looking for these inputs in earlier messages…"}
          </p>
        ))}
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
      {visible.length < inputs.length && (
        <TextButton
          data-more-inputs=""
          label={`Show ${plural(Math.min(100, inputs.length - visible.length), "more input")} (${inputs.length - visible.length} left)`}
          onClick={() => setLimit(limit + 100)}
        />
      )}
    </PolicyInnerView>
  );
}
