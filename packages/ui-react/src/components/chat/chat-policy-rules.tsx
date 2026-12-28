import type {
  SafetyFuturePrepared,
  SafetySessionKey,
  SafetyHostFuturePrepared,
  SafetyHostFutureResult,
  SafetyHostFutureScopeResult,
} from "@schlessera/brain-ui-sdk/protocol";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  PolicyInnerView,
  PolicyRuleScreen,
  type PolicyRuleEffect,
  type PolicyRuleSwitch,
  type PolicyScopeOption,
} from "@schlessera/brain-ui-kit";
import type { BrainApi } from "../../lib/api-client.js";
import { useBrainUiRoot } from "../../root-context.js";
import { createSafetyReviewer, type SafetyReviewProgress } from "../../lib/safety-reviewer.js";

/**
 * Rules from the chat policy panel (#5987): one host's "Save rule" through the
 * combined host operation (#5985), the rule's receipt on its row, and Undo
 * through the reviewed trust-settings removal (Q3 on #5914). Undo removes the
 * rule only; the inputs it accepted stay accepted.
 */

const NO_RULES: Readonly<Record<string, HostRule | null>> = {};

/** Only the save's own completed decision contributes to `accepted`. */
type HostRule = (
  | { state: "saved" | "removed" | "removing"; ruleId: string; accepted: readonly string[] }
  | { state: "unconfirmed" }
) & {
  decision?: {
    requestId: string;
    stage: "partial" | "rule_saved" | "verdict_committed";
    ids: readonly string[];
    /** The evidence the host had recorded when it reported this stage. */
    revision: string;
  };
};

/**
 * A host's retained "Save rule", as the host reads it now. A review that was
 * prepared and never published saved nothing; a refused one neither. The
 * partial stage proves publication, not acceptance. Unproved publication
 * or an unknown current rule still needs Check.
 */
function hostRuleOf(result: SafetyHostFutureResult | null): HostRule | null {
  if (!result || result.stage === "refused") return null;
  const rule = result.rule;
  if (result.stage === "prepared" && rule.publication === "not_published") return null;
  const accepted = result.stage === "verdict_committed" ? result.occurrenceIds : [];
  if (
    rule.publication === "proved" &&
    (result.stage === "verdict_committed" ||
      result.stage === "rule_saved" ||
      result.stage === "partial")
  ) {
    const decision: HostRule["decision"] = {
      requestId: result.requestId,
      stage: result.stage,
      ids: result.occurrenceIds,
      revision: result.currentProjection.evidenceRevision,
    };
    if (rule.currentRule === "present")
      return { state: "saved", ruleId: rule.ruleId, accepted, decision };
    if (rule.currentRule === "removed")
      return { state: "removed", ruleId: rule.ruleId, accepted, decision };
    return { state: "unconfirmed", decision };
  }
  return { state: "unconfirmed" };
}

/**
 * The rule each drawn host saved from the panel, read when the panel opens, on
 * window focus, after a save, and on Check. Undo prepares and commits the
 * rule's removal, and reads the host's rule again.
 */
export function useHostRules(open: boolean, scope: string, announce: (text: string) => void) {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety),
    auth = useStore(root.authLock.state, (s) => s.phase);
  const session = state.identity && "sessionId" in state.identity ? state.identity : null;
  const enabled =
    open &&
    auth === "active" &&
    state.status === "ready" &&
    !!session &&
    state.capabilities?.review === true &&
    state.capabilities.hostFutureRules === true;
  const [rules, setRules] = useState<{
    key: string;
    byHost: Readonly<Record<string, HostRule | null>>;
    reading: ReadonlySet<string>;
    /** Hosts whose receipt is older than a save sent from here. */
    superseded: ReadonlySet<string>;
  }>({
    key: scope,
    byHost: {},
    reading: new Set(),
    superseded: new Set(),
  });
  // Keep the last statuses through begin(), which temporarily clears identity.
  // A different history or owner has its own scope, even for the same host.
  if (rules.key !== scope)
    setRules({ key: scope, byHost: {}, reading: new Set(), superseded: new Set() });
  const byHost = rules.key === scope ? rules.byHost : NO_RULES;
  const set = useCallback(
    (key: string, host: string, rule: HostRule | null | undefined, checked = false) =>
      setRules((current) => {
        if (current.key !== key) return current;
        // During revalidation keep the last status. A null result is a
        // completed read too, distinct from a request still in flight.
        const reading = new Set(current.reading);
        if (rule === undefined) {
          reading.add(host);
          return { ...current, reading };
        }
        reading.delete(host);
        const superseded = new Set(current.superseded);
        if (checked) superseded.delete(host);
        return { key, reading, superseded, byHost: { ...current.byHost, [host]: rule } };
      }),
    [],
  );
  // A save was sent at this host. The receipt drawn before it names an earlier
  // rule, so it offers no Undo until a later read replaces it. The save marks
  // it again once settled, since a read in between can predate the new rule.
  const saved = useCallback(
    (host: string, requestId: string) =>
      setRules((current) =>
        current.key !== scope ||
        current.superseded.has(host) ||
        current.byHost[host]?.decision?.requestId === requestId
          ? current
          : { ...current, superseded: new Set([...current.superseded, host]) },
      ),
    [scope],
  );
  const live = useRef(new AbortController());
  // Only the latest read or Undo for a host can update its receipt.
  // A read overlapping a lost save must also prove that exact operation.
  type Turn = { confirm?: (rule?: HostRule | null) => boolean };
  const turns = useRef(new Map<string, Turn>());
  // A host's Undo in flight: no read of that host starts until it settles,
  // so a read of the rule it is removing never discards the removal.
  const undoing = useRef(new Set<string>());
  const turn = (host: string) => {
    const next: Turn = {};
    turns.current.set(host, next);
    return (rule?: HostRule | null) =>
      turns.current.get(host) === next && (!next.confirm || next.confirm(rule));
  };
  useEffect(() => {
    const controller = new AbortController();
    live.current = controller;
    const pending = undoing.current;
    const active = turns.current;
    return () => {
      controller.abort();
      // A replacement session or read must not wait for aborted requests.
      // Keep Check available even if a host moved off the next page.
      for (const host of pending) set(scope, host, { state: "unconfirmed" });
      pending.clear();
      active.clear();
      // Nothing is being read any more, on or off the next page.
      setRules((current) =>
        current.key === scope && current.reading.size
          ? { ...current, reading: new Set() }
          : current,
      );
    };
  }, [scope, enabled, set]);
  const read = useCallback(
    (host: string) => {
      const s = root.stores.safety.getState(),
        identity = s.identity && "sessionId" in s.identity ? s.identity : null;
      if (!identity || s.capabilities?.hostFutureRules !== true || undoing.current.has(host))
        return;
      const key = JSON.stringify(identity),
        signal = live.current.signal,
        latest = turn(host);
      set(scope, host, undefined);
      void root.api
        .safetyHostFutureStatus(true, { version: 1, session: identity, host }, signal)
        .then((result) => {
          if (signal.aborted) return;
          if (result && (result.host !== host || JSON.stringify(result.session) !== key))
            throw new Error("Different rule status");
          const rule = hostRuleOf(result);
          if (latest(rule)) set(scope, host, rule, true);
        })
        .catch(() => {
          if (!signal.aborted && latest()) set(scope, host, { state: "unconfirmed" }, true);
        });
    },
    [root, scope, set],
  );
  const undo = useCallback(
    async (host: string) => {
      const rule = byHost[host];
      if (rule?.state !== "saved" || !enabled || rules.superseded.has(host)) return;
      const key = scope,
        signal = live.current.signal,
        overtakes = rules.reading.has(host),
        latest = turn(host);
      set(key, host, { state: "removing", ruleId: rule.ruleId, accepted: rule.accepted });
      undoing.current.add(host);
      let dispatched = false;
      try {
        const policy = await root.api.trustSettings(signal);
        if (signal.aborted) return;
        const prepared = await root.api.trustPrepare(
          { action: "remove", ruleId: rule.ruleId },
          policy.revision,
          policy.policyHash,
          signal,
        );
        if (signal.aborted) return;
        if (prepared.receipt.stage !== "prepared") throw new Error("Removal not prepared");
        dispatched = true;
        const done = await root.api.trustCommit(prepared, signal);
        // A read that started after this Undo is newer: it says what is there now.
        if (signal.aborted || !latest()) return;
        if (done.receipt.stage === "committed" && done.receipt.currentRule === "removed") {
          set(key, host, { state: "removed", ruleId: rule.ruleId, accepted: rule.accepted });
          announce("Rule removed");
        } else set(key, host, { state: "unconfirmed" });
      } catch {
        if (signal.aborted || !latest()) return;
        // Nothing was sent before the commit: the rule is as it was.
        set(key, host, dispatched ? { state: "unconfirmed" } : rule);
      } finally {
        // An older request may settle during a new Undo for the same host.
        if (!signal.aborted) {
          undoing.current.delete(host);
          // This Undo discarded a read in flight, which could have found a
          // newer rule. Read again rather than say that none is left.
          if (overtakes) read(host);
        }
      }
    },
    [announce, byHost, enabled, read, root, rules, scope, set],
  );
  const unconfirmed = (host: string, requestId: string | undefined, ids: readonly string[]) => {
    const matches = (rule?: HostRule | null) =>
      !!rule?.decision &&
      rule.decision.requestId === requestId &&
      rule.decision.ids.join(" ") === ids.join(" ");
    const current = turns.current.get(host);
    if (current) current.confirm = matches;
    // Focus may already have read the receipt while the save was in flight.
    const known = Object.hasOwn(byHost, host) ? byHost[host] : null;
    set(scope, host, known && matches(known) ? known : { state: "unconfirmed" }, true);
  };
  return {
    enabled,
    rules: enabled ? byHost : NO_RULES,
    reading: rules.reading,
    superseded: rules.superseded,
    saved,
    check: read,
    undo,
    unconfirmed,
  };
}

function inputRuleStatus(
  result: NonNullable<Awaited<ReturnType<BrainApi["safetyFutureStatus"]>>>,
): string {
  if (result.stage === "refused") return "Future rule refused";
  if (result.stage === "prepared" && result.rule.publication === "not_published")
    return "Future rule prepared but not published";
  if (result.rule.publication !== "proved" || result.stage === "unknown")
    return "Future rule publication unknown";
  return `Future rule ${result.rule.currentRule}${result.stage === "partial" ? " · acceptance incomplete" : ""}`;
}

/** Pruning can erase a host. Only the individual review, addressed by the
 * drawn input's own ID, can still say what happened to that rule. */
export function usePrunedRules(session: SafetySessionKey | null, revision: string, ids: string[]) {
  const root = useBrainUiRoot();
  const key = ids.join(" ");
  const [statuses, setStatuses] = useState<ReadonlyMap<string, string>>(new Map());
  const source = JSON.stringify([session, revision]);
  const [previous, setPrevious] = useState(source);
  if (source !== previous) {
    setPrevious(source);
    setStatuses(new Map());
  }
  const drawn = useRef<readonly string[]>([]);
  useLayoutEffect(() => {
    drawn.current = key ? key.split(" ") : [];
  }, [key]);
  // One pass reads each input once. Opening, focus and new evidence start a
  // pass. Rows that a host's receipt or "Show more" brings in later join it,
  // so a change of rows never reads the ones already drawn again.
  const joinPass = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!session) return;
    let controller = new AbortController(),
      started = new Set<string>();
    const read = (occurrenceId: string, signal: AbortSignal) => {
      const publish = (text: string | null) => {
        if (signal.aborted) return;
        setStatuses((current) => {
          const next = new Map(current);
          if (text) next.set(occurrenceId, text);
          else next.delete(occurrenceId);
          return next;
        });
      };
      void root.api
        .safetyFutureStatus({ version: 1, session, occurrenceId }, signal)
        .then((result) => {
          if (
            result &&
            (result.occurrenceId !== occurrenceId ||
              JSON.stringify(result.session) !== JSON.stringify(session))
          )
            throw new Error("Different input rule status");
          publish(result ? inputRuleStatus(result) : null);
        })
        .catch(() => publish("Future rule status unavailable"));
    };
    const join = () => {
      for (const id of drawn.current) {
        if (started.has(id)) continue;
        started.add(id);
        read(id, controller.signal);
      }
    };
    const start = () => {
      controller.abort();
      controller = new AbortController();
      started = new Set();
      join();
    };
    join();
    joinPass.current = join;
    window.addEventListener("focus", start);
    return () => {
      joinPass.current = null;
      controller.abort();
      window.removeEventListener("focus", start);
    };
  }, [root, session, revision]);
  useEffect(() => joinPass.current?.(), [key]);
  return statuses;
}

/** What the host scope covers, in words: both transports, plain http included. */
const HOST_SCOPE_WORDS = "web addresses over http and https, and opaque tunnels, on any port";

/** Why the domain scope cannot be chosen, in words. */
const NO_DOMAIN: Record<SafetyHostFutureScopeResult["reason"] & string, string> = {
  ip_literal: "an IP address has no domain",
  single_label: "a single-label name has no domain",
  public_suffix: "this name is a public suffix",
};
type RuleScope = "domain" | "host" | "exact";

/**
 * The rule screen for one host: the scopes the host advertises, the two
 * switches, the "This will" lines of the prepared operation, and Save. What
 * is drawn is what was prepared: the lines follow the prepared receipt, and
 * Save commits exactly those reviewed bytes once.
 */
export function RuleScreen(p: {
  host: string;
  /** The input whose own record gives the rule's selector. */
  ruleOccurrenceId: string;
  /** The exact address of that input, for the narrowest scope. */
  exact: string;
  /** The inputs the detail drew that can be accepted. */
  accept: readonly string[];
  /** The host's inputs that can never be accepted. */
  blocked: number;
  /** Inputs to review in the chat beyond this host's. */
  others: number;
  /** The chat stays restricted whatever is accepted: a structural restriction, or one not known. */
  stays: boolean;
  outcome: SafetyReviewProgress | null;
  report(value: SafetyReviewProgress, requestId?: string): void;
  onBack(): void;
  /** The live region, while the phone sheet holds it. */
  live: ReactNode;
}) {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety);
  const hostRules = state.capabilities?.hostRules === true,
    domainRules = state.capabilities?.domainRules === true,
    recipientRules = state.capabilities?.recipientRules === true;
  const [scope, setScope] = useState<RuleScope>(hostRules ? "host" : "exact");
  // The domain is the host's: computed from the input's record, never here (#5976).
  const [domainScope, setDomainScope] = useState<SafetyHostFutureScopeResult | null | "checking">(
    "checking",
  );
  // Sending while restricted is off each time the screen opens.
  const [send, setSend] = useState(false);
  const [prepared, setPrepared] = useState<SafetyHostFuturePrepared | null>(null);
  const [preparedFor, setPreparedFor] = useState<RuleScope | null>(null);
  const reviewer = useRef<ReturnType<typeof createSafetyReviewer> | null>(null);
  const { report } = p;
  const submitted = useRef<string | undefined>(undefined);
  // The reviewer outlives the screen while a save is in flight, reporting only
  // into the chat it started in.
  useEffect(() => {
    let unmounted = false,
      busy = false;
    const r = createSafetyReviewer(root, (value) => {
      busy = value.stage === "pending";
      report(value, submitted.current);
      if (unmounted && !busy) r.dispose();
    });
    reviewer.current = r;
    return () => {
      unmounted = true;
      reviewer.current = null;
      if (!busy) r.dispose();
    };
  }, [root, report]);
  useEffect(() => {
    if (!domainRules) return;
    let current = true;
    setDomainScope("checking");
    void reviewer.current?.readDomainScope(p.ruleOccurrenceId).then((value) => {
      if (current) setDomainScope(value);
    });
    return () => {
      current = false;
    };
  }, [domainRules, p.ruleOccurrenceId]);
  // Saved once: the reviewed bytes are never sent again from this screen.
  const [committed, setCommitted] = useState(false);
  const settled = p.outcome && p.outcome.stage !== "pending" && p.outcome.stage !== "review";
  // Prepare what is shown; again whenever the scope, the switch or the evidence changes.
  const acceptKey = p.accept.join(" ");
  // One prepare at a time: a change while one is in flight waits for it, then
  // prepares what is now selected (#5987 review).
  const preparing = useRef<Promise<unknown>>(Promise.resolve());
  // A prepare that failed is shown, and can be asked for again (#5987 review).
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (committed || state.status !== "ready") return;
    let current = true;
    setPrepared(null);
    setPreparedFor(null);
    const run = preparing.current.then(async () => {
      if (!current) return;
      const value = await reviewer.current?.prepareHostRule(
        p.host,
        p.ruleOccurrenceId,
        acceptKey ? acceptKey.split(" ") : [],
        send,
        scope,
      );
      if (current) {
        setPrepared(value ?? null);
        setPreparedFor(value ? scope : null);
      }
    });
    preparing.current = run.catch(() => {});
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- prepared again only for a new scope, switch, input set or evidence revision.
  }, [scope, send, acceptKey, state.revision, state.status, retry]);

  const preparedScope = prepared ? preparedFor : null;
  const ready = !!prepared && preparedScope === scope && !committed;
  const domain =
    domainRules && domainScope !== "checking" && domainScope?.domain ? domainScope.domain : null;
  const scopes: PolicyScopeOption[] = [
    {
      value: "domain",
      label: domain ?? "Domain",
      sublabel: domain ? "this domain and every host under it" : "",
      tag: domainRules ? "broad" : "not-yet",
      ...(domain
        ? {}
        : {
            disabled: !domainRules
              ? "needs host support"
              : domainScope === "checking"
                ? "checking with the host…"
                : domainScope?.reason
                  ? NO_DOMAIN[domainScope.reason]
                  : "the host could not say",
          }),
    },
    {
      value: "host",
      label: p.host,
      sublabel: "this host, any port",
      tag: "recommended",
      ...(hostRules ? {} : { disabled: "needs host support" }),
    },
    { value: "exact", label: p.exact, sublabel: "this exact address" },
  ];
  const switches: PolicyRuleSwitch[] = [
    {
      label: "Trust what it sends back",
      description: "Its input is accepted as it arrives.",
      on: true,
      disabled: true,
      onChange: () => {},
    },
    ...(recipientRules
      ? [
          {
            label: "Let restricted chats send to it",
            description: "A restricted chat can send data to it without asking.",
            on: send,
            onChange: (on: boolean) => setSend(on),
          },
        ]
      : []),
  ];
  const accepting = prepared?.occurrenceIds.length ?? 0;
  const effects: PolicyRuleEffect[] = prepared
    ? [
        ...(accepting
          ? [
              {
                will: true,
                text: `Accept ${accepting} ${accepting === 1 ? "input" : "inputs"} in this chat`,
              },
            ]
          : []),
        {
          will: true,
          text:
            preparedScope === "domain" && domain
              ? `Trust ${domain} and every host under it in every future chat: ${HOST_SCOPE_WORDS}`
              : preparedScope === "host"
                ? `Trust ${p.host} in every future chat: ${HOST_SCOPE_WORDS}`
                : `Trust ${p.exact} in every future chat: this exact address only`,
        },
        ...(send ? [{ will: true, text: "Let restricted chats send data to it" }] : []),
        ...(p.blocked
          ? [
              {
                will: false,
                text: `Not clear the ${p.blocked} here: ${p.blocked === 1 ? "it was" : "they were"} never confirmed, so ${p.blocked === 1 ? "it stays" : "they stay"} blocked`,
              },
            ]
          : []),
        ...(p.blocked || p.others > 0 || p.stays
          ? [
              {
                will: false,
                text:
                  p.others > 0
                    ? `Not lift this chat's restriction (${p.others} ${p.others === 1 ? "other" : "others"})`
                    : "Not lift this chat's restriction",
              },
            ]
          : []),
      ]
    : [{ will: true, text: "Preparing what this rule will do…" }];
  const broad = scope === "domain" && domain !== null;
  const scopeLabel = broad ? domain : scope === "host" ? p.host : p.exact;
  const saving = p.outcome?.stage === "pending" && committed;
  const failed = !committed && !prepared && p.outcome?.stage === "refused";
  return (
    <PolicyInnerView backLabel={p.host} onBack={p.onBack}>
      {p.live}
      <PolicyRuleScreen
        scopes={scopes}
        value={scope}
        onScope={(value) => {
          if (value === "host" || value === "exact" || (value === "domain" && domain))
            setScope(value);
        }}
        switches={switches}
        effects={failed ? [{ will: false, text: p.outcome!.message }] : effects}
        warning={
          broad
            ? `Covers ${domain} and every host under it${
                send ? ", and restricted chats can send data to them without asking." : "."
              }`
            : send
              ? `Restricted chats can send data to ${scopeLabel} without asking.`
              : undefined
        }
        notConfirmed={
          settled && p.outcome!.stage !== "committed" && committed ? p.outcome!.message : undefined
        }
        save={{
          label: saving
            ? "Saving rule…"
            : failed
              ? "Prepare again"
              : !ready
                ? "Preparing…"
                : send || broad
                  ? `Save rule for ${scopeLabel}`
                  : "Save rule",
          disabled: (!ready && !failed) || saving,
          onPress: () => {
            if (failed) {
              setRetry((n) => n + 1);
              return;
            }
            if (!ready) return;
            submitted.current = prepared.requestId;
            setCommitted(true);
            setPrepared(null);
            void reviewer.current?.commitHostRule();
          },
        }}
      />
    </PolicyInnerView>
  );
}

/**
 * "Trust this repository" from one immutable repository read (#3615): the
 * host names the repository from that input's own verified read, verifies its
 * identity again at review, saves an incoming-only rule and accepts only this
 * input. Owner-wide trust stays in Settings, so this never widens to an owner.
 */
export function RepositoryRuleScreen(p: {
  /** The input whose verified read names the repository; the only one accepted. */
  occurrenceId: string;
  /** `github.com/<owner>/<repository>`, as the input's record names it. */
  repository: string;
  /** Inputs to review in the chat beyond this one. */
  others: number;
  /** The chat stays restricted whatever is accepted: a structural restriction, or one not known. */
  stays: boolean;
  outcome: SafetyReviewProgress | null;
  report(value: SafetyReviewProgress, requestId?: string): void;
  onBack(): void;
  backLabel: string;
  live: ReactNode;
}) {
  const root = useBrainUiRoot(),
    state = useStore(root.stores.safety);
  const [prepared, setPrepared] = useState<SafetyFuturePrepared | null>(null);
  const [committed, setCommitted] = useState(false);
  const [retry, setRetry] = useState(0);
  const reviewer = useRef<ReturnType<typeof createSafetyReviewer> | null>(null);
  const { report } = p;
  const submitted = useRef<string | undefined>(undefined);
  useEffect(() => {
    let unmounted = false,
      busy = false;
    const r = createSafetyReviewer(root, (value) => {
      busy = value.stage === "pending";
      report(value, submitted.current);
      if (unmounted && !busy) r.dispose();
    });
    reviewer.current = r;
    return () => {
      unmounted = true;
      reviewer.current = null;
      if (!busy) r.dispose();
    };
  }, [root, report]);
  useEffect(() => {
    if (committed || state.status !== "ready") return;
    let current = true;
    setPrepared(null);
    void reviewer.current?.prepareFuture(p.occurrenceId, false, "repository").then((value) => {
      if (current) setPrepared(value ?? null);
    });
    return () => {
      current = false;
    };
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- prepared again only for new evidence or a retry.
  }, [p.occurrenceId, state.revision, state.status, retry]);
  // The repository the host verified at review, never the row's own words.
  const verified = prepared?.review.repositoryIdentity?.selector;
  const target = verified ? `github.com/${verified.owner}/${verified.repository}` : p.repository;
  const ready = !!prepared && !committed;
  const saving = p.outcome?.stage === "pending" && committed;
  const failed = !committed && !prepared && p.outcome?.stage === "refused";
  const settled = p.outcome && p.outcome.stage !== "pending" && p.outcome.stage !== "review";
  const effects: PolicyRuleEffect[] = prepared
    ? [
        { will: true, text: "Accept this input in this chat" },
        {
          will: true,
          text: `Trust ${target} in every future chat: its immutable reads only, by its stable identity`,
        },
        { will: false, text: "Not trust its worktrees, forks, pull requests or owner" },
        ...(p.others > 0 || p.stays
          ? [
              {
                will: false,
                text:
                  p.others > 0
                    ? `Not lift this chat's restriction (${p.others} ${p.others === 1 ? "other" : "others"})`
                    : "Not lift this chat's restriction",
              },
            ]
          : []),
      ]
    : [{ will: true, text: "Preparing what this rule will do…" }];
  return (
    <PolicyInnerView backLabel={p.backLabel} onBack={p.onBack}>
      {p.live}
      <PolicyRuleScreen
        scopes={[
          {
            value: "repository",
            label: target,
            sublabel: "this repository, by its stable identity",
            tag: "recommended",
          },
        ]}
        value="repository"
        onScope={() => {}}
        switches={[
          {
            label: "Trust what it sends back",
            description: "Its immutable reads are accepted as they arrive.",
            on: true,
            disabled: true,
            onChange: () => {},
          },
        ]}
        effects={failed ? [{ will: false, text: p.outcome!.message }] : effects}
        notConfirmed={
          settled && p.outcome!.stage !== "committed" && committed ? p.outcome!.message : undefined
        }
        save={{
          label: saving
            ? "Saving rule…"
            : failed
              ? "Prepare again"
              : !ready
                ? "Preparing…"
                : "Save rule",
          disabled: (!ready && !failed) || saving,
          onPress: () => {
            if (failed) {
              setRetry((n) => n + 1);
              return;
            }
            if (!ready) return;
            submitted.current = prepared.requestId;
            setCommitted(true);
            setPrepared(null);
            void reviewer.current?.commitFuture();
          },
        }}
      />
    </PolicyInnerView>
  );
}
