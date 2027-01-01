/**
 * The chat policy panel (D59, redesigned by #5983 on the kit's overview and
 * inner views), rendered: it lists every input, one row per host and one row
 * for every other input; a row's detail accepts one host's inputs as one
 * decision, or one input through the existing reviewer with the unchanged
 * request body, and is unavailable wherever review was unavailable before;
 * one live region announces a settled state change once.
 */
import { registerChatPolicyDom, unregisterChatPolicyDom } from "./chat-policy-dom.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  createRef,
  startTransition,
  Suspense,
  use,
  useEffect,
  useImperativeHandle,
  useState,
  type Ref,
} from "react";
import {
  SAFETY_READ_CAPABILITIES,
  type SafetyHistoryProjection,
  type SafetyHostFuturePrepare,
  type SafetyRecord,
  type TurnBudgetReceipt,
} from "@schlessera/brain-ui-sdk/protocol";
import { ChatPolicyDisc } from "../../src/components/chat/chat-policy-disc.js";
import { eagerLazyChunk } from "../../src/lib/lazy-chunk.js";
import {
  ChatPolicySheet,
  ChatPolicyControl,
  ChatPolicyProvider,
  ChatProfileSlotProvider,
  useChatPolicyController,
  type ChatProfileSlot,
} from "../../src/components/chat/chat-policy.js";
import { timeOfDay } from "../../src/components/chat/chat-policy-groups.js";
import { ToolSafetyIndicator } from "../../src/components/chat/safety-indicator.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider } from "../../src/root-context.js";

const session = {
  sessionId: "ithaca",
  historyOwnerId: "odysseus",
  historyGeneration: "1",
};
const at = Date.UTC(2026, 6, 12, 4, 40);
const epoch = {
  id: "epoch_1",
  backendId: "claude",
  startSequence: "0",
  endSequence: null,
  mandatory: [],
  acknowledged: [],
  status: "complete" as const,
  reason: null,
};
function occurrence(
  id: string,
  patch: Partial<Extract<SafetyRecord, { kind: "occurrence" }>> = {},
): SafetyRecord {
  return {
    kind: "occurrence",
    id,
    sequence: String(id.length),
    observedAt: at,
    turnId: "voyage",
    bindingId: "binding_1",
    occurrenceId: id,
    detailPruned: false,
    epochId: "epoch_1",
    source: "web_fetch",
    operationId: null,
    signalId: null,
    exposureId: null,
    exposure: "finalized",
    summary: "Sailing notice",
    detector: "proxy_input",
    provenance: null,
    ...patch,
  } as SafetyRecord;
}
/** An input the host proxy recorded from a transport-verified web origin. */
function fromHost(
  id: string,
  host: string,
  patch: Partial<Extract<SafetyRecord, { kind: "occurrence" }>> & {
    scheme?: "http" | "https";
    port?: number;
  } = {},
): SafetyRecord {
  const { scheme = "https", port = 443, ...rest } = patch;
  return occurrence(id, {
    source: "egress_connection",
    provenance: {
      kind: "web_origin",
      origin: { scheme, host, port },
      verifiedBy: "host_transport",
    },
    ...rest,
  });
}
function verdict(occurrenceId: string, requestId = "req_ogygia"): SafetyRecord {
  return {
    kind: "safe_decision",
    id: `verdict_${occurrenceId}`,
    sequence: "9",
    observedAt: at,
    turnId: "voyage",
    bindingId: "binding_1",
    occurrenceId,
    detailPruned: false,
    session,
    requestId,
    principalId: "odysseus",
    verdict: "safe",
    channel: "owner_history",
  } as SafetyRecord;
}
function projection(patch: Partial<SafetyHistoryProjection> = {}): SafetyHistoryProjection {
  return {
    session,
    evidenceRevision: "7",
    unresolvedCount: 2,
    earliestUnresolvedId: "occ_fetch",
    pendingCount: 0,
    restriction: "restricted",
    reasons: ["unresolved"],
    coverage: {
      detectorVersion: 1,
      state: "complete",
      epochs: [epoch],
      exclusions: [],
    },
    ...patch,
  };
}

/** A diff the host prepares; the panel never draws it (#5985 ruling 3). */
const RULE_DIFF = "+ trusted harbor rule bytes";
let lastRulePrepare: unknown = null;
function ruleReceipt(stage: string, publication: string, currentRule: string) {
  return {
    version: 1,
    requestId: "req_rule",
    operationId: "op_rule",
    stage,
    publication,
    ruleId: "rule_harbor",
    publishedTrustRevision: publication === "proved" ? "5" : null,
    currentRule,
    enforcement: "enforced",
    reason: null,
  };
}

let root: BrainUiRoot;
let requests: { path: string; body: unknown }[];
/** Holds the prepare response until released; makes the commit fail in transit. */
let holdPrepare: Promise<void> | undefined;
let commitLost = false;
let repositoryPartial = false;
let holdCommit: Promise<void> | undefined;
let newChats = 0;
/** One host's retained "Save rule", as `/future/host/status` reads it (#5987). */
let hostRuleStatus: unknown = null as unknown;
let inputRuleStatus: unknown = null;
/** What a "Save rule" commit answers: its stage, or a lost response. */
let hostRuleCommit: "verdict_committed" | "rule_saved" | "partial" | "unknown" | "lost" =
  "verdict_committed";
/** What the trust-settings removal answers. */
let removal: "committed" | "unknown" = "committed";
/** What `/future/host/scope` reports for the input (#5976): a domain, or why there is none. */
let domainReply: { domain: string; reason: null } | { domain: null; reason: string } = {
  domain: "ithaca.example",
  reason: null,
};
beforeAll(registerChatPolicyDom);
afterAll(unregisterChatPolicyDom);
afterEach(cleanup);
afterEach(() => root.dispose());
beforeEach(() => {
  shownInChat.length = 0;
  requests = [];
  holdPrepare = undefined;
  commitLost = false;
  repositoryPartial = false;
  holdCommit = undefined;
  newChats = 0;
  hostRuleStatus = null;
  inputRuleStatus = null;
  hostRuleCommit = "verdict_committed";
  removal = "committed";
  domainReply = { domain: "ithaca.example", reason: null };
  root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      // A restricted chat's panel also reads its Gmail allowances (#4212), which
      // google-standing.test.tsx covers: none here, and not review traffic.
      if (path.endsWith("/google/allowances")) return Response.json({ allowances: [] });
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path, body });
      const hostReceipt = (stage: "prepared" | "verdict_committed") =>
        Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: "req_harbor",
            operationId: stage === "prepared" ? null : "op_harbor",
            session,
            host: body.host,
            occurrenceIds: body.occurrenceIds,
            stage,
            verdict: stage === "prepared" ? "unresolved" : "committed",
            projection: null,
            reason: null,
          },
        });
      if (path.endsWith("/safety/reviews/host/prepare")) return hostReceipt("prepared");
      // One source's inputs from one turn as one decision (#6023).
      if (
        path.endsWith("/safety/reviews/group/prepare") ||
        path.endsWith("/group/req_turn/commit")
      ) {
        const stage = path.endsWith("/prepare") ? "prepared" : "verdict_committed";
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: "req_turn",
            operationId: stage === "prepared" ? null : "op_turn",
            session,
            group: body.group,
            occurrenceIds: body.occurrenceIds,
            stage,
            verdict: stage === "prepared" ? "unresolved" : "committed",
            projection: null,
            reason: null,
          },
        });
      }
      // One input's repository rule (#3615): the host verified the identity at review.
      if (path.endsWith("/safety/reviews/future/prepare"))
        return Response.json({
          version: 1,
          requestId: "req_repo",
          session,
          occurrenceId: body.occurrenceId,
          review: {
            reviewId: "review_repo",
            base: null,
            proposed: "{}",
            diff: RULE_DIFF,
            reviewedBytesHash: "e".repeat(64),
            expiresAt: at + 600_000,
            repositoryIdentity:
              body.future.scope === "repository"
                ? {
                    selector: {
                      kind: "github_repository",
                      host: "github.com",
                      owner: "odysseus",
                      repository: "ithaca",
                      repositoryId: "101",
                    },
                    ownerId: "201",
                    private: false,
                  }
                : null,
            includesFutureRepositories: false,
          },
          rule: { ...ruleReceipt("prepared", "not_published", "unknown"), requestId: "req_repo" },
          currentProjection: null,
        });
      if (path.endsWith("/safety/reviews/future/commit")) {
        if (holdCommit) await holdCommit;
        return Response.json({
          version: 1,
          requestId: "req_repo",
          session,
          occurrenceId: "occ_read",
          stage: repositoryPartial ? "partial" : "verdict_committed",
          rule: { ...ruleReceipt("committed", "proved", "present"), requestId: "req_repo" },
          verdict: null,
          currentProjection: projection(),
        });
      }
      if (path.endsWith("/safety/reviews/future/host/status"))
        return Response.json(
          typeof hostRuleStatus === "function" ? hostRuleStatus(body.host) : hostRuleStatus,
        );
      if (path.endsWith("/safety/reviews/future/host/scope"))
        return Response.json({
          version: 1,
          session,
          ruleOccurrenceId: body.ruleOccurrenceId,
          listVersion: "tldts@7.5.4",
          ...domainReply,
        });
      if (path.endsWith("/safety/reviews/future/host/prepare")) {
        if (holdPrepare) await holdPrepare;
        lastRulePrepare = body;
        return Response.json({
          version: 1,
          requestId: "req_rule",
          session,
          host: body.host,
          occurrenceIds: body.occurrenceIds,
          review: {
            reviewId: "review_rule",
            base: null,
            proposed: "{}",
            diff: RULE_DIFF,
            reviewedBytesHash: "b".repeat(64),
            expiresAt: at + 600_000,
            repositoryIdentity: null,
            includesFutureRepositories: false,
            ...(body.future.scope === "host" || body.future.scope === "domain"
              ? { coverage: "web origins over http and https and opaque tunnels, any port" }
              : {}),
          },
          rule: ruleReceipt("prepared", "not_published", "unknown"),
          currentProjection: null,
        });
      }
      if (path.endsWith("/safety/reviews/future/host/commit")) {
        if (holdCommit) await holdCommit;
        if (hostRuleCommit === "lost") throw new TypeError("Network connection lost");
        const p = lastRulePrepare as { host: string; occurrenceIds: string[] };
        const stage = hostRuleCommit;
        return Response.json({
          version: 1,
          requestId: "req_rule",
          session,
          host: p.host,
          occurrenceIds: p.occurrenceIds,
          stage,
          rule:
            stage === "unknown"
              ? ruleReceipt("unknown", "unknown", "unknown")
              : ruleReceipt("committed", "proved", "present"),
          verdict: null,
          currentProjection: projection(),
        });
      }
      if (path.endsWith("/trust-settings") && !init?.method)
        return Response.json({ revision: "4", policyHash: "c".repeat(64), error: null, rules: [] });
      if (path.endsWith("/trust-settings/prepare") || path.endsWith("/trust-settings/commit"))
        return Response.json({
          receipt: {
            requestId: "req_remove",
            stage: path.endsWith("/prepare")
              ? "prepared"
              : removal === "committed"
                ? "committed"
                : "unknown",
            publication: path.endsWith("/prepare")
              ? "not_published"
              : removal === "committed"
                ? "proved"
                : "unknown",
            currentRule: path.endsWith("/prepare")
              ? "present"
              : removal === "committed"
                ? "removed"
                : "unknown",
            enforcement: "enforced",
            reason: null,
          },
          review: {
            reviewId: "review_remove",
            reviewedBytesHash: "d".repeat(64),
            base: null,
            proposed: "{}",
            diff: RULE_DIFF,
            expiresAt: at + 600_000,
            includesFutureRepositories: false,
          },
          policy: { revision: "4", policyHash: "c".repeat(64), error: null, rules: [] },
          capabilities: {
            originRules: true,
            repositoryRules: false,
            recipientRules: true,
            repositoryIdentity: false,
            readOnlyReason: null,
          },
        });
      if (path.endsWith("/safety/reviews/prepare") && holdPrepare) await holdPrepare;
      if (path.endsWith("/commit") && holdCommit) await holdCommit;
      if (path.endsWith("/commit") && commitLost) throw new TypeError("Network connection lost");
      if (path.endsWith("/safety/reviews/host/req_harbor/commit"))
        return hostReceipt("verdict_committed");
      if (path.endsWith("/safety/reviews/future/status")) return Response.json(inputRuleStatus);
      if (path.endsWith("/safety/reviews/prepare"))
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: "req_ogygia",
            operationId: null,
            session,
            occurrenceId: body.occurrenceId,
            stage: "prepared",
            verdict: "unresolved",
            projection: null,
            reason: null,
          },
        });
      if (path.endsWith("/commit"))
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: "req_ogygia",
            operationId: "op_1",
            session,
            occurrenceId: body.occurrenceId,
            stage: "verdict_committed",
            verdict: "committed",
            projection: null,
            reason: null,
          },
        });
      return Response.json({});
    },
  });
  root.stores.chat.setState({
    activeSessionId: "ithaca",
    buffers: {
      ithaca: {
        messages: [],
        isStreaming: false,
        askUser: null,
        lastTouched: at,
      },
    },
  });
  root.authLock.state.setState({ phase: "active" } as never);
});

/** Two inputs: a fetch under a tool call, and a connection no tool step draws. */
function evidence(
  patch: {
    records?: Record<string, SafetyRecord>;
    projection?: Partial<SafetyHistoryProjection>;
    review?: boolean;
    originRules?: boolean;
    recipientRules?: boolean;
    hostReview?: boolean;
    /** The offer's group kinds and its largest review (#6023). */
    groupKinds?: readonly string[];
    maxInputs?: number;
    hostRules?: boolean;
    domainRules?: boolean;
    hostFutureRules?: boolean;
    repositoryFutureRules?: boolean;
    readOnlyReason?: "owner_required" | "review_unavailable" | null;
    revision?: string;
  } = {},
) {
  const records = patch.records ?? {
    occ_fetch: occurrence("occ_fetch", {
      entry: { kind: "tool", toolUseId: "tool_a" },
    }),
    occ_network: occurrence("occ_network_conn", {
      id: "occ_network",
      occurrenceId: "occ_network",
      source: "egress_connection",
      observedAt: at + 1000,
    }),
  };
  act(() =>
    root.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      identity: session,
      normal: false,
      revision: patch.revision ?? "7",
      records,
      capabilities: {
        ...SAFETY_READ_CAPABILITIES,
        review: patch.review ?? true,
        originRules: patch.originRules ?? false,
        recipientRules: patch.recipientRules ?? false,
        hostReview: patch.hostReview
          ? {
              version: 1,
              maxInputs: patch.maxInputs ?? 100,
              ...(patch.groupKinds ? { groupKinds: [...patch.groupKinds] } : {}),
            }
          : null,
        hostRules: patch.hostRules ?? false,
        domainRules: patch.domainRules ?? false,
        hostFutureRules: patch.hostFutureRules ?? false,
        repositoryFutureRules: patch.repositoryFutureRules ?? false,
        readOnlyReason: patch.readOnlyReason ?? null,
      },
      projection: projection(patch.projection),
    }),
  );
}

let control!: ReturnType<typeof useChatPolicyController>;
const shownInChat: string[] = [];
function Panel({ profile }: { profile?: ChatProfileSlot }) {
  const controller = useChatPolicyController();
  useEffect(() => {
    control = controller;
  });
  const panel = (
    <ChatPolicyProvider value={controller}>
      <ChatPolicyControl
        controller={controller}
        phone={false}
        onNewChat={() => {
          newChats++;
        }}
        canShow={() => true}
        onShow={(_turn, id) => shownInChat.push(id)}
      />
    </ChatPolicyProvider>
  );
  return profile ? (
    <ChatProfileSlotProvider value={{ value: profile, publish() {} }}>
      {panel}
    </ChatProfileSlotProvider>
  ) : (
    panel
  );
}
function mount(profile?: ChatProfileSlot) {
  const view = render(
    <BrainUiProvider root={root}>
      <Panel profile={profile} />
    </BrainUiProvider>,
  );
  const q = <T extends Element = HTMLElement>(s: string) => view.container.querySelector<T>(s);
  const qa = (s: string) => [...view.container.querySelectorAll<HTMLElement>(s)];
  const disc = () => q<HTMLButtonElement>('button[aria-label^="Chat policy:"]')!;
  const open = () =>
    act(() => {
      fireEvent.click(disc());
    });
  const rows = () => qa("[data-policy-row]").filter((r) => r.dataset.policyRow !== "placeholder");
  const label = (r: HTMLElement) => r.querySelector("[data-policy-row-label]")?.textContent ?? "";
  const labels = (state?: string) =>
    rows()
      .filter((r) => !state || r.dataset.policyRow === state)
      .map(label);
  const row = (name: string) => rows().find((r) => label(r) === name) ?? null;
  const rowButton = (name: string) =>
    row(name)?.querySelector<HTMLButtonElement>("button.bk-policy-row-main") ?? null;
  const press = (el: Element | null) =>
    act(() => {
      fireEvent.click(el!);
    });
  const openRow = (name: string) => press(rowButton(name));
  const detail = () => q("[data-policy-detail]");
  const actions = () => qa("[data-policy-detail-actions] :is(button, [role=button])");
  const action = (text: string) => actions().find((b) => b.textContent === text) ?? null;
  const enabled = (b: HTMLElement | null) =>
    !!b && !b.hasAttribute("disabled") && b.getAttribute("aria-disabled") !== "true";
  const back = () => press(q("[data-policy-back]"));
  const occurrences = () => qa("[data-occurrence]").map((o) => o.dataset.occurrence);
  /** Accept one input from its row's detail. */
  const acceptRow = (name: string) => {
    if (detail()) back();
    openRow(name);
    press(action("Accept"));
  };
  return {
    view,
    q,
    qa,
    disc,
    open,
    rows,
    labels,
    row,
    rowButton,
    press,
    openRow,
    detail,
    actions,
    action,
    enabled,
    back,
    occurrences,
    acceptRow,
  };
}
const flush = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

test("the panel lists every input, one that no tool step draws too, most recent first", () => {
  evidence();
  const p = mount();
  p.open();
  expect(p.labels("review"), "PANEL_LISTS_EVERY_UNRESOLVED_INPUT_MOST_RECENT_FIRST").toEqual([
    "Network input",
    "Web fetch",
  ]);
  p.openRow("Network input");
  expect(p.detail()!.textContent).toContain("could not identify which tool opened it");
});

test("Accept commits exactly one verdict through the reviewer, with the request body unchanged", async () => {
  evidence();
  const p = mount();
  p.open();
  p.openRow("Web fetch");
  expect(requests, "OPENING_THE_DETAIL_SENDS_NOTHING").toEqual([]);
  p.press(p.action("Accept"));
  await flush();
  await flush();
  const body = {
    version: 1,
    session,
    occurrenceId: "occ_fetch",
    expectedEvidenceRevision: "7",
    verdict: "safe",
  };
  expect(requests, "ONE_PREPARE_ONE_COMMIT_SAME_BODY").toEqual([
    { path: "/api/sessions/ithaca/safety/reviews/prepare", body },
    { path: "/api/sessions/ithaca/safety/reviews/req_ogygia/commit", body },
  ]);
});

const unavailable: [string, Parameters<typeof evidence>[0], string][] = [
  [
    "an open exposure",
    {
      records: { occ_fetch: occurrence("occ_fetch", { exposure: "open" }) },
      projection: { unresolvedCount: 1 },
    },
    "Still arriving",
  ],
  [
    "pending recording",
    { projection: { pendingCount: 1 } },
    "Still being recorded. You can accept when recording finishes.",
  ],
  [
    "a failed recorder",
    { projection: { reasons: ["unresolved", "recording_failed"] } },
    "Recording failed. This chat stays restricted",
  ],
  [
    "a reader who is not the owner",
    { review: false, readOnlyReason: "owner_required" },
    "Only the authenticated owner can accept inputs.",
  ],
  [
    "a host with review disabled",
    { review: false, readOnlyReason: "review_unavailable" },
    "This host has not enabled safety reviews.",
  ],
];
for (const [name, patch, why] of unavailable)
  test(`Accept is unavailable with ${name}`, () => {
    evidence(patch);
    const p = mount();
    p.open();
    p.openRow("Web fetch");
    expect(
      p.actions().filter((b) => b.textContent?.startsWith("Accept") && p.enabled(b)),
      "NO_ACCEPT",
    ).toEqual([]);
    expect(p.detail()!.textContent).toContain(why);
  });

test("a row's detail offers Accept when review is available", () => {
  evidence();
  const p = mount();
  p.open();
  p.openRow("Web fetch");
  expect(p.enabled(p.action("Accept")), "ACCEPT_AVAILABLE_CONTROL").toBe(true);
});

test("one live region announces a settled state change once, and the UI never says Mark as safe", async () => {
  evidence();
  const p = mount();
  const live = () =>
    p.view.container.querySelectorAll('[role="status"][aria-live="polite"][data-chat-policy-live]');
  expect(live()).toHaveLength(1);
  expect(live()[0]!.textContent, "NO_ANNOUNCEMENT_ON_MOUNT").toBe("");
  // A refresh passes through unknown and back; only the settled state is spoken, once.
  const announced: string[] = [];
  const observer = new MutationObserver(() => {
    const text = live()[0]!.textContent ?? "";
    if (announced.at(-1) !== text) announced.push(text);
  });
  observer.observe(live()[0]!, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  act(() =>
    root.stores.safety.setState({
      status: "loading",
      projection: null,
      records: {},
    }),
  );
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  evidence({
    records: {
      occ_network: occurrence("occ_network", { source: "egress_connection" }),
    },
    projection: { unresolvedCount: 1 },
  });
  await act(() => new Promise((resolve) => setTimeout(resolve, 1600)));
  observer.disconnect();
  expect(announced, "ANNOUNCES_THE_SETTLED_STATE_ONCE").toEqual(["Chat policy: 1 input to review"]);
  p.open();
  expect(p.view.container.textContent).not.toMatch(/Mark(ed)? (as )?safe/i);
});

test("a review in flight survives closing the panel: the detail drawn again offers no second Accept", async () => {
  evidence();
  let release!: () => void;
  holdPrepare = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  p.open();
  p.acceptRow("Web fetch");
  await flush();
  expect(
    requests.map((r) => r.path),
    "PREPARE_SENT",
  ).toEqual(["/api/sessions/ithaca/safety/reviews/prepare"]);
  p.open(); // close
  expect(p.detail()).toBeNull();
  p.open(); // reopen while the prepare is held
  p.openRow("Web fetch");
  expect(p.action("Accept"), "NO_SECOND_ACCEPT_WHILE_IN_FLIGHT").toBeNull();
  expect(p.enabled(p.action("Accepting…"))).toBe(false);
  expect(p.occurrences()).toEqual(["accepting"]);
  release();
  await flush();
  await flush();
  expect(
    requests.map((r) => r.path),
    "ONE_PREPARE_ONE_COMMIT",
  ).toEqual([
    "/api/sessions/ithaca/safety/reviews/prepare",
    "/api/sessions/ithaca/safety/reviews/req_ogygia/commit",
  ]);
});

test("an unknown result stays visible on the accepted input when a live verdict moved it first", async () => {
  evidence();
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  commitLost = true;
  const p = mount();
  p.open();
  p.acceptRow("Web fetch");
  await flush();
  await flush();
  expect(requests.map((r) => r.path).at(-1), "COMMIT_IN_FLIGHT").toBe(
    "/api/sessions/ithaca/safety/reviews/req_ogygia/commit",
  );
  // The live verdict arrives while the commit's own response is in flight.
  const state = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: {
        ...state.records,
        verdict_1: verdict("occ_fetch", "req_other"),
      },
      projection: projection({ unresolvedCount: 1 }),
      revision: "9",
    }),
  );
  release();
  await flush();
  await flush();
  expect(p.row("Web fetch")!.dataset.policyRow, "MOVED_TO_CLEARED").toBe("cleared");
  expect(p.row("Web fetch")!.textContent, "THE_ROW_SAYS_THE_RESULT_IS_UNKNOWN").toContain(
    "result unknown",
  );
  p.openRow("Web fetch");
  expect(p.occurrences()).toEqual(["unknown"]);
  expect(p.detail()!.textContent, "UNKNOWN_RESULT_STAYS_VISIBLE").toContain(
    "The result is unknown",
  );
  expect(p.enabled(p.action("Refresh"))).toBe(true);
});

test("focus moves to the next row and comes back to it after the commit's own refresh redraws the rows", async () => {
  evidence();
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  p.open();
  p.acceptRow("Network input");
  await flush();
  await flush();
  // The live verdict lands first: the input leaves review, its detail closes and focus moves on.
  const state = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: { ...state.records, verdict_1: verdict("occ_network") },
      projection: projection({ unresolvedCount: 1 }),
      revision: "9",
    }),
  );
  expect(p.detail(), "THE_DETAIL_CLOSES").toBeNull();
  const next = () => p.rowButton("Web fetch");
  expect(document.activeElement, "FOCUS_MOVES_TO_THE_NEXT_ROW").toBe(next());
  // Then the commit response asks for a fresh read, which redraws the rows.
  const tick = root.stores.safety.getState().refreshTick;
  release();
  await flush();
  await flush();
  expect(root.stores.safety.getState().refreshTick, "POST_COMMIT_READ_REQUESTED").toBeGreaterThan(
    tick,
  );
  const live = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      status: "loading",
      projection: null,
      records: {},
    }),
  );
  expect(next(), "THE_READ_REDRAWS_THE_ROW_WITHOUT_A_WAY_IN").toBeNull();
  act(() =>
    root.stores.safety.setState({
      status: "ready",
      projection: live.projection,
      records: live.records,
    }),
  );
  expect(document.activeElement, "FOCUS_RETURNS_TO_THE_NEXT_ROW_AFTER_THE_READ").toBe(next());
});

test("an open delivery trusted at admission is recording, though the host leaves it out of the count", () => {
  evidence({
    records: {
      occ_fetch: occurrence("occ_fetch", {
        exposure: "open",
        detector: "proxy_input",
        provenance: {
          kind: "web_origin",
          origin: {
            scheme: "https",
            host: "harbour.ogygia.example",
            port: 443,
          },
          verifiedBy: "host_transport",
        },
        admission: {
          trusted: true,
          ruleId: "ogygia_board",
          policyHash: "a".repeat(64),
          trustRevision: "3",
          collectionRevision: "2",
        },
      }),
    },
    projection: {
      unresolvedCount: 0,
      earliestUnresolvedId: null,
      restriction: "normal",
      reasons: [],
    },
  });
  act(() => root.stores.safety.setState({ normal: true }));
  const p = mount();
  expect(p.disc().getAttribute("aria-label"), "TRUSTED_OPEN_DELIVERY_IS_RECORDING").toBe(
    "Chat policy: recording input",
  );
});

test("an immutable repository read trusted at admission names its repository, commit and rule", () => {
  evidence({
    records: {
      occ_read: occurrence("occ_read", {
        source: "workspace_read",
        detector: "tool_file_input",
        provenance: {
          kind: "github_read",
          repository: {
            kind: "github_repository",
            host: "github.com",
            owner: "odysseus",
            repository: "ithaca",
            repositoryId: "101",
          },
          ownerId: "201",
          ref: "refs/heads/main",
          commit: "c".repeat(40),
          acquisitionId: "acquisition_1",
          contentHash: "d".repeat(64),
          immutable: true,
          verifiedBy: "managed_acquisition",
        },
        admission: {
          trusted: true,
          ruleId: "ithaca",
          policyHash: "a".repeat(64),
          trustRevision: "3",
          collectionRevision: "2",
        },
      }),
    },
    projection: {
      unresolvedCount: 0,
      earliestUnresolvedId: null,
      restriction: "normal",
      reasons: [],
    },
  });
  act(() => root.stores.safety.setState({ normal: true }));
  const p = mount();
  p.open();
  expect(p.labels("review"), "TRUSTED_REPOSITORY_READ_NEEDS_NO_REVIEW").toEqual([]);
  p.openRow("Workspace read");
  const text = p.detail()!.textContent ?? "";
  expect(text, "REPOSITORY_READ_NAMES_ITS_VERIFIED_SOURCE").toContain(
    "github.com/odysseus/ithaca @ cccccccccccc",
  );
  expect(text).toContain("Trusted at admission · source rule ithaca · trust revision 3");
  expect(text).not.toContain("did not record a verified origin");
});

test("a refresh's first page does not bring an accepted input back to review", () => {
  const decided = {
    occ_fetch: occurrence("occ_fetch", {
      entry: { kind: "tool", toolUseId: "tool_a" },
    }),
    verdict_1: verdict("occ_fetch"),
  };
  evidence({
    records: decided,
    projection: {
      unresolvedCount: 0,
      earliestUnresolvedId: null,
      restriction: "normal",
      reasons: [],
    },
  });
  const p = mount();
  p.open();
  expect(p.labels("cleared")).toEqual(["Web fetch"]);
  expect(p.labels("review")).toEqual([]);
  // The refresh's first page holds the input but not yet its verdict.
  act(() =>
    root.stores.safety.setState({
      status: "partial",
      records: { occ_fetch: decided.occ_fetch },
    }),
  );
  expect(p.labels("review"), "PARTIAL_PAGE_KEEPS_THE_COMPLETE_HISTORY").toEqual([]);
  expect(p.labels("cleared")).toEqual(["Web fetch"]);
});

test("an open exposure in an ended epoch is not recording: it can never be confirmed, so the chat is restricted", () => {
  evidence({
    records: { occ_fetch: occurrence("occ_fetch", { exposure: "open" }) },
    projection: {
      unresolvedCount: 1,
      coverage: {
        detectorVersion: 1,
        state: "complete",
        epochs: [{ ...epoch, endSequence: "8" }],
        exclusions: [],
      },
    },
  });
  const p = mount();
  expect(p.disc().getAttribute("aria-label"), "ENDED_EPOCH_IS_NOT_RECORDING").toBe(
    "Chat policy: restricted for this chat, 1 input to review",
  );
  p.open();
  expect(p.labels("blocked")).toEqual(["Web fetch"]);
  expect(p.q("[data-policy-action]")!.textContent, "A_BLOCKED_INPUT_OFFERS_NEW_CHAT").toBe(
    "New chat",
  );
});

test("before any complete read, each page of the first read is shown, so a disconnect mid-read keeps the newest evidence", () => {
  const first = {
    occ_fetch: occurrence("occ_fetch", {
      entry: { kind: "tool", toolUseId: "tool_a" },
    }),
  };
  act(() =>
    root.stores.safety.setState({
      supported: true,
      status: "partial",
      reason: null,
      identity: session,
      normal: false,
      revision: "9",
      records: first,
      capabilities: {
        ...SAFETY_READ_CAPABILITIES,
        review: true,
        readOnlyReason: null,
      },
      projection: projection({ unresolvedCount: 1 }),
    }),
  );
  const p = mount();
  p.open();
  expect(p.labels("review")).toEqual(["Web fetch"]);
  // Page two adds the fetch's verdict and a new input, then the socket drops before the last page.
  act(() =>
    root.stores.safety.setState({
      records: {
        ...first,
        verdict_1: verdict("occ_fetch"),
        occ_network: occurrence("occ_network", { source: "egress_connection" }),
      },
    }),
  );
  act(() =>
    root.stores.safety.setState({
      status: "unavailable",
      reason: "disconnected",
    }),
  );
  expect(p.labels("review"), "FIRST_READ_SHOWS_ITS_NEWEST_PAGE").toEqual(["Network input"]);
});

/** A host whose reviews answer per session, and whose commit can be held or lost. */
function sessionsRoot(
  handle: (
    path: string,
    body: { session?: typeof session; occurrenceId?: string },
  ) => Promise<void>,
) {
  root.dispose();
  root = createBrainUiRoot({
    storage: null,
    request: async (url, init) => {
      const path = new URL(String(url), "http://fixture.invalid").pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path, body });
      const reqSession = body?.session ?? session;
      if (path.endsWith("/safety/reviews/prepare"))
        return Response.json({
          version: 1,
          currentProjection: null,
          receipt: {
            version: 1,
            requestId: `req_${reqSession.sessionId}_${body.occurrenceId}`,
            operationId: null,
            session: reqSession,
            occurrenceId: body.occurrenceId,
            stage: "prepared",
            verdict: "unresolved",
            projection: null,
            reason: null,
          },
        });
      if (path.endsWith("/commit")) await handle(path, body);
      return Response.json({});
    },
  });
  root.authLock.state.setState({ phase: "active" } as never);
}
const sessionB = {
  sessionId: "scheria",
  historyOwnerId: "odysseus",
  historyGeneration: "1",
};
const buffers = {
  ithaca: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
  scheria: { messages: [], isStreaming: false, askUser: null, lastTouched: at },
};
function openChat(
  which: "ithaca" | "scheria",
  records: Record<string, SafetyRecord>,
  historyScopeKey = `${which}:1`,
) {
  const identity = which === "ithaca" ? session : sessionB;
  act(() => {
    root.stores.chat.setState({ activeSessionId: which, buffers });
    root.stores.safety.setState({
      supported: true,
      status: "ready",
      reason: null,
      identity,
      normal: false,
      revision: which === "ithaca" ? "7" : "3",
      historyScopeKey,
      records,
      capabilities: {
        ...SAFETY_READ_CAPABILITIES,
        review: true,
        readOnlyReason: null,
      },
      projection: projection({
        session: identity,
        evidenceRevision: which === "ithaca" ? "7" : "3",
        unresolvedCount: Object.keys(records).length,
        earliestUnresolvedId: Object.keys(records)[0]!,
      }),
    });
  });
}

test("a safety review settling after switching chats preserves session B's outcomes and retains session A's outcomes on return (#5142)", async () => {
  let releaseSessionA!: () => void;
  const holdSessionA = new Promise<void>((resolve) => {
    releaseSessionA = resolve;
  });
  sessionsRoot(async (_path, body) => {
    if (body.session?.sessionId === "ithaca") {
      await holdSessionA;
      throw new TypeError("Network connection lost in Ithaca");
    }
    throw new TypeError("Network connection lost in Scheria");
  });
  const sessionA = {
    occ_fetch: occurrence("occ_fetch", {
      entry: { kind: "tool", toolUseId: "tool_a" },
    }),
    occ_network: occurrence("occ_network", {
      source: "egress_connection",
      observedAt: at + 1000,
    }),
  };
  openChat("ithaca", sessionA);
  const p = mount();
  p.open();

  // Start a review in session A (commit held in flight).
  p.acceptRow("Web fetch");
  await flush();
  await flush();
  expect(requests.map((r) => r.path).at(-1)).toBe(
    "/api/sessions/ithaca/safety/reviews/req_ithaca_occ_fetch/commit",
  );

  // Switch to session B while session A's review is in flight, then record a
  // real outcome in session B on occ_scheria and on occ_fetch: the same
  // occurrence id as session A, and a distinct one.
  openChat("scheria", {
    occ_fetch: occurrence("occ_fetch", {
      turnId: "phaiakia",
      observedAt: at + 2000,
    }),
    occ_scheria: occurrence("occ_scheria", {
      turnId: "phaiakia",
      source: "chat_attachment",
      observedAt: at + 3000,
    }),
  });
  const text = (name: string) => {
    if (p.detail()) p.back();
    p.openRow(name);
    return p.detail()!.textContent;
  };
  p.acceptRow("Chat attachment");
  await flush();
  await flush();
  expect(text("Chat attachment"), "SESSION_B_OUTCOME_RECORDED").toContain("The result is unknown");

  // Session B's occ_fetch reports into session B's scope, not session A's stale scope.
  p.acceptRow("Web fetch");
  await flush();
  await flush();
  expect(text("Web fetch"), "SESSION_B_SAME_ID_OUTCOME_VISIBLE").toContain("The result is unknown");
  expect(text("Chat attachment"), "SESSION_B_OTHER_OUTCOME_PRESERVED").toContain(
    "The result is unknown",
  );

  // Release session A's held commit and verify session B's outcomes stay intact.
  releaseSessionA();
  await flush();
  await flush();
  expect(text("Chat attachment"), "SESSION_B_OUTCOME_INTACT_AFTER_A_SETTLES").toContain(
    "The result is unknown",
  );
  expect(text("Web fetch"), "SESSION_B_FETCH_OUTCOME_INTACT_AFTER_A_SETTLES").toContain(
    "The result is unknown",
  );

  // Switch back to session A: session A's outcome, recorded when its review
  // cancelled or settled, is still preserved for session A.
  openChat("ithaca", sessionA);
  expect(text("Web fetch"), "SESSION_A_OUTCOME_RETAINED_ON_RETURN").toContain(
    "the result is unknown",
  );
});

test("a review settling asynchronously after a history scope change does not overwrite the active scope's outcomes and retains its own scope's outcome on return (#5142)", async () => {
  let releaseScopeA!: () => void;
  const holdScopeA = new Promise<void>((resolve) => {
    releaseScopeA = resolve;
  });
  sessionsRoot(async (_path, body) => {
    if (body.occurrenceId === "occ_ithaca") await holdScopeA;
    throw new TypeError("Network connection lost");
  });
  const scopeA = { occ_ithaca: occurrence("occ_ithaca") };
  openChat("ithaca", scopeA, "ithaca:1");
  const p = mount();
  p.open();

  // Start commit on occ_ithaca in scope A and hold it in flight.
  p.acceptRow("Web fetch");
  await flush();
  await flush();

  // Switch to scope B (historyScopeKey changes; the chat, identity and
  // revision stay ready so scope A's unmounted busy reviewer stays alive).
  openChat(
    "ithaca",
    { occ_scheria: occurrence("occ_scheria", { source: "chat_attachment" }) },
    "ithaca:2",
  );
  p.acceptRow("Chat attachment");
  await flush();
  await flush();
  p.openRow("Chat attachment");
  expect(p.detail()!.textContent, "SCOPE_B_OUTCOME_RECORDED").toContain("The result is unknown");

  // Release scope A's in-flight commit: its reviewer settles into scope A's
  // report and must not overwrite scope B's outcome. Close and reopen the
  // panel, so the detail reads outcomes from the panel's state.
  releaseScopeA();
  await flush();
  await flush();
  p.open(); // close
  p.open(); // reopen
  p.openRow("Chat attachment");
  expect(p.detail()!.textContent, "SCOPE_B_OUTCOME_PRESERVED_WHEN_SCOPE_A_SETTLES").toContain(
    "The result is unknown",
  );
  expect(p.action("Accept"), "SCOPE_B_OFFERS_NO_SECOND_ACCEPT").toBeNull();

  // Switching back to scope A retains scope A's settled outcome.
  openChat("ithaca", scopeA, "ithaca:1");
  if (p.detail()) p.back();
  p.openRow("Web fetch");
  expect(p.detail()!.textContent, "SCOPE_A_OUTCOME_RETAINED_ON_RETURN").toContain(
    "The result is unknown",
  );
});

test("switching from session B to session A and back to session B while session A's review cancels preserves session B's outcomes (#5142)", async () => {
  let releaseSessionA!: () => void;
  const holdSessionA = new Promise<void>((resolve) => {
    releaseSessionA = resolve;
  });
  sessionsRoot(async (_path, body) => {
    if (body.session?.sessionId === "ithaca") await holdSessionA;
    throw new TypeError("Network connection lost");
  });
  const a = { occ_ithaca: occurrence("occ_ithaca") };
  const b = {
    occ_scheria: occurrence("occ_scheria", {
      turnId: "phaiakia",
      source: "chat_attachment",
    }),
  };
  openChat("scheria", b);
  const p = mount();
  p.open();
  p.acceptRow("Chat attachment");
  await flush();
  await flush();
  const text = (name: string) => {
    if (p.detail()) p.back();
    p.openRow(name);
    return p.detail()!.textContent;
  };
  expect(text("Chat attachment"), "SESSION_B_INITIAL_OUTCOME").toContain("The result is unknown");

  // Switch to session A, start a review, then switch back to session B
  // (cancelling session A's review into session A's scope as B becomes active).
  openChat("ithaca", a);
  p.acceptRow("Web fetch");
  await flush();
  await flush();
  openChat("scheria", b);
  releaseSessionA();
  await flush();
  await flush();

  expect(text("Chat attachment"), "SESSION_B_PRESERVED_AFTER_A_CANCEL_SETTLES").toContain(
    "The result is unknown",
  );
  openChat("ithaca", a);
  expect(text("Web fetch"), "SESSION_A_PRESERVED_ON_RETURN").toContain("the result is unknown");
});

test("without the host's Save rule a row's detail offers no rule, only Trusted sources, which opens Settings › Security (#4436, #5983)", async () => {
  const proxied = {
    occ_fetch: fromHost("occ_fetch", "ithaca.invalid", { source: "web_fetch" }),
  };
  for (const originRules of [false, true]) {
    evidence({
      records: proxied,
      projection: { unresolvedCount: 1 },
      originRules,
      recipientRules: originRules,
    });
    const p = mount();
    p.open();
    await flush();
    p.openRow("ithaca.invalid");
    expect(p.detail()!.textContent, "NO_IN_PLACE_RULE").not.toMatch(/Always allow|Also trust/);
    expect(p.actions().map((b) => b.textContent)).toEqual(["Accept", "Trusted sources"]);
    p.press(p.action("Trusted sources"));
    expect(
      [root.stores.ui.getState().settingsPanelOpen, root.stores.ui.getState().settingsTab],
      "TRUSTED_SOURCES_OPENS_SETTINGS_SECURITY",
    ).toEqual([true, "security"]);
    expect(p.detail(), "THE_PANEL_CLOSES").toBeNull();
    cleanup();
    act(() => root.stores.ui.setState({ settingsPanelOpen: false }));
  }
});

test("a step mark keeps its accepted state through a refresh's first page", () => {
  const call = {
    id: "tool_a",
    name: "WebFetch",
    inputJson: "{}",
    input: {},
    output: "notice",
    status: "complete" as const,
  };
  act(() =>
    root.stores.chat.setState({
      activeSessionId: "ithaca",
      buffers: {
        ithaca: {
          messages: [
            {
              id: "m1",
              turnId: "voyage",
              role: "assistant",
              content: "",
              isStreaming: false,
              timestamp: at,
              toolCalls: [call],
              parts: [{ kind: "tool", toolIndex: 0 }],
            },
          ] as never,
          isStreaming: false,
          askUser: null,
          lastTouched: at,
        },
      },
    }),
  );
  const decided = {
    occ_fetch: occurrence("occ_fetch", {
      entry: { kind: "tool", toolUseId: "tool_a" },
    }),
    verdict_1: {
      kind: "safe_decision",
      id: "verdict_1",
      sequence: "9",
      observedAt: at,
      turnId: "voyage",
      bindingId: "binding_1",
      occurrenceId: "occ_fetch",
      detailPruned: false,
      session,
      requestId: "req_ogygia",
      principalId: "odysseus",
      verdict: "safe",
      channel: "owner_history",
    } as SafetyRecord,
  };
  evidence({
    records: decided,
    projection: {
      unresolvedCount: 0,
      earliestUnresolvedId: null,
      restriction: "normal",
      reasons: [],
    },
  });
  const view = render(
    <BrainUiProvider root={root}>
      <ToolSafetyIndicator turnId="voyage" toolCalls={[call]} />
    </BrainUiProvider>,
  );
  const mark = () => view.container.querySelector("[data-safety-indicator] button")!;
  expect(mark().getAttribute("aria-label")).toBe("Input accepted by you · Opens chat policy");
  act(() =>
    root.stores.safety.setState({
      status: "partial",
      records: { occ_fetch: decided.occ_fetch },
    }),
  );
  expect(mark().getAttribute("aria-label"), "PARTIAL_PAGE_KEEPS_THE_MARK").toBe(
    "Input accepted by you · Opens chat policy",
  );
});

test("a step mark rendered and then discarded never becomes the held verdict (#5265)", async () => {
  const call = (id: string) => ({
    id,
    name: "WebFetch",
    inputJson: "{}",
    input: {},
    output: "notice",
    status: "complete" as const,
  });
  const decided = {
    occ_fetch: occurrence("occ_fetch", {
      entry: { kind: "tool", toolUseId: "tool_a" },
    }),
    verdict_1: {
      kind: "safe_decision",
      id: "verdict_1",
      sequence: "9",
      observedAt: at,
      turnId: "voyage",
      bindingId: "binding_1",
      occurrenceId: "occ_fetch",
      detailPruned: false,
      session,
      requestId: "req_ogygia",
      principalId: "odysseus",
      verdict: "safe",
      channel: "owner_history",
    } as SafetyRecord,
  };
  const open = occurrence("occ_cyclops", {
    entry: { kind: "tool", toolUseId: "tool_b" },
  });
  evidence({
    records: { ...decided, occ_cyclops: open },
    projection: { unresolvedCount: 1 },
  });
  const never = new Promise<never>(() => {});
  /** Suspends the render it is in, so React discards that render and keeps the committed one. */
  function Hold({ hold }: { hold: boolean }) {
    if (hold) use(never);
    return null;
  }
  type Show = (next: { calls: ReturnType<typeof call>[]; hold: boolean }) => void;
  function Step({ handle }: { handle: Ref<Show> }) {
    const [state, set] = useState({ calls: [call("tool_a")], hold: false });
    useImperativeHandle(handle, () => set, []);
    return (
      <>
        <ToolSafetyIndicator turnId="voyage" toolCalls={state.calls} />
        <Hold hold={state.hold} />
      </>
    );
  }
  const show = createRef<Show>();
  const view = render(
    <BrainUiProvider root={root}>
      <Suspense fallback={null}>
        <Step handle={show} />
      </Suspense>
    </BrainUiProvider>,
  );
  const mark = () => view.container.querySelector<HTMLElement>("[data-safety-indicator]")!;
  expect(mark().dataset.occurrences).toBe("occ_fetch");
  // A transition draws tool_b's step under a complete read, then suspends: the render is discarded.
  await act(async () =>
    startTransition(() => show.current!({ calls: [call("tool_b")], hold: true })),
  );
  expect(mark().dataset.occurrences).toBe("occ_fetch");
  // A refresh's first page: the committed step keeps its own complete read, not the discarded one.
  await act(async () =>
    root.stores.safety.setState({
      status: "partial",
      records: { occ_fetch: decided.occ_fetch },
    }),
  );
  expect(mark().dataset.occurrences, "DISCARDED_RENDER_IS_NOT_HELD").toBe("occ_fetch");
  expect(mark().querySelector("button")!.getAttribute("aria-label")).toBe(
    "Input accepted by you · Opens chat policy",
  );
});

test("a streamed flush that rebuilds a step's tool list renders its mark once, setting no state (#5265)", async () => {
  const call = {
    id: "tool_a",
    name: "WebFetch",
    inputJson: "{}",
    input: {},
    output: "notice",
    status: "complete" as const,
  };
  evidence({
    records: {
      occ_fetch: occurrence("occ_fetch", {
        entry: { kind: "tool", toolUseId: "tool_a" },
      }),
    },
    projection: { unresolvedCount: 1 },
  });
  type Flush = () => void;
  function Step({ handle }: { handle: Ref<Flush> }) {
    // Each flush hands the step a new array of the same calls, as a streamed transcript does.
    const [calls, set] = useState([call]);
    useImperativeHandle(handle, () => () => set([call]), []);
    return <ToolSafetyIndicator turnId="voyage" toolCalls={calls} />;
  }
  const flush = createRef<Flush>();
  const view = render(
    <BrainUiProvider root={root}>
      <Step handle={flush} />
    </BrainUiProvider>,
  );
  expect(view.container.querySelector("[data-safety-indicator]")).not.toBeNull();
  // The mark reads the auth epoch once per render of its body.
  const epoch = root.authLock.epoch;
  let renders = 0;
  root.authLock.epoch = () => {
    renders++;
    return epoch();
  };
  try {
    for (let i = 0; i < 10; i++) await act(async () => flush.current!());
    expect(renders, "ONE_RENDER_PER_FLUSH").toBe(10);
  } finally {
    root.authLock.epoch = epoch;
  }
});

// #5983: the overview, the host detail and the per-host accept.

const HARBOR = "harbor.ithaca.example";
const SIGNALS = "signals.pharos.example";

test("the reported case: 30 of 34 inputs never confirmed, one host 26 times — the band says it can't return to normal, offers New chat, and that host is one row", () => {
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 26; i++)
    records[`sig_${i}`] = fromHost(`sig_${i}`, SIGNALS, {
      exposure: "interrupted_unknown",
      port: i % 2 ? 443 : 8443,
      observedAt: at + i,
    });
  for (let i = 0; i < 2; i++) {
    records[`tide_${i}`] = fromHost(`tide_${i}`, "tides.ithaca.example", {
      exposure: "interrupted_unknown",
      observedAt: at - 100 - i,
    });
    records[`cel_${i}`] = fromHost(`cel_${i}`, "cellar.ithaca.example", {
      exposure: "interrupted_unknown",
      observedAt: at - 200 - i,
    });
  }
  for (let i = 0; i < 4; i++)
    records[`har_${i}`] = fromHost(`har_${i}`, HARBOR, {
      observedAt: at + 1000 + i,
    });
  evidence({ records, projection: { unresolvedCount: 34 } });
  const p = mount();
  p.open();
  const band = p.q("[data-policy-band]")!;
  expect(band.dataset.policyBand, "THE_CHAT_CANNOT_RETURN_TO_NORMAL").toBe("restricted");
  expect(band.querySelector("[data-policy-subtitle]")!.textContent).toBe(
    "30 inputs can't be cleared",
  );
  expect(p.q("[data-policy-action]")!.textContent, "THE_BAND_OFFERS_NEW_CHAT").toBe("New chat");
  expect(p.labels(), "ONE_ROW_PER_HOST").toEqual([
    HARBOR,
    SIGNALS,
    "tides.ithaca.example",
    "cellar.ithaca.example",
  ]);
  expect(p.row(SIGNALS)!.dataset.policyRow).toBe("blocked");
  expect(p.row(SIGNALS)!.querySelector("[data-policy-row-meta]")!.textContent).toMatch(
    /^26 times · last .* · not confirmed$/,
  );
  expect(p.q("[data-policy-total]")!.textContent).toBe("34total");
  p.press(p.q("[data-policy-action]"));
  expect(newChats, "NEW_CHAT_STARTS_A_CHAT").toBe(1);
  expect(p.q("[data-policy-panel]"), "AND_CLOSES_THE_PANEL").toBeNull();
});

test("one host on any scheme and port is one row; an input without verified provenance is never merged into a host's row", () => {
  evidence({
    records: {
      a: fromHost("a", HARBOR, { observedAt: at + 3 }),
      b: fromHost("b", "Harbor.Ithaca.Example", {
        scheme: "http",
        port: 8080,
        observedAt: at + 2,
      }),
      c: occurrence("c", {
        source: "egress_connection",
        provenance: {
          kind: "tunnel_authority",
          authority: { host: HARBOR, port: 22 },
          verifiedBy: "host_proxy",
        },
        observedAt: at + 1,
      }),
      // A fetch of the same page with no provenance the host verified, twice.
      d: occurrence("d", { source: "web_fetch", observedAt: at }),
      e: occurrence("e", { source: "web_fetch", observedAt: at - 1 }),
    },
    projection: { unresolvedCount: 5 },
  });
  const p = mount();
  p.open();
  expect(p.labels(), "GROUPED_BY_HOST").toEqual([HARBOR, "Web fetch"]);
  expect(p.row(HARBOR)!.querySelector("[data-policy-row-meta]")!.textContent).toMatch(
    /^3 times · last /,
  );
  // Inputs with no verified host group by source, detector and turn (#6025), never into a host.
  expect(
    p.rows().map((r) => r.querySelector("[data-policy-row-meta]")!.textContent!.split(" · ")[0]),
    "AN_UNVERIFIED_INPUT_IS_NEVER_A_HOSTS",
  ).toEqual(["3 times", "2 inputs"]);
});

test("counts cover every input, whatever the filter and the page; one filter at a time", () => {
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 25; i++)
    records[`h_${i}`] = fromHost(`h_${i}`, `isle-${String(i).padStart(2, "0")}.example`, {
      exposure: i < 3 ? "interrupted_unknown" : "finalized",
      observedAt: at + i,
    });
  evidence({ records, projection: { unresolvedCount: 25 } });
  const p = mount();
  p.open();
  const cells = () =>
    p
      .qa("[data-filter]")
      .map((b) => [b.dataset.filter, b.getAttribute("aria-label"), b.getAttribute("aria-pressed")]);
  const total = () => p.q("[data-policy-total]")!.textContent;
  expect(total()).toBe("25total");
  expect(cells()).toEqual([
    ["review", "22 to review", "false"],
    ["blocked", "3 blocked", "false"],
  ]);
  expect(p.rows(), "TWENTY_ROWS_A_PAGE").toHaveLength(20);
  expect(p.q("[data-policy-more]")!.textContent).toBe("Show 5 more hosts (5 left)");
  p.press(p.q('[data-filter="blocked"]'));
  expect(p.labels(), "THE_FILTER_SHOWS_ITS_ROWS").toEqual([
    "isle-02.example",
    "isle-01.example",
    "isle-00.example",
  ]);
  expect([total(), cells()], "COUNTS_COVER_EVERY_INPUT_UNDER_A_FILTER").toEqual([
    "25total",
    [
      ["review", "22 to review", "false"],
      ["blocked", "3 blocked", "true"],
    ],
  ]);
  expect(p.q("[data-policy-note]")!.textContent).toContain("Showing blocked only · 3 hosts");
  // One at a time: another filter replaces it; pressing the active one clears it.
  p.press(p.q('[data-filter="review"]'));
  expect(
    cells().map((c) => c[2]),
    "ONE_FILTER_AT_A_TIME",
  ).toEqual(["true", "false"]);
  expect(p.rows()).toHaveLength(20);
  p.press(p.q('[data-filter="review"]'));
  expect(cells().map((c) => c[2])).toEqual(["false", "false"]);
  p.press(p.q("[data-policy-more]"));
  expect(p.rows(), "SHOW_MORE_DRAWS_THE_REST").toHaveLength(25);
  expect(total()).toBe("25total");
});

test("a row's detail and Back: focus returns to the row and the filter is kept", () => {
  evidence({
    records: {
      a: fromHost("a", HARBOR, { observedAt: at + 2 }),
      b: fromHost("b", SIGNALS, {
        exposure: "interrupted_unknown",
        observedAt: at + 1,
      }),
    },
    projection: { unresolvedCount: 2 },
  });
  const p = mount();
  p.open();
  p.press(p.q('[data-filter="blocked"]'));
  p.openRow(SIGNALS);
  expect(p.q("[data-policy-detail-label]")!.textContent).toBe(SIGNALS);
  expect(document.activeElement, "THE_DETAIL_TAKES_FOCUS_ON_BACK").toBe(p.q("[data-policy-back]"));
  expect(p.detail()!.textContent).toContain("never confirmed as delivered");
  expect(
    p.actions().map((b) => b.textContent),
    "A_BLOCKED_HOST_OFFERS_NEW_CHAT",
  ).toEqual(["New chat", "Trusted sources"]);
  p.back();
  expect(document.activeElement, "BACK_RETURNS_FOCUS_TO_THE_ROW").toBe(p.rowButton(SIGNALS));
  expect(
    p.q('[data-filter="blocked"]')!.getAttribute("aria-pressed"),
    "BACK_RESTORES_THE_FILTER",
  ).toBe("true");
});

/** Two inputs from one host that offers the per-host accept. */
function harbor(extra: Record<string, SafetyRecord> = {}) {
  evidence({
    records: {
      har_old: fromHost("har_old", HARBOR, {
        scheme: "http",
        port: 80,
        observedAt: at,
      }),
      har_new: fromHost("har_new", HARBOR, { observedAt: at + 10 }),
      ...extra,
    },
    projection: { unresolvedCount: 2 + Object.keys(extra).length },
    hostReview: true,
  });
}

test("Accept N sends one per-host request naming exactly the inputs shown: one that arrives after is not in it and stays to review", async () => {
  harbor();
  const p = mount();
  p.open();
  p.openRow(HARBOR);
  expect(p.occurrences()).toEqual(["review", "review"]);
  // A third input from the host arrives after the detail was drawn.
  const state = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: {
        ...state.records,
        har_late: fromHost("har_late", HARBOR, { observedAt: at + 20 }),
      },
      projection: projection({ unresolvedCount: 3, evidenceRevision: "8" }),
      revision: "8",
    }),
  );
  expect(p.occurrences(), "THE_DETAIL_KEEPS_WHAT_IT_DREW").toEqual(["review", "review"]);
  const accept = p.action("Accept 2")!;
  expect(accept.getAttribute("aria-label")).toBe(`Accept 2 inputs from ${HARBOR}`);
  p.press(accept);
  await flush();
  await flush();
  const body = {
    version: 1,
    session,
    host: HARBOR,
    occurrenceIds: ["har_new", "har_old"],
    expectedEvidenceRevision: "8",
    verdict: "safe",
  };
  expect(requests, "ONE_PER_HOST_REQUEST_NAMING_THE_INPUTS_SHOWN").toEqual([
    { path: "/api/sessions/ithaca/safety/reviews/host/prepare", body },
    {
      path: "/api/sessions/ithaca/safety/reviews/host/req_harbor/commit",
      body,
    },
  ]);
  // The live verdicts land: the two leave review, the late one stays.
  const now = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: {
        ...now.records,
        v1: verdict("har_new", "req_harbor"),
        v2: verdict("har_old", "req_harbor"),
      },
      projection: projection({ unresolvedCount: 1, evidenceRevision: "9" }),
      revision: "9",
    }),
  );
  expect(p.detail(), "THE_DETAIL_CLOSES_AFTER_THE_ACCEPT").toBeNull();
  expect(p.row(HARBOR)!.dataset.policyRow, "THE_LATE_INPUT_STAYS_TO_REVIEW").toBe("review");
  expect(p.row(HARBOR)!.querySelector("[data-policy-row-meta]")!.textContent).toMatch(
    /^1 to review · 2 cleared · last /,
  );
});

test("Accept N is one decision: its inputs show accepting together, and an unknown result marks all of them unknown with Refresh, never accepted, never sent again", async () => {
  harbor();
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  commitLost = true;
  const p = mount();
  p.open();
  p.openRow(HARBOR);
  p.press(p.action("Accept 2"));
  await flush();
  await flush();
  expect(p.occurrences(), "ACCEPTING_TOGETHER").toEqual(["accepting", "accepting"]);
  expect(p.enabled(p.action("Accepting…"))).toBe(false);
  expect(p.q("[data-policy-view-status]")!.textContent).toBe("Accepting 2");
  release();
  await flush();
  await flush();
  expect(p.occurrences(), "AN_UNKNOWN_RESULT_MARKS_ALL_OF_THEM").toEqual(["unknown", "unknown"]);
  expect(p.detail()!.textContent).toContain("The host didn't confirm the accept.");
  expect(p.q("[data-chat-policy-live]")!.textContent, "NEVER_ANNOUNCED_AS_ACCEPTED").not.toContain(
    "Accepted",
  );
  const tick = root.stores.safety.getState().refreshTick;
  p.press(p.action("Refresh"));
  expect(root.stores.safety.getState().refreshTick, "REFRESH_READS_AGAIN").toBe(tick + 1);
  await flush();
  expect(
    requests.map((r) => r.path),
    "NEVER_SENT_AGAIN",
  ).toEqual([
    "/api/sessions/ithaca/safety/reviews/host/prepare",
    "/api/sessions/ithaca/safety/reviews/host/req_harbor/commit",
  ]);
});

test("a host that does not offer the per-host call gets no Accept N: each of its inputs is reviewed individually", async () => {
  evidence({
    records: {
      har_old: fromHost("har_old", HARBOR, { observedAt: at }),
      har_new: fromHost("har_new", HARBOR, { observedAt: at + 10 }),
    },
    projection: { unresolvedCount: 2 },
    hostReview: false,
  });
  const p = mount();
  p.open();
  p.openRow(HARBOR);
  expect(
    p.actions().map((b) => b.textContent),
    "NO_ACCEPT_N_WITHOUT_THE_OFFER",
  ).toEqual(["Accept", "Trusted sources"]);
  p.press(p.action("Accept"));
  await flush();
  await flush();
  expect(
    requests.map((r) => [r.path, (r.body as { occurrenceId?: string }).occurrenceId]),
    "ONE_INPUT_AT_A_TIME",
  ).toEqual([
    ["/api/sessions/ithaca/safety/reviews/prepare", "har_new"],
    ["/api/sessions/ithaca/safety/reviews/req_ogygia/commit", "har_new"],
  ]);
});

test("the live region says Accepted N from the host once, after a committed accept", async () => {
  harbor();
  const p = mount();
  p.open();
  const live = () => p.q("[data-chat-policy-live]")!.textContent;
  const said: string[] = [];
  const observer = new MutationObserver(() => {
    if (said.at(-1) !== live()) said.push(live()!);
  });
  observer.observe(p.q("[data-chat-policy-live]")!, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  p.openRow(HARBOR);
  p.press(p.action("Accept 2"));
  await flush();
  await flush();
  observer.disconnect();
  expect(said, "ANNOUNCES_THE_ACCEPT_ONCE").toEqual([`Accepted 2 from ${HARBOR}`]);
});

test("while disconnected the last read is dimmed with no row action, and it refreshes on reconnect without a button", () => {
  harbor({
    sig: fromHost("sig", SIGNALS, {
      exposure: "interrupted_unknown",
      observedAt: at - 5,
    }),
  });
  const p = mount();
  p.open();
  const live = root.stores.safety.getState();
  act(() => root.stores.safety.getState().disconnected());
  expect(p.q("[data-policy-band]")!.dataset.policyBand).toBe("unknown");
  expect(p.q("[data-policy-band] h2")!.textContent).toBe("Offline");
  expect(p.q("[data-policy-action]"), "NO_BAND_ACTION_OFFLINE").toBeNull();
  expect(p.labels(), "THE_LAST_READ_STAYS").toEqual([HARBOR, SIGNALS]);
  expect(
    p.rows().map((r) => [r.hasAttribute("data-dimmed"), r.querySelectorAll("button").length]),
    "DIMMED_AND_NO_ROW_ACTION",
  ).toEqual([
    [true, 0],
    [true, 0],
  ]);
  expect(p.qa("[data-filter]").every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
  act(() =>
    root.stores.safety.setState({
      status: "ready",
      reason: null,
      capabilities: live.capabilities,
      projection: live.projection,
      records: live.records,
    }),
  );
  expect(
    p.rows().map((r) => r.querySelectorAll("button").length),
    "REFRESHES_ON_RECONNECT",
  ).toEqual([1, 1]);
});

test("a detail open while disconnected is read-only", () => {
  harbor();
  const p = mount();
  p.open();
  p.openRow(HARBOR);
  act(() => root.stores.safety.getState().disconnected());
  expect(p.actions(), "NO_ACTION_OFFLINE").toEqual([]);
  expect(p.detail()!.textContent).toContain("unavailable while disconnected");
});

test("a first read draws placeholder rows, never Nothing to review or the normal band", () => {
  act(() =>
    root.stores.safety.setState({
      supported: true,
      status: "loading",
      reason: null,
      identity: session,
      normal: false,
      records: {},
      projection: null,
      capabilities: {
        ...SAFETY_READ_CAPABILITIES,
        review: true,
        readOnlyReason: null,
      },
    }),
  );
  const p = mount();
  p.open();
  expect(p.q("[data-policy-band]")!.dataset.policyBand, "NEVER_THE_NORMAL_BAND").toBe("unknown");
  expect(p.qa('[data-policy-row="placeholder"]'), "PLACEHOLDER_ROWS").toHaveLength(2);
  expect(p.view.container.textContent, "NEVER_NOTHING_TO_REVIEW").not.toMatch(
    /Nothing to review|No untrusted input|No inputs yet/,
  );
});

test("a step mark with one host opens its detail with the occurrence focused; Back returns focus to the row", () => {
  harbor({
    other: occurrence("other", {
      source: "chat_attachment",
      observedAt: at - 50,
    }),
  });
  const p = mount();
  act(() => control.openAt(["har_old"]));
  expect(p.q("[data-policy-detail-label]")!.textContent, "OPENS_THE_HOSTS_DETAIL").toBe(HARBOR);
  const highlighted = p.qa("[data-occurrence][data-highlighted]");
  expect(highlighted, "THE_OCCURRENCE_IS_HIGHLIGHTED").toHaveLength(1);
  expect(document.activeElement, "AND_FOCUSED").toBe(highlighted[0]);
  p.back();
  expect(document.activeElement, "BACK_RETURNS_FOCUS_TO_THE_ROW").toBe(p.rowButton(HARBOR));
});

test("a step mark with several rows opens the overview with those rows highlighted and focus on the first", () => {
  harbor({
    other: occurrence("other", {
      source: "chat_attachment",
      observedAt: at - 50,
    }),
    third: occurrence("third", {
      source: "github_result",
      observedAt: at - 60,
    }),
  });
  const p = mount();
  act(() => control.openAt(["har_old", "third"]));
  expect(p.detail(), "STAYS_ON_THE_OVERVIEW").toBeNull();
  expect(
    p
      .rows()
      .filter((r) => r.hasAttribute("data-highlighted"))
      .map((r) => r.textContent),
    "THOSE_ROWS_ARE_HIGHLIGHTED",
  ).toEqual([expect.stringContaining(HARBOR), expect.stringContaining("GitHub result")]);
  expect(document.activeElement, "FOCUS_ON_THE_FIRST").toBe(p.rowButton(HARBOR));
});

const COVERAGE =
  "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered" as const;
function receipt(observedAt: number, chatUsd: number | null): TurnBudgetReceipt {
  return {
    listPriceCostUsd: 4,
    tokens: 1200,
    observedAt,
    coverage: COVERAGE,
    scopes: [
      {
        scope: "turn",
        costUsd: 4,
        tokens: 1200,
        unknownRuns: 0,
        warnUsd: 100,
        blockUsd: 200,
        blockTokens: 0,
        warning: false,
        blocked: false,
      },
      {
        scope: "session",
        costUsd: chatUsd,
        tokens: null,
        unknownRuns: 1,
        warnUsd: 2000,
        blockUsd: 4000,
        blockTokens: 0,
        warning: false,
        blocked: false,
      },
      {
        scope: "day",
        costUsd: 2500,
        tokens: 9000,
        unknownRuns: 0,
        warnUsd: 2000,
        blockUsd: 4000,
        blockTokens: 0,
        warning: true,
        blocked: false,
        resetAt: at + 86400000,
      },
    ],
  };
}
const journal = (budget: TurnBudgetReceipt) => ({
  state: "recorded",
  changedFiles: null,
  steeringFiles: null,
  costUsd: null,
  costIsEstimate: null,
  profile: null,
  actor: null,
  model: null,
  policyHash: null,
  sharedAttribution: false,
  observedAt: null,
  budget,
});

test("the spend summary shows the latest receipt's three scopes with its time; an unpriced scope and a chat without a receipt read not reported, never $0", () => {
  evidence();
  const figures = (p: ReturnType<typeof mount>) =>
    p
      .qa("[data-spend-figure]")
      .map((f) => [
        f.dataset.spendFigure,
        f.querySelector("[data-spend-value]")!.textContent,
        f.querySelector("[data-spend-caption]")!.textContent,
      ]);
  const none = mount();
  none.open();
  expect(figures(none), "NO_RECEIPT_IS_NOT_REPORTED").toEqual([
    ["turn", "—", "turn · not reported"],
    ["chat", "—", "chat · not reported"],
    ["today", "—", "today · not reported"],
  ]);
  expect(none.q("[data-policy-as-of]")).toBeNull();
  cleanup();
  const latest = at + 60_000;
  act(() =>
    root.stores.chat.setState({
      buffers: {
        ithaca: {
          messages: [],
          isStreaming: false,
          askUser: null,
          lastTouched: at,
          journals: {
            older: journal(receipt(at, 10)),
            newer: journal(receipt(latest, null)),
          },
        } as never,
      },
    }),
  );
  const p = mount();
  p.open();
  expect(figures(p), "THE_LATEST_RECEIPT_WITH_NULL_AS_NOT_REPORTED").toEqual([
    ["turn", "$4", "turn · of $200"],
    ["chat", "—", "chat · not reported"],
    ["today", "$2.5k", "today · warned at $2k"],
  ]);
  expect(p.q("[data-policy-as-of]")!.textContent, "LABELLED_WITH_ITS_TIME").toBe(
    ` · as of ${timeOfDay(latest)}`,
  );
  expect(p.q("[data-policy-spend-note]")!.textContent, "SAYS_WHAT_IS_UNMETERED").toBe(
    "Other provider and tool spend is not metered.",
  );
  expect(p.q("[data-policy-spend]")!.textContent).not.toContain("$0");
});

test("Governed · Limits opens the chat's profile and limits, where Governed or Strict can still be changed", () => {
  evidence();
  const chosen: string[] = [];
  const p = mount({
    chat: {
      profile: "governed",
      limits: [{ name: "Turn cost", value: "$200" }],
      onProfile: (profile) => chosen.push(profile),
    },
    refresh() {},
  });
  p.open();
  expect(p.q('[data-policy-overview] input[type="radio"]'), "NOT_IN_THE_OVERVIEW").toBeNull();
  const link = p.qa("[data-policy-spend] button").find((b) => b.textContent?.includes("Limits"))!;
  expect(link.textContent).toBe("Governed · Limits");
  p.press(link);
  const view = p.q("[data-policy-limits-view]")!;
  expect(view.textContent).toContain("Limits for this chat");
  const strict = [...view.querySelectorAll<HTMLInputElement>('input[type="radio"]')].find(
    (r) => r.value === "strict",
  )!;
  act(() => {
    fireEvent.click(strict);
  });
  expect(chosen, "STRICT_CAN_BE_CHOSEN").toEqual(["strict"]);
});

test("the band's tooltip holds the restriction lines plus Strict, and Exact rules opens the long-form text", () => {
  evidence();
  const p = mount({ chat: { profile: "strict", limits: null }, refresh() {} });
  p.open();
  const lines = p.qa("[data-policy-tip] li").map((l) => l.textContent);
  expect(lines, "RESTRICTION_LINES_AND_STRICT").toEqual([
    "Pushes, GitHub writes and sends ask you first. In a voice turn they're refused",
    "Skill, instruction and memory edits are flagged",
    "Web only to sites this chat already used, or that you allow",
    "Strict mode: the brain is read-only, and edits go through server tools",
  ]);
  const exact = p
    .qa("[data-policy-tip] button")
    .find((b) => b.textContent?.includes("Exact rules"))!;
  p.press(exact);
  expect(p.q("[data-policy-exact-rules]")!.textContent).toContain(
    "Recognised outward actions (visible git pushes",
  );
});

test("Review in the band opens the first row to review", () => {
  evidence({ projection: { unresolvedCount: 2 } });
  const p = mount();
  p.open();
  expect(p.q("[data-policy-action]")!.textContent).toBe("Review");
  p.press(p.q("[data-policy-action]"));
  expect(p.q("[data-policy-detail-label]")!.textContent).toBe("Network input");
});

// #5987: rules from the panel: the rule screen, receipts and Undo.

/** Two inputs to review and one never confirmed, from one host that offers "Save rule". */
function harborRules(patch: Parameters<typeof evidence>[0] = {}) {
  evidence({
    records: {
      har_old: fromHost("har_old", HARBOR, { scheme: "http", port: 80, observedAt: at }),
      har_new: fromHost("har_new", HARBOR, { observedAt: at + 10 }),
      har_lost: fromHost("har_lost", HARBOR, {
        exposure: "interrupted_unknown",
        observedAt: at - 10,
      }),
    },
    projection: { unresolvedCount: 3 },
    hostReview: true,
    originRules: true,
    recipientRules: true,
    hostRules: true,
    hostFutureRules: true,
    ...patch,
  });
}
const savedStatus = (ids: string[], stage: string, currentRule = "present") => ({
  version: 1,
  requestId: "req_rule",
  session,
  host: HARBOR,
  occurrenceIds: ids,
  stage,
  rule: ruleReceipt("committed", "proved", currentRule),
  verdict: null,
  currentProjection: projection(),
});
const rulePrepares = () =>
  requests
    .filter((r) => r.path.endsWith("/future/host/prepare"))
    .map((r) => r.body as SafetyHostFuturePrepare);
async function openRule(p: ReturnType<typeof mount>) {
  p.open();
  p.openRow(HARBOR);
  p.press(p.action("Always allow…"));
  await flush();
  await flush();
}
const ruleScreen = (p: ReturnType<typeof mount>) => p.q("[data-policy-rule]");
const will = (p: ReturnType<typeof mount>) =>
  p
    .qa("[data-policy-rule] [data-will]")
    .map((l) => `${l.dataset.will}: ${l.lastElementChild?.textContent}`);
const save = (p: ReturnType<typeof mount>) =>
  [...ruleScreen(p)!.querySelectorAll<HTMLElement>("button, [role=button]")].at(-1)!;
const scopeOption = (p: ReturnType<typeof mount>, value: string) =>
  p.q(`[data-policy-rule] [role=radio][data-scope="${value}"]`)!;

test("Always allow… opens the kit's rule screen; its This will lines follow the prepared operation and name each scope in words", async () => {
  harborRules();
  const p = mount();
  await openRule(p);
  expect(ruleScreen(p), "THE_KIT_RULE_SCREEN").not.toBeNull();
  expect(scopeOption(p, "host").getAttribute("aria-checked"), "HOST_SCOPE_BY_DEFAULT").toBe("true");
  expect(scopeOption(p, "domain").getAttribute("aria-disabled"), "DOMAIN_NOT_YET").toBe("true");
  expect(rulePrepares().at(-1), "PREPARES_THE_INPUTS_THE_DETAIL_DREW").toEqual({
    version: 1,
    session,
    host: HARBOR,
    ruleOccurrenceId: "har_new",
    occurrenceIds: ["har_new", "har_old"],
    expectedEvidenceRevision: "7",
    verdict: "safe",
    future: { incomingContent: true, recipientWhileRestricted: false, scope: "host" },
  });
  expect(will(p), "HOST_SCOPE_IN_WORDS").toEqual([
    "will: Accept 2 inputs in this chat",
    `will: Trust ${HARBOR} in every future chat: web addresses over http and https, and opaque tunnels, on any port`,
    "will-not: Not clear the 1 here: it was never confirmed, so it stays blocked",
    "will-not: Not lift this chat's restriction",
  ]);
  act(() => {
    fireEvent.click(scopeOption(p, "exact"));
  });
  await flush();
  await flush();
  expect(rulePrepares().at(-1)!.future, "THE_EXACT_ADDRESS_SENDS_NO_SCOPE").toEqual({
    incomingContent: true,
    recipientWhileRestricted: false,
  });
  expect(will(p)[1], "EXACT_SCOPE_IN_WORDS").toBe(
    `will: Trust https://${HARBOR}:443 in every future chat: this exact address only`,
  );
  expect(p.view.container.textContent, "NO_POLICY_DIFF").not.toContain(RULE_DIFF);
});

test("Let restricted chats send to it is off on every open, warns and names the scope when on, and is absent without the capability", async () => {
  harborRules();
  const p = mount();
  await openRule(p);
  const sending = () =>
    p.qa("[data-policy-rule] [role=switch]").map((s) => s.getAttribute("aria-checked"));
  expect(sending(), "SENDING_OFF_WHEN_OPENED").toEqual(["true", "false"]);
  act(() => {
    fireEvent.click(p.qa("[data-policy-rule] [role=switch]")[1]!);
  });
  await flush();
  await flush();
  expect(rulePrepares().at(-1)!.future.recipientWhileRestricted).toBe(true);
  expect(p.q("[data-policy-rule-warning]")!.textContent).toContain(HARBOR);
  expect(save(p).textContent, "SAVE_NAMES_THE_SCOPE").toBe(`Save rule for ${HARBOR}`);
  p.back(); // to the host's detail
  p.press(p.action("Always allow…"));
  await flush();
  expect(sending(), "SENDING_OFF_ON_EVERY_OPEN").toEqual(["true", "false"]);
  cleanup();
  harborRules({ recipientRules: false });
  const without = mount();
  await openRule(without);
  expect(
    without.qa("[data-policy-rule] [role=switch]").map((s) => s.textContent),
    "NO_SENDING_SWITCH_WITHOUT_THE_CAPABILITY",
  ).toHaveLength(1);
});

test("a scope the host does not advertise cannot be selected or sent", async () => {
  harborRules({ hostRules: false });
  const p = mount();
  await openRule(p);
  expect(scopeOption(p, "host").getAttribute("aria-disabled"), "HOST_SCOPE_DISABLED").toBe("true");
  expect(scopeOption(p, "exact").getAttribute("aria-checked")).toBe("true");
  act(() => {
    fireEvent.click(scopeOption(p, "host"));
    fireEvent.click(scopeOption(p, "domain"));
  });
  await flush();
  expect(scopeOption(p, "exact").getAttribute("aria-checked"), "SELECTION_STAYS").toBe("true");
  expect(
    rulePrepares().map((b) => b.future.scope),
    "NEVER_SENDS_AN_UNADVERTISED_SCOPE",
  ).toEqual(rulePrepares().map(() => undefined));
});

// #5976: the domain scope, as the host reports it for the input.
const scopeReads = () => requests.filter((r) => r.path.endsWith("/future/host/scope"));
test("the domain option is the literal domain the host reports, tagged Broad; choosing it sends the scope, names the domain in words, warns and names it on Save", async () => {
  harborRules({ domainRules: true });
  // A domain no client could derive from the host's name: only the host's report can label it.
  domainReply = { domain: "pharos.example", reason: null };
  const p = mount();
  await openRule(p);
  await flush();
  expect(
    scopeReads().map((r) => r.body),
    "ASKS_THE_HOST_FOR_THIS_INPUT",
  ).toEqual([{ version: 1, session, ruleOccurrenceId: "har_new" }]);
  const domain = scopeOption(p, "domain");
  expect(domain.getAttribute("aria-disabled"), "DOMAIN_OFFERED").toBeNull();
  expect(domain.textContent, "LABEL_IS_THE_HOSTS_DOMAIN").toContain("pharos.example");
  expect(domain.textContent).toContain("Broad");
  expect(p.view.container.textContent, "CLIENT_COMPUTES_NO_DOMAIN").not.toContain(
    "*.ithaca.example",
  );
  act(() => {
    fireEvent.click(domain);
  });
  await flush();
  await flush();
  expect(rulePrepares().at(-1)!.future, "SENDS_THE_DOMAIN_SCOPE").toEqual({
    incomingContent: true,
    recipientWhileRestricted: false,
    scope: "domain",
  });
  expect(will(p)[1], "DOMAIN_SCOPE_IN_WORDS").toBe(
    "will: Trust pharos.example and every host under it in every future chat: web addresses over http and https, and opaque tunnels, on any port",
  );
  expect(p.q("[data-policy-rule-warning]")!.textContent, "GOLD_WARNING").toContain(
    "Covers pharos.example and every host under it",
  );
  expect(save(p).textContent, "SAVE_NAMES_THE_DOMAIN").toBe("Save rule for pharos.example");
});
for (const [reason, words] of [
  ["ip_literal", "an IP address has no domain"],
  ["single_label", "a single-label name has no domain"],
  ["public_suffix", "this name is a public suffix"],
] as const)
  test(`the domain option is drawn disabled with the host's reason: ${reason}`, async () => {
    harborRules({ domainRules: true });
    domainReply = { domain: null, reason };
    const p = mount();
    await openRule(p);
    await flush();
    const domain = scopeOption(p, "domain");
    expect(domain.getAttribute("aria-disabled"), "NO_DOMAIN_DISABLED").toBe("true");
    expect(domain.textContent, "NO_DOMAIN_SAYS_WHY").toContain(words);
    act(() => {
      fireEvent.click(domain);
    });
    await flush();
    expect(rulePrepares().map((b) => b.future.scope)).not.toContain("domain");
  });
test("a client talking to a host without the domain scope draws it disabled, never asks for it and never sends it", async () => {
  harborRules({ domainRules: false });
  const p = mount();
  await openRule(p);
  await flush();
  expect(scopeOption(p, "domain").getAttribute("aria-disabled"), "DOMAIN_NEEDS_THE_HOST").toBe(
    "true",
  );
  expect(scopeOption(p, "domain").textContent).toContain("needs host support");
  act(() => {
    fireEvent.click(scopeOption(p, "domain"));
  });
  await flush();
  expect(scopeReads(), "NO_SCOPE_READ").toEqual([]);
  expect(
    rulePrepares().map((b) => b.future.scope),
    "NEVER_SENDS_DOMAIN",
  ).not.toContain("domain");
});

test("saving from a host with inputs to accept ends with the rule's receipt and those inputs accepted, announced once", async () => {
  harborRules({
    records: {
      har_old: fromHost("har_old", HARBOR, { observedAt: at }),
      har_new: fromHost("har_new", HARBOR, { observedAt: at + 10 }),
    },
    projection: { unresolvedCount: 2 },
  });
  const p = mount();
  await openRule(p);
  hostRuleStatus = savedStatus(["har_new", "har_old"], "verdict_committed");
  p.press(save(p));
  await flush();
  await flush();
  expect(
    requests.filter((r) => r.path.endsWith("/future/host/commit")).map((r) => r.body),
    "COMMITS_THE_REVIEWED_BYTES_ONCE",
  ).toEqual([
    {
      version: 1,
      requestId: "req_rule",
      reviewId: "review_rule",
      reviewedBytesHash: "b".repeat(64),
    },
  ]);
  // The live verdicts land under the operation's request.
  const now = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: {
        ...now.records,
        v1: verdict("har_new", "req_rule"),
        v2: verdict("har_old", "req_rule"),
      },
      projection: projection({ unresolvedCount: 0 }),
      revision: "9",
    }),
  );
  await flush();
  expect(ruleScreen(p), "BACK_TO_THE_LIST").toBeNull();
  const row = p.row(HARBOR)!;
  expect([row.dataset.policyRow, row.querySelector("[data-policy-row-meta]")!.textContent]).toEqual(
    [
      "cleared",
      expect.stringMatching(/^2 times · last .* · accepted by you · trusted from now on$/),
    ],
  );
  expect(row.querySelector("button")!.textContent, "THE_RECEIPT_OFFERS_UNDO").toBe("Undo");
  expect(p.q('[data-filter="rules"]')!.getAttribute("aria-label")).toBe("1 rules");
  expect(p.q("[data-chat-policy-live]")!.textContent, "ANNOUNCES_RULE_SAVED").toBe("Rule saved");
});

test("saving from a blocked host ends with the rule's receipt and its inputs still blocked", async () => {
  harborRules({
    records: { har_lost: fromHost("har_lost", HARBOR, { exposure: "interrupted_unknown" }) },
    projection: { unresolvedCount: 1 },
  });
  hostRuleCommit = "rule_saved";
  const p = mount();
  p.open();
  p.openRow(HARBOR);
  expect(
    p.actions().map((b) => b.textContent),
    "A_BLOCKED_HOST_LEADS_WITH_THE_RULE",
  ).toEqual(["Always allow…", "New chat"]);
  p.press(p.action("Always allow…"));
  await flush();
  await flush();
  expect(rulePrepares().at(-1)!.occurrenceIds, "NOTHING_TO_ACCEPT").toEqual([]);
  expect(will(p)).toContain(
    "will-not: Not clear the 1 here: it was never confirmed, so it stays blocked",
  );
  hostRuleStatus = savedStatus([], "rule_saved");
  p.press(save(p));
  await flush();
  await flush();
  const row = p.row(HARBOR)!;
  expect([row.dataset.policyRow, row.querySelector("[data-policy-row-meta]")!.textContent]).toEqual(
    ["rule", expect.stringMatching(/ · not confirmed · trusted from now on$/)],
  );
  expect(p.labels("blocked"), "ITS_INPUT_STAYS_BLOCKED").toEqual([]);
  expect(root.stores.safety.getState().projection!.unresolvedCount).toBe(1);
});

test("an unconfirmed publication shows Rule not confirmed · Check, accepts nothing and is never sent again without a new review", async () => {
  harborRules();
  hostRuleCommit = "unknown";
  const p = mount();
  await openRule(p);
  p.press(save(p));
  await flush();
  await flush();
  expect(p.q("[data-policy-rule-unconfirmed]")!.textContent, "SAYS_NOTHING_WAS_ACCEPTED").toContain(
    "Nothing was accepted",
  );
  expect(save(p).hasAttribute("disabled"), "NO_SECOND_SAVE").toBe(true);
  p.press(save(p));
  await flush();
  expect(
    requests.filter((r) => r.path.endsWith("/future/host/commit")),
    "NEVER_SENT_AGAIN",
  ).toHaveLength(1);
  p.back();
  p.back();
  const row = p.row(HARBOR)!;
  expect([row.dataset.policyRow, row.textContent]).toEqual([
    "unconfirmed",
    expect.stringContaining("Rule not confirmed"),
  ]);
  // Check reads the stage again; it publishes nothing.
  hostRuleStatus = savedStatus(["har_new", "har_old"], "unknown");
  const reads = requests.filter((r) => r.path.endsWith("/future/host/status")).length;
  p.press(row.querySelector("button"));
  await flush();
  expect(
    requests.filter((r) => r.path.endsWith("/future/host/status")).length,
    "CHECK_READS_THE_STAGE",
  ).toBe(reads + 1);
  expect(p.row(HARBOR)!.dataset.policyRow).toBe("unconfirmed");
  hostRuleStatus = savedStatus(["har_new", "har_old"], "verdict_committed");
  p.press(p.row(HARBOR)!.querySelector("button"));
  await flush();
  // The host recorded the decision. The row says so once the evidence does.
  const { records } = root.stores.safety.getState();
  reread({
    records: {
      ...records,
      v1: verdict("har_new", "req_rule"),
      v2: verdict("har_old", "req_rule"),
    },
    projection: { unresolvedCount: 1 },
    revision: "8",
  });
  await flush();
  expect(p.row(HARBOR)!.textContent, "A_CONFIRMED_RULE_AFTER_CHECK").toContain(
    "trusted from now on",
  );
  expect(requests.filter((r) => r.path.endsWith("/future/host/commit"))).toHaveLength(1);
});

test("Undo removes the rule through the reviewed trust-settings flow; its inputs stay accepted and the row says how many", async () => {
  harborRules({
    records: {
      har_old: fromHost("har_old", HARBOR, { observedAt: at }),
      har_new: fromHost("har_new", HARBOR, { observedAt: at + 10 }),
      v1: verdict("har_new", "req_rule"),
      v2: verdict("har_old", "req_rule"),
    },
    projection: { unresolvedCount: 0, restriction: "normal", reasons: [] },
  });
  hostRuleStatus = savedStatus(["har_new", "har_old"], "verdict_committed");
  const p = mount();
  p.open();
  await flush();
  const before = root.stores.safety.getState().records;
  p.press(p.row(HARBOR)!.querySelector("button"));
  await flush();
  await flush();
  expect(
    requests.filter((r) => r.path.includes("/trust-settings")).map((r) => [r.path, r.body ?? null]),
    "PREPARE_THEN_COMMIT_THE_REMOVAL_OF_THAT_RULE",
  ).toEqual([
    ["/api/trust-settings", null],
    [
      "/api/trust-settings/prepare",
      {
        version: 1,
        change: { action: "remove", ruleId: "rule_harbor" },
        expectedTrustRevision: "4",
        expectedPolicyHash: "c".repeat(64),
      },
    ],
    [
      "/api/trust-settings/commit",
      {
        version: 1,
        requestId: "req_remove",
        reviewId: "review_remove",
        reviewedBytesHash: "d".repeat(64),
      },
    ],
  ]);
  const row = p.row(HARBOR)!;
  expect(row.querySelector("[data-policy-row-meta]")!.textContent, "SAYS_HOW_MANY_STAY").toBe(
    "Rule removed · 2 inputs stay accepted",
  );
  expect(row.dataset.policyRow, "NO_INPUT_CHANGES_STATE").toBe("cleared");
  expect(root.stores.safety.getState().records, "NO_UN_ACCEPT").toBe(before);
  expect(
    requests.some((r) => r.path.includes("/safety/reviews/") && r.path.endsWith("/commit")),
  ).toBe(false);
  expect(p.q("[data-chat-policy-live]")!.textContent, "ANNOUNCES_RULE_REMOVED").toBe(
    "Rule removed",
  );
});

test("an unconfirmed removal reads Rule not confirmed · Check", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR), v1: verdict("har_new", "req_rule") },
    projection: { unresolvedCount: 0 },
  });
  hostRuleStatus = savedStatus(["har_new"], "verdict_committed");
  removal = "unknown";
  const p = mount();
  p.open();
  await flush();
  p.press(p.row(HARBOR)!.querySelector("button"));
  await flush();
  await flush();
  expect([p.row(HARBOR)!.dataset.policyRow, p.row(HARBOR)!.textContent]).toEqual([
    "unconfirmed",
    expect.stringContaining("Rule not confirmed"),
  ]);
});

for (const [who, patch] of [
  ["a principal who is not the owner", { review: false, readOnlyReason: "owner_required" }],
  ["a host with reviews off", { review: false, readOnlyReason: "review_unavailable" }],
] as const)
  test(`the rule screen and Undo are absent for ${who}`, async () => {
    harborRules({
      records: { har_new: fromHost("har_new", HARBOR), v1: verdict("har_new", "req_rule") },
      projection: { unresolvedCount: 0 },
      ...patch,
    });
    hostRuleStatus = savedStatus(["har_new"], "verdict_committed");
    const p = mount();
    p.open();
    await flush();
    expect(p.row(HARBOR)!.querySelector("[data-policy-row-meta]")!.textContent).not.toContain(
      "trusted from now on",
    );
    expect(p.row(HARBOR)!.textContent, "NO_UNDO").not.toContain("Undo");
    p.openRow(HARBOR);
    expect(p.action("Always allow…"), "NO_RULE_SCREEN").toBeNull();
    expect(
      requests.filter((r) => r.path.endsWith("/future/host/status")),
      "NO_RULE_READ",
    ).toEqual([]);
  });

test("a host without Save rule, and a row that is not a host, get Trusted sources, never Always allow (#4436)", () => {
  harborRules({
    records: {
      har_new: fromHost("har_new", HARBOR),
      fetch: occurrence("fetch", { source: "web_fetch", observedAt: at - 50 }),
    },
    projection: { unresolvedCount: 2 },
    hostFutureRules: false,
  });
  const p = mount();
  p.open();
  p.openRow(HARBOR);
  expect(
    p.actions().map((b) => b.textContent),
    "NO_RULE_WITHOUT_THE_OFFER",
  ).toEqual(["Accept", "Trusted sources"]);
  cleanup();
  harborRules({
    records: {
      har_new: fromHost("har_new", HARBOR),
      fetch: occurrence("fetch", { source: "web_fetch", observedAt: at - 50 }),
    },
    projection: { unresolvedCount: 2 },
  });
  const q = mount();
  q.open();
  q.openRow("Web fetch");
  expect(
    q.actions().map((b) => b.textContent),
    "NOT_A_HOST_NO_RULE",
  ).toEqual(["Accept", "Trusted sources"]);
});

test("Back from the rule screen returns to the host's detail", async () => {
  harborRules();
  const p = mount();
  await openRule(p);
  p.back();
  expect(p.q("[data-policy-detail-label]")!.textContent).toBe(HARBOR);
  expect(document.activeElement).toBe(p.q("[data-policy-back]"));
});

test("a rule prepared for one history scope never reaches another (#5142)", async () => {
  harborRules();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = root.api.safetyHostFuturePrepare;
  root.api.safetyHostFuturePrepare = async (...args) => {
    await held;
    return request(...args);
  };
  try {
    const p = mount();
    await openRule(p);
    expect(will(p), "STILL_PREPARING").toEqual(["will: Preparing what this rule will do…"]);
    // Another history scope with the same host and inputs.
    act(() => root.stores.safety.setState({ historyScopeKey: "ithaca:2" }));
    release();
    await flush();
    await flush();
    p.openRow(HARBOR);
    p.press(p.action("Always allow…"));
    await flush();
    await flush();
    expect(
      requests.filter((r) => r.path.endsWith("/future/host/commit")),
      "NOTHING_COMMITTED_ACROSS_SCOPES",
    ).toEqual([]);
    expect(will(p)[0]).toBe("will: Accept 2 inputs in this chat");
  } finally {
    root.api.safetyHostFuturePrepare = request;
  }
});

test("review: a step mark's row beyond the first page is drawn, so Back from its detail returns focus to it", () => {
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 25; i++)
    records[`h_${i}`] = fromHost(`h_${i}`, `isle-${String(i).padStart(2, "0")}.example`, {
      observedAt: at + i,
    });
  evidence({ records, projection: { unresolvedCount: 25 } });
  const p = mount();
  act(() => control.openAt(["h_0"]));
  expect(p.q("[data-policy-detail-label]")!.textContent).toBe("isle-00.example");
  p.back();
  expect(document.activeElement, "BACK_FINDS_A_ROW_BEYOND_THE_FIRST_PAGE").toBe(
    p.rowButton("isle-00.example"),
  );
});

test("review: another step mark on the same host moves the highlight and focus to its own input, one that arrived later too", () => {
  harbor();
  const p = mount();
  act(() => control.openAt(["har_old"]));
  const focused = () => [
    p.qa("[data-occurrence][data-highlighted]").length,
    document.activeElement === p.q("[data-occurrence][data-highlighted]"),
  ];
  expect(focused()).toEqual([1, true]);
  const highlightedIndex = () =>
    p.qa("[data-occurrence]").findIndex((o) => o.hasAttribute("data-highlighted"));
  expect(highlightedIndex()).toBe(1);
  act(() => control.openAt(["har_new"]));
  expect(highlightedIndex()).toBe(0);
  expect(focused(), "FOCUS_FOLLOWS_THE_NEW_TARGET").toEqual([1, true]);
  // An input that arrives after the detail was drawn, then its own mark.
  const state = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: {
        ...state.records,
        har_late: fromHost("har_late", HARBOR, { observedAt: at + 20 }),
      },
      projection: projection({ unresolvedCount: 3, evidenceRevision: "8" }),
      revision: "8",
    }),
  );
  expect(p.occurrences()).toHaveLength(2);
  act(() => control.openAt(["har_late"]));
  expect(p.occurrences(), "A_TARGETED_INPUT_IS_DRAWN").toHaveLength(3);
  expect(highlightedIndex()).toBe(0);
  expect(focused(), "AND_FOCUSED").toEqual([1, true]);
  expect(p.action("Accept 3"), "AND_ACCEPTED_WITH_THE_REST").not.toBeNull();
});

test("review: the same step mark pressed again after Back opens its detail again, its input focused", () => {
  harbor();
  const p = mount();
  act(() => control.openAt(["har_old"]));
  p.back();
  expect(p.detail()).toBeNull();
  act(() => control.openAt(["har_old"]));
  expect(p.q("[data-policy-detail-label]")?.textContent, "THE_SAME_MARK_REOPENS_ITS_DETAIL").toBe(
    HARBOR,
  );
  expect(document.activeElement, "AND_FOCUSES_ITS_INPUT").toBe(
    p.q("[data-occurrence][data-highlighted]"),
  );
});

test("review: a scope changed while the first prepare is in flight is prepared once that one returns, and Save comes back", async () => {
  harborRules();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const request = root.api.safetyHostFuturePrepare;
  let calls = 0;
  root.api.safetyHostFuturePrepare = async (...args) => {
    if (calls++ === 0) await held;
    return request(...args);
  };
  try {
    const p = mount();
    await openRule(p);
    act(() => {
      fireEvent.click(scopeOption(p, "exact"));
    });
    release();
    for (let i = 0; i < 4; i++) await flush();
    expect(rulePrepares().at(-1)!.future.scope, "THE_SELECTED_SCOPE_IS_PREPARED").toBeUndefined();
    expect(save(p).hasAttribute("disabled"), "SAVE_COMES_BACK").toBe(false);
    expect(save(p).textContent).toBe("Save rule");
  } finally {
    root.api.safetyHostFuturePrepare = request;
  }
});

test("review: a rule read that started before Undo never brings the removed rule back", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR), v1: verdict("har_new", "req_rule") },
    projection: { unresolvedCount: 0 },
  });
  hostRuleStatus = savedStatus(["har_new"], "verdict_committed");
  const p = mount();
  p.open();
  await flush();
  // A focus read is answered before Undo and delivered after it. Every later
  // read finds the rule gone.
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = root.api.safetyHostFutureStatus;
  root.api.safetyHostFutureStatus = async (...args) => {
    const result = await read(...args);
    await held;
    return result;
  };
  try {
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    hostRuleStatus = savedStatus(["har_new"], "verdict_committed", "removed");
    p.press(p.row(HARBOR)!.querySelector("button"));
    await flush();
    await flush();
    expect(p.row(HARBOR)!.textContent).toContain("Rule removed");
    release();
    await flush();
    await flush();
    expect(p.row(HARBOR)!.textContent, "A_STALE_READ_NEVER_RESTORES_THE_RULE").toContain(
      "Rule removed",
    );
  } finally {
    root.api.safetyHostFutureStatus = read;
  }
});

test("review: the rules count and filter cover a host beyond the first page", async () => {
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 25; i++) {
    const id = `h_${i}`;
    records[id] = fromHost(id, `isle-${String(i).padStart(2, "0")}.example`, {
      observedAt: at + i,
    });
    records[`v_${i}`] = verdict(id, "req_rule");
  }
  evidence({
    records,
    projection: { unresolvedCount: 0 },
    hostReview: true,
    originRules: true,
    hostRules: true,
    hostFutureRules: true,
  });
  hostRuleStatus = (host: string) =>
    host === "isle-00.example"
      ? { ...savedStatus(["h_0"], "verdict_committed"), host: "isle-00.example" }
      : null;
  const p = mount();
  p.open();
  await flush();
  expect(p.labels()).not.toContain("isle-00.example");
  expect(p.q("[data-check-rules]")?.textContent).toContain("5 more hosts");
  p.press(p.q("[data-check-rules]"));
  await flush();
  expect(p.q("[data-check-rules]")).toBeNull();
  expect(p.q('[data-filter="rules"]')?.getAttribute("aria-label"), "COUNTED_BEYOND_THE_PAGE").toBe(
    "1 rules",
  );
  p.press(p.q('[data-filter="rules"]'));
  expect(p.labels(), "THE_FILTER_SHOWS_IT").toEqual(["isle-00.example"]);
});

test("review: under a restriction nothing accepted can lift, the rule screen says it does not lift it", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR) },
    projection: {
      unresolvedCount: 1,
      coverage: {
        detectorVersion: 1,
        state: "incomplete",
        epochs: [{ ...epoch, status: "incomplete", endSequence: "3", reason: "detector_lost" }],
        exclusions: [],
      },
    },
  });
  const p = mount();
  await openRule(p);
  expect(will(p), "SAYS_IT_DOES_NOT_LIFT_IT").toContain(
    "will-not: Not lift this chat's restriction",
  );
});

test("review: a focus read while Undo commits never discards the removal", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR), v1: verdict("har_new", "req_rule") },
    projection: { unresolvedCount: 0 },
  });
  hostRuleStatus = savedStatus(["har_new"], "verdict_committed");
  const p = mount();
  p.open();
  await flush();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const commit = root.api.trustCommit;
  root.api.trustCommit = async (...args) => {
    await held;
    return commit(...args);
  };
  try {
    p.press(p.row(HARBOR)!.querySelector("button"));
    await flush();
    await flush();
    // The rule is still present while the removal commits; a focus read sees it.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    release();
    await flush();
    await flush();
    expect(p.row(HARBOR)!.textContent, "THE_REMOVAL_IS_KEPT").toContain("Rule removed");
    expect(p.q("[data-chat-policy-live]")!.textContent, "AND_ANNOUNCED").toBe("Rule removed");
  } finally {
    root.api.trustCommit = commit;
  }
});

test("review: Undo counts the inputs the rule trusted at admission among those that stay accepted", async () => {
  harborRules({
    records: {
      har_new: fromHost("har_new", HARBOR),
      v1: verdict("har_new", "req_rule"),
      har_late: fromHost("har_late", HARBOR, {
        observedAt: at + 30,
        admission: {
          trusted: true,
          ruleId: "rule_harbor",
          policyHash: "a".repeat(64),
          trustRevision: "5",
          collectionRevision: "2",
        },
      }),
    },
    projection: { unresolvedCount: 0 },
  });
  hostRuleStatus = savedStatus(["har_new"], "verdict_committed");
  const p = mount();
  p.open();
  await flush();
  p.press(p.row(HARBOR)!.querySelector("button"));
  await flush();
  await flush();
  expect(p.row(HARBOR)!.querySelector("[data-policy-row-meta]")!.textContent, "BOTH_STAY").toBe(
    "Rule removed · 2 inputs stay accepted",
  );
});

test("review: a read begun before Save never hides the save's own Rule not confirmed", async () => {
  harborRules();
  hostRuleCommit = "lost";
  const p = mount();
  await openRule(p);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = root.api.safetyHostFutureStatus;
  root.api.safetyHostFutureStatus = async (...args) => {
    await held;
    return read(...args);
  };
  try {
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    p.press(save(p));
    await flush();
    await flush();
    release();
    await flush();
    await flush();
    p.back();
    p.back();
    expect(p.row(HARBOR)!.dataset.policyRow, "THE_SAVE_OUTCOME_STAYS").toBe("unconfirmed");
  } finally {
    root.api.safetyHostFutureStatus = read;
  }
});

test("review: a failed prepare is shown and can be prepared again", async () => {
  harborRules();
  const prepare = root.api.safetyHostFuturePrepare;
  let calls = 0;
  root.api.safetyHostFuturePrepare = async (...args) => {
    if (calls++ === 0) throw new TypeError("Network connection lost");
    return prepare(...args);
  };
  try {
    const p = mount();
    await openRule(p);
    expect(will(p), "THE_FAILURE_IS_SHOWN").toEqual([
      "will-not: Could not prepare this rule. Refresh evidence before trying again.",
    ]);
    expect(
      [save(p).textContent, save(p).hasAttribute("disabled")],
      "IT_CAN_BE_ASKED_AGAIN",
    ).toEqual(["Prepare again", false]);
    p.press(save(p));
    await flush();
    await flush();
    expect(save(p).textContent).toBe("Save rule");
    expect(will(p)[0]).toBe("will: Accept 2 inputs in this chat");
  } finally {
    root.api.safetyHostFuturePrepare = prepare;
  }
});

test("review: Undo on two hosts in a row announces Rule removed each time", async () => {
  const SIGNALS_RULE = "signals.pharos.example";
  harborRules({
    records: {
      har_new: fromHost("har_new", HARBOR),
      v1: verdict("har_new", "req_rule"),
      sig: fromHost("sig", SIGNALS_RULE, { observedAt: at - 5 }),
      v2: verdict("sig", "req_rule"),
    },
    projection: { unresolvedCount: 0 },
  });
  hostRuleStatus = (host: string) => ({
    ...savedStatus([host === HARBOR ? "har_new" : "sig"], "verdict_committed"),
    host,
  });
  const p = mount();
  p.open();
  await flush();
  const live = p.q("[data-chat-policy-live]")!;
  const said: string[] = [];
  // Each text the region is given, in order: one per record, not per callback.
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "characterData") said.push(record.target.textContent ?? "");
      for (const node of record.addedNodes) said.push(node.textContent ?? "");
    }
  });
  observer.observe(live, { childList: true, characterData: true, subtree: true });
  for (const host of [HARBOR, SIGNALS_RULE]) {
    p.press(p.row(host)!.querySelector("button"));
    for (let i = 0; i < 3; i++) await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  }
  observer.disconnect();
  expect(
    said.filter((text) => text === "Rule removed"),
    "EACH_REMOVAL_IS_A_CHANGE_THE_REGION_ANNOUNCES",
  ).toHaveLength(2);
});

// #6025: inputs that are not a host's, grouped by source, detector and turn.

/** A Gmail read recorded in `turnId`, `i` seconds in. */
const gmail = (id: string, turnId: string, i: number) =>
  occurrence(id, {
    source: "google_result",
    detector: "explicit_untrusted_input",
    turnId,
    observedAt: at + i * 1000,
  });
/** A transcript of four turns: `voyage` is the fourth. */
function transcript(calls: Record<string, unknown[]> = {}) {
  const turns = ["landfall", "cyclops", "aeolus", "voyage"];
  act(() =>
    root.stores.chat.setState({
      activeSessionId: "ithaca",
      buffers: {
        ithaca: {
          messages: turns.map((turnId, i) => ({
            id: `m${i}`,
            turnId,
            role: "assistant",
            content: "",
            isStreaming: false,
            timestamp: at,
            toolCalls: calls[turnId] ?? [],
            parts: (calls[turnId] ?? []).map((_, toolIndex) => ({ kind: "tool", toolIndex })),
          })) as never,
          isStreaming: false,
          askUser: null,
          lastTouched: at,
        },
      },
    }),
  );
}

test("23 Gmail inputs in one turn draw one row with count 23; the same inputs over two turns draw two rows", () => {
  transcript();
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 23; i++) records[`g_${i}`] = gmail(`g_${i}`, "voyage", i * 3);
  evidence({ records, projection: { unresolvedCount: 23 } });
  const p = mount();
  p.open();
  const meta = (r: HTMLElement) => r.querySelector("[data-policy-row-meta]")!.textContent;
  expect(p.labels(), "ONE_ROW_FOR_THE_TURN").toEqual(["Google content"]);
  const [count, turn, times, ...rest] = meta(p.rows()[0]!)!.split(" · ");
  expect([count, turn, rest], "COUNT_AND_TURN").toEqual(["23 inputs", "turn 4", []]);
  expect(
    times!.includes("–") && times!.endsWith(timeOfDay(at + 66_000)),
    `THE_TIMES_IT_SPANS: ${times}`,
  ).toBe(true);
  expect(p.q("[data-policy-total]")!.textContent, "COUNTS_COVER_EVERY_INPUT").toBe("23total");
  p.press(p.q('[data-filter="review"]'));
  expect(p.q("[data-policy-note]")!.textContent, "A_FILTER_COUNTS_THE_GROUP").toContain(
    "Showing to review only · 1 row",
  );
  cleanup();
  root.dispose();

  // The same 23 inputs, split over two turns.
  root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  root.authLock.state.setState({ phase: "active" } as never);
  transcript();
  const split: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 23; i++)
    split[`g_${i}`] = gmail(`g_${i}`, i < 10 ? "aeolus" : "voyage", i * 3);
  evidence({ records: split, projection: { unresolvedCount: 23 } });
  const q = mount();
  q.open();
  expect(q.labels(), "ONE_ROW_PER_TURN").toEqual(["Google content", "Google content"]);
  expect(
    q.rows().map((r) => meta(r)!.split(" · ").slice(0, 2)),
    "EACH_ROW_ITS_TURN",
  ).toEqual([
    ["13 inputs", "turn 4"],
    ["10 inputs", "turn 3"],
  ]);
});

test("one source in one turn by two detectors draws two rows", () => {
  evidence({
    records: {
      a: occurrence("a", { source: "workspace_read", detector: "tool_file_input" }),
      b: occurrence("b", { source: "workspace_read", detector: "tool_search_output" }),
      c: occurrence("c", { source: "workspace_read", detector: "tool_file_input" }),
    },
    projection: { unresolvedCount: 3 },
  });
  const p = mount();
  p.open();
  expect(p.labels().sort(), "ONE_ROW_PER_DETECTOR").toEqual([
    "Search result · files in a workspace",
    "Workspace read",
  ]);
});

/** Every source a search result can carry, in words. */
const SEARCH_WORDS: Record<string, string> = {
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

test("every search-output row and drill-in item names its source in words, never only Local search result", () => {
  const records: Record<string, SafetyRecord> = {};
  for (const [i, source] of Object.keys(SEARCH_WORDS).entries())
    for (const n of [0, 1])
      records[`s_${source}_${n}`] = occurrence(`s_${source}_${n}`, {
        source: source as never,
        detector: "tool_search_output",
        observedAt: at - i * 1000 - n,
      });
  evidence({ records, projection: { unresolvedCount: Object.keys(records).length } });
  const p = mount();
  p.open();
  expect(p.labels().sort(), "EACH_ROW_NAMES_ITS_SOURCE").toEqual(
    Object.values(SEARCH_WORDS)
      .map((words) => `Search result · ${words}`)
      .sort(),
  );
  for (const [source, words] of Object.entries(SEARCH_WORDS)) {
    p.openRow(`Search result · ${words}`);
    const items = p.qa("[data-occurrence-meta]").map((m) => m.textContent!.split(" · ")[0]);
    expect(items, `EACH_ITEM_NAMES_ITS_SOURCE: ${source}`).toEqual([words, words]);
    p.back();
  }
  expect(p.view.container.textContent, "NEVER_ONLY_LOCAL_SEARCH_RESULT").not.toContain(
    "Local search result",
  );
});

/** Two searches in one turn: their calls, and an input under each. */
function searches() {
  const grep = (id: string, pattern: string, path: string) => ({
    id,
    name: "Grep",
    inputJson: "{}",
    input: { pattern, path },
    output: "knowledge/ithaca.md",
    status: "complete" as const,
  });
  transcript({
    voyage: [
      grep("tool_g1", "suitors*", "knowledge/"),
      grep("tool_g2", "`raft` \u202Eevil", "journal/"),
    ],
  });
  evidence({
    records: {
      s1: occurrence("s1", {
        source: "workspace_read",
        detector: "tool_search_output",
        entry: { kind: "tool", toolUseId: "tool_g1" },
        observedAt: at,
      }),
      s2: occurrence("s2", {
        source: "workspace_read",
        detector: "tool_search_output",
        entry: { kind: "tool", toolUseId: "tool_g2" },
        observedAt: at + 1000,
      }),
    },
    projection: { unresolvedCount: 2 },
  });
}
const WORKSPACE_SEARCH = "Search result · files in a workspace";

test("the drill-in shows each input with its step label, as untrusted text, and Show in chat, and accepts one input on its own", async () => {
  searches();
  const p = mount();
  p.open();
  p.openRow(WORKSPACE_SEARCH);
  const items = p.qa("[data-occurrence]");
  expect(items, "EVERY_INPUT_OF_THE_GROUP").toHaveLength(2);
  const step = (item: HTMLElement) => item.querySelector("[data-occurrence-step]");
  expect(
    items.map((i) => step(i)?.querySelector("[data-occurrence-tool]")?.textContent),
    "THE_STEP_NAMES_ITS_TOOL",
  ).toEqual(["Grep", "Grep"]);
  // The call's argument is drawn by the kit's untrusted-text component, verbatim.
  const argument = (item: HTMLElement) =>
    step(item)?.querySelector("[data-untrusted-text] code")?.textContent;
  expect(items.map(argument), "THE_ARGUMENT_IS_UNTRUSTED_TEXT").toEqual([
    "`raft` \u202Eevil journal/",
    "suitors* knowledge/",
  ]);
  expect(
    items.map((i) => i.querySelector("bdi") !== null),
    "ISOLATED_FROM_THE_CHROME",
  ).toEqual([true, true]);
  // Show in chat, on each.
  p.press(items[1]!.querySelector('button[aria-label^="Show"]'));
  expect(shownInChat, "SHOW_IN_CHAT").toEqual(["s1"]);
  p.open();
  p.openRow(WORKSPACE_SEARCH);
  // No Accept for the whole group without the host's group offer.
  expect(
    p.actions().map((b) => b.textContent),
    "NO_ACCEPT_N_WITHOUT_THE_OFFER",
  ).toEqual(["Trusted sources"]);
  const accepts = () => p.qa("[data-occurrence-accept]");
  expect(accepts(), "EACH_INPUT_ITS_OWN_ACCEPT").toHaveLength(2);
  p.press(accepts()[1]!);
  await flush();
  await flush();
  expect(
    requests.filter((r) => r.path.endsWith("/safety/reviews/prepare")).map((r) => r.body),
    "ONE_INPUT_ON_ITS_OWN",
  ).toEqual([
    {
      version: 1,
      session,
      occurrenceId: "s1",
      expectedEvidenceRevision: "7",
      verdict: "safe",
    },
  ]);
  expect(
    requests.some((r) => r.path.includes("/safety/reviews/host")),
    "NEVER_A_HOST_CALL",
  ).toBe(false);
  expect(p.detail(), "THE_DETAIL_STAYS_OPEN_FOR_THE_OTHER").not.toBeNull();
  // Committed before the read carries it: accepted, with no second Accept, and
  // focus on the other input's Accept.
  expect(p.occurrences(), "ACCEPTED_ONCE_COMMITTED").toEqual(["review", "accepted"]);
  expect(accepts(), "NO_SECOND_ACCEPT").toHaveLength(1);
  expect(document.activeElement, "FOCUS_MOVES_TO_THE_NEXT_ACCEPT").toBe(accepts()[0]!);
});

test("a group with an input still arriving says why that input has no Accept, and the delivered one keeps its own", () => {
  transcript();
  evidence({
    records: {
      g_open: { ...gmail("g_open", "voyage", 2), exposure: "open" } as SafetyRecord,
      g_done: gmail("g_done", "voyage", 1),
    },
    projection: { unresolvedCount: 2 },
  });
  const p = mount();
  p.open();
  p.openRow("Google content");
  expect(p.occurrences(), "ONE_ARRIVING_ONE_TO_REVIEW").toEqual(["arriving", "review"]);
  expect(p.detail()!.textContent, "THE_ARRIVING_INPUT_SAYS_WHY").toContain(
    "Still arriving. You can accept it when delivery finishes.",
  );
  expect(
    p.qa('[data-occurrence="arriving"] [data-occurrence-accept]'),
    "NO_ACCEPT_WHILE_ARRIVING",
  ).toHaveLength(0);
  expect(
    p.qa('[data-occurrence="review"] [data-occurrence-accept]'),
    "THE_DELIVERED_INPUT_KEEPS_ITS_ACCEPT",
  ).toHaveLength(1);
});

test("Accept N for a turn's inputs of one source only where the host's offer lists the group kind and takes that many", () => {
  transcript();
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 3; i++) records[`g_${i}`] = gmail(`g_${i}`, "voyage", i);
  for (const [offer, why] of [
    [{}, "NO_ACCEPT_N_WITHOUT_A_HOST_OFFER"],
    [{ hostReview: true }, "NO_ACCEPT_N_FOR_A_HOST_ONLY_OFFER"],
    [{ hostReview: true, groupKinds: ["later_kind"] }, "NO_ACCEPT_N_FOR_AN_UNKNOWN_KIND"],
    [{ hostReview: true, groupKinds: ["source_turn"], maxInputs: 2 }, "NO_ACCEPT_N_PAST_THE_OFFER"],
  ] as const) {
    evidence({ records, projection: { unresolvedCount: 3 }, ...offer });
    const p = mount();
    p.open();
    p.openRow("Google content");
    expect(
      p.actions().map((b) => b.textContent),
      why,
    ).toEqual(["Trusted sources"]);
    expect(p.qa("[data-occurrence-accept]"), `${why}_EACH_INPUT_KEEPS_ITS_ACCEPT`).toHaveLength(3);
    cleanup();
  }
  expect(
    requests.some((r) => r.path.includes("/safety/reviews/group")),
    "NEVER_A_GROUP_CALL",
  ).toBe(false);
});

test("with the offer, Accept N sends the turn's inputs as one source_turn decision and the live region says so once", async () => {
  transcript();
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 3; i++) records[`g_${i}`] = gmail(`g_${i}`, "voyage", i);
  evidence({
    records,
    projection: { unresolvedCount: 3 },
    hostReview: true,
    groupKinds: ["source_turn"],
  });
  const p = mount();
  p.open();
  const live = () => p.q("[data-chat-policy-live]")!.textContent;
  const said: string[] = [];
  const observer = new MutationObserver(() => {
    if (said.at(-1) !== live()) said.push(live()!);
  });
  observer.observe(p.q("[data-chat-policy-live]")!, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  p.openRow("Google content");
  const accept = p.action("Accept 3");
  expect(accept, "ACCEPT_N_WITH_THE_OFFER").not.toBeNull();
  expect(accept!.getAttribute("aria-label")).toBe("Accept 3 Google content inputs from turn 4");
  expect(p.qa("[data-occurrence-accept]"), "EACH_INPUT_KEEPS_ITS_ACCEPT").toHaveLength(3);
  p.press(accept);
  await flush();
  await flush();
  observer.disconnect();
  const sent = requests.filter((r) => r.path.includes("/safety/reviews/"));
  expect(
    sent.map((r) => r.path),
    "ONE_DECISION_PREPARED_AND_COMMITTED",
  ).toEqual([
    "/api/sessions/ithaca/safety/reviews/group/prepare",
    "/api/sessions/ithaca/safety/reviews/group/req_turn/commit",
  ]);
  const body = sent[0]!.body as Record<string, unknown> & { occurrenceIds: string[] };
  expect(body, "THE_INPUTS_SHOWN_AS_ONE_SOURCE_TURN_GROUP").toEqual({
    version: 1,
    session,
    group: "source_turn",
    occurrenceIds: body.occurrenceIds,
    expectedEvidenceRevision: "7",
    verdict: "safe",
  });
  expect([...body.occurrenceIds].sort(), "EXACTLY_THE_INPUTS_SHOWN").toEqual(["g_0", "g_1", "g_2"]);
  expect(sent[1]!.body, "THE_COMMIT_SENDS_THE_SAME_BODY").toEqual(body);
  expect(said, "ANNOUNCES_THE_ACCEPT_ONCE").toEqual([
    "Accepted 3 Google content inputs from turn 4",
  ]);
});

test("after Accept N, an input that arrives later in the turn is accepted on its own, and other Accept buttons stay disabled while it is in flight", async () => {
  transcript();
  const first: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 3; i++) first[`g_${i}`] = gmail(`g_${i}`, "voyage", i);
  evidence({
    records: first,
    projection: { unresolvedCount: 3 },
    hostReview: true,
    groupKinds: ["source_turn"],
  });
  const p = mount();
  p.open();
  p.openRow("Google content");
  p.press(p.action("Accept 3"));
  await flush();
  await flush();
  // The read carries the decision, and two more inputs arrive in the turn.
  const later: Record<string, SafetyRecord> = { ...first };
  for (let i = 0; i < 3; i++) later[`verdict_g_${i}`] = verdict(`g_${i}`, "req_turn");
  later.g_3 = gmail("g_3", "voyage", 3);
  later.g_4 = gmail("g_4", "voyage", 4);
  act(() => root.stores.safety.setState({ records: later, revision: "8" }));
  if (!p.q("[data-policy-panel]")) p.open();
  if (p.detail()) p.back();
  p.openRow("Google content");
  let release!: () => void;
  holdPrepare = new Promise((resolve) => {
    release = resolve;
  });
  const accepts = () => p.qa("[data-occurrence-accept]");
  expect(accepts(), "EACH_NEW_INPUT_ITS_OWN_ACCEPT").toHaveLength(2);
  p.press(accepts()[0]!);
  await flush();
  expect(p.occurrences(), "ONE_IN_FLIGHT").toContain("accepting");
  expect(accepts(), "THE_OTHER_ACCEPT_STAYS_VISIBLE").toHaveLength(1);
  expect(accepts()[0]!.hasAttribute("disabled")).toBe(true);
  p.press(accepts()[0]!);
  release();
  await flush();
  await flush();
  expect(
    requests.filter((r) => r.path.endsWith("/safety/reviews/prepare")),
    "ONE_INPUT_REQUESTED",
  ).toHaveLength(1);
});

test("a group of one input names its step, as the transcript labels it", () => {
  transcript({
    voyage: [
      {
        id: "tool_g1",
        name: "Grep",
        inputJson: "{}",
        input: { pattern: "suitors*", path: "knowledge/" },
        output: "knowledge/ithaca.md",
        status: "complete",
      },
    ],
  });
  evidence({
    records: {
      s1: occurrence("s1", {
        source: "workspace_read",
        detector: "tool_search_output",
        entry: { kind: "tool", toolUseId: "tool_g1" },
      }),
    },
    projection: { unresolvedCount: 1 },
  });
  const p = mount();
  p.open();
  p.openRow("Search result · files in a workspace");
  const step = p.q("[data-occurrence-step]");
  expect(
    step?.querySelector("[data-occurrence-tool]")?.textContent,
    "THE_STEP_NAMES_ITS_TOOL",
  ).toBe("Grep");
  expect(
    step?.querySelector("[data-untrusted-text] code")?.textContent,
    "THE_STEP_NAMES_ITS_ARGUMENT",
  ).toBe("suitors* knowledge/");
});

test("a lost review response keeps the other input's Accept visible and disabled until refresh", async () => {
  searches();
  commitLost = true;
  const p = mount();
  p.open();
  p.openRow(WORKSPACE_SEARCH);
  p.press(p.qa("[data-occurrence-accept]")[0]!);
  await flush();
  await flush();
  expect(p.occurrences()).toEqual(["unknown", "review"]);
  expect(p.q('[data-occurrence="review"] [data-occurrence-accept]')?.hasAttribute("disabled")).toBe(
    true,
  );
  expect(p.enabled(p.action("Refresh"))).toBe(true);
});

test("focus waits for the read an input's accept asks for, then moves to the next input's Accept", async () => {
  searches();
  // As the safety client does: a refresh starts a read, which is loading until it completes.
  const off = root.stores.safety.subscribe((s, old) => {
    if (s.refreshTick !== old.refreshTick) root.stores.safety.setState({ status: "loading" });
  });
  try {
    const p = mount();
    p.open();
    p.openRow(WORKSPACE_SEARCH);
    const accepts = () => p.qa("[data-occurrence-accept]");
    p.press(accepts()[1]!);
    await flush();
    await flush();
    expect(root.stores.safety.getState().status, "THE_ACCEPT_ASKED_FOR_A_READ").toBe("loading");
    expect(accepts(), "ACCEPT_STAYS_VISIBLE_DURING_REFRESH").toHaveLength(1);
    expect(accepts()[0]!.hasAttribute("disabled")).toBe(true);
    act(() => root.stores.safety.setState({ status: "ready" }));
    expect(accepts(), "THE_OTHER_INPUT_KEEPS_ITS_ACCEPT").toHaveLength(1);
    expect(document.activeElement, "FOCUS_MOVES_TO_THE_NEXT_ACCEPT_AFTER_THE_READ").toBe(
      accepts()[0]!,
    );
  } finally {
    off();
  }
});

test("the band's Review opens the largest group to review, not the first row", () => {
  transcript();
  const records: Record<string, SafetyRecord> = {
    // The most recent row, with one input to review.
    lone: occurrence("lone", { source: "web_fetch", observedAt: at + 60_000 }),
  };
  for (let i = 0; i < 3; i++) records[`g_${i}`] = gmail(`g_${i}`, "voyage", i);
  evidence({ records, projection: { unresolvedCount: 4 } });
  const p = mount();
  p.open();
  expect(p.labels(), "THE_FIRST_ROW_IS_NOT_THE_LARGEST").toEqual(["Web fetch", "Google content"]);
  p.press(p.q("[data-policy-action]"));
  expect(p.q("[data-policy-detail-label]")!.textContent, "THE_LARGEST_GROUP").toBe(
    "Google content",
  );
  expect(p.occurrences()).toEqual(["review", "review", "review"]);
});

/** One immutable repository read to review, with its verified repository (#3615). */
function repositoryRead(repositoryFutureRules: boolean, reads = 1) {
  const read = (id: string, at: number) =>
    occurrence(id, {
      observedAt: at,
      source: "workspace_read",
      detector: "tool_file_input",
      entry: { kind: "tool", toolUseId: `tool_${id}` },
      provenance: {
        kind: "github_read",
        repository: {
          kind: "github_repository",
          host: "github.com",
          owner: "odysseus",
          repository: "ithaca",
          repositoryId: "101",
        },
        ownerId: "201",
        ref: "refs/heads/main",
        commit: "c".repeat(40),
        acquisitionId: "acquisition_1",
        contentHash: "d".repeat(64),
        immutable: true,
        verifiedBy: "managed_acquisition",
      },
      admission: { trusted: false, policyHash: null, trustRevision: "3" },
    });
  evidence({
    repositoryFutureRules,
    records: {
      occ_read: read("occ_read", at + 2000),
      ...(reads > 1 ? { occ_read_two: read("occ_read_two", at + 1000) } : {}),
    },
    projection: { unresolvedCount: reads, earliestUnresolvedId: "occ_read" },
  });
}
test("Trust this repository: a verified read's row saves an incoming-only rule for its repository and accepts only it", async () => {
  repositoryRead(true);
  const p = mount();
  p.open();
  p.openRow("Workspace read");
  const always = p.action("Always allow…");
  expect(always?.getAttribute("aria-label"), "REPOSITORY_ROW_OFFERS_ITS_REPOSITORY_RULE").toBe(
    "Always allow github.com/odysseus/ithaca…",
  );
  p.press(always);
  await flush();
  await flush();
  const prepares = requests.filter((r) => r.path.endsWith("/safety/reviews/future/prepare"));
  expect(prepares.at(-1)?.body, "PREPARES_ONE_INPUT_FOR_ITS_REPOSITORY").toEqual({
    version: 1,
    session,
    occurrenceId: "occ_read",
    expectedEvidenceRevision: "7",
    verdict: "safe",
    future: { incomingContent: true, recipientWhileRestricted: false, scope: "repository" },
  });
  expect(p.qa("[data-policy-rule] [role=switch]").length, "NO_RECIPIENT_SWITCH").toBe(1);
  expect(will(p), "REPOSITORY_RULE_IN_WORDS").toEqual([
    "will: Accept this input in this chat",
    "will: Trust github.com/odysseus/ithaca in every future chat: its immutable reads only, by its stable identity",
    "will-not: Not trust its worktrees, forks, pull requests or owner",
  ]);
  p.press(save(p));
  await flush();
  await flush();
  // The save is the repository's own: it never reads a host's rule status, and
  // its screen closes once committed.
  expect(
    requests.filter((r) => r.path.endsWith("/future/host/status")),
    "REPOSITORY_SAVE_NEVER_READS_A_HOST_RULE",
  ).toEqual([]);
  expect(ruleScreen(p), "COMMITTED_REPOSITORY_RULE_SCREEN_CLOSES").toBeNull();
  expect(
    requests.filter((r) => r.path.endsWith("/safety/reviews/future/commit")).map((r) => r.body),
    "SAVE_COMMITS_THE_REVIEWED_BYTES_ONCE",
  ).toEqual([
    {
      version: 1,
      requestId: "req_repo",
      reviewId: "review_repo",
      reviewedBytesHash: "e".repeat(64),
    },
  ]);
});

test("without the repository offer a verified read's row links to Trusted sources", () => {
  repositoryRead(false);
  const p = mount();
  p.open();
  p.openRow("Workspace read");
  expect(p.action("Always allow…"), "NO_REPOSITORY_RULE_WITHOUT_THE_OFFER").toBeNull();
  expect(p.action("Trusted sources")).not.toBeNull();
});

test("Trust this repository stays on a verified read grouped with another read of its turn", async () => {
  repositoryRead(true, 2);
  const p = mount();
  p.open();
  p.openRow("Workspace read");
  const always = p.action("Always allow…");
  expect(always?.getAttribute("aria-label"), "GROUPED_READ_KEEPS_ITS_REPOSITORY_RULE").toBe(
    "Always allow github.com/odysseus/ithaca…",
  );
  p.press(always);
  await flush();
  await flush();
  const prepares = requests.filter((r) => r.path.endsWith("/safety/reviews/future/prepare"));
  expect(prepares.at(-1)?.body).toMatchObject({ occurrenceId: "occ_read" });
});

function longPolicy(accepted: boolean, sameHost = false, size = 1000) {
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < size; i++) {
    const id = `island_${i}`;
    records[id] = fromHost(id, sameHost ? HARBOR : `island-${i}.example`, { observedAt: at + i });
    if (accepted) records[`v_${i}`] = verdict(id);
  }
  evidence({
    records,
    projection: { unresolvedCount: accepted ? 0 : size },
    hostFutureRules: true,
  });
  return records;
}

for (const accepted of [true, false]) {
  const state = accepted ? "accepted" : "to review";
  test(`late ${state} marks keep a bounded page on Back and across several targets`, async () => {
    longPolicy(accepted);
    const p = mount();
    act(() => control.openAt(["island_1"]));
    await flush();
    expect(p.q("[data-policy-total]")?.textContent).toBe("1000total");
    p.back();
    expect(document.activeElement).toBe(p.rowButton("island-1.example"));
    expect(p.rows().length, "BOUNDED_BACK").toBeLessThanOrEqual(20);
    act(() => control.openAt(["island_0", "island_480", "island_999"]));
    await flush();
    expect(document.activeElement).toBe(p.rowButton("island-999.example"));
    expect(p.labels()).toContain("island-0.example");
    expect(p.labels()).toContain("island-480.example");
    expect(p.rows().length, "BOUNDED_OVERVIEW").toBeLessThanOrEqual(20);
    p.press(p.q("[data-policy-more]"));
    expect(new Set(p.labels()).size).toBe(40);
    expect(p.q("[data-policy-more]")?.textContent).toContain("960 left");
    await flush();
  });

  test(`a late ${state} input inside one large host is focused without mounting its prefix`, async () => {
    longPolicy(accepted, true);
    const p = mount();
    act(() => control.openAt(["island_0"]));
    await flush();
    expect(document.activeElement).toBe(p.q("[data-occurrence][data-highlighted]"));
    expect(p.occurrences().length, "BOUNDED_DETAIL").toBeLessThanOrEqual(100);
    expect(p.action("Accept 100")).toBeNull();
    p.press(p.q("[data-more-inputs]"));
    expect(p.occurrences().length).toBeGreaterThan(100);
  });
}

const statusHosts = () =>
  requests
    .filter((r) => r.path.endsWith("/future/host/status"))
    .map((r) => (r.body as { host: string }).host);

async function focusPanel() {
  requests = [];
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
}

function delayRuleReads() {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = root.api.safetyHostFutureStatus;
  root.api.safetyHostFutureStatus = async (...args) => {
    const result = await read(...args);
    await barrier;
    return result;
  };
  return async () => {
    root.api.safetyHostFutureStatus = read;
    release();
    await flush();
  };
}

for (const move of [false, true]) {
  test(`late saved rule replaces a marked control after focus ${move ? "moves elsewhere" : "lands"}`, async () => {
    longPolicy(true, false, 45);
    hostRuleStatus = (host: string) => ({ ...savedStatus([], "rule_saved"), host });
    const finish = delayRuleReads();
    const p = mount();
    act(() => control.openAt(["island_0", "island_1"]));
    await flush();
    const initial = p.rowButton("island-1.example");
    expect(document.activeElement === initial).toBe(true);
    const elsewhere = p.q('[data-filter="cleared"]')!;
    if (move) act(() => elsewhere.focus());
    await finish();
    expect(initial?.isConnected).toBe(false);
    const receipt = p.row("island-1.example")!.querySelector("button");
    expect(receipt?.textContent).toBe("Undo");
    expect(document.activeElement === (move ? elsewhere : receipt), "KEEP_INTENDED_FOCUS").toBe(
      true,
    );
    expect(statusHosts()).toHaveLength(20);
  });
}

test("a delayed unconfirmed rule keeps focus on the next host through a verdict refresh", async () => {
  const records = longPolicy(false, false, 45);
  const p = mount();
  act(() => control.openAt(["island_1"]));
  await flush();
  p.press(p.action("Accept"));
  await flush();
  const next = { ...records, v: verdict("island_1") };
  evidence({ records: next, projection: { unresolvedCount: 44 }, hostFutureRules: true });
  await flush();
  expect(document.activeElement === p.rowButton("island-0.example")).toBe(true);
  act(() => root.stores.safety.getState().begin("refresh"));
  const finish = delayRuleReads();
  hostRuleStatus = (host: string) => ({ ...savedStatus([], "unknown"), host });
  evidence({ records: next, projection: { unresolvedCount: 44 }, hostFutureRules: true });
  await flush();
  const initial = p.rowButton("island-0.example");
  expect(document.activeElement === initial).toBe(true);
  await finish();
  expect(initial?.isConnected).toBe(false);
  const check = p.row("island-0.example")!.querySelector("button");
  expect(check?.textContent).toBe("Check");
  expect(document.activeElement === check, "KEEP_NEXT_HOST_FOCUS").toBe(true);
});

test("incomplete Rules counts never claim the chat is empty while a moved rule is unchecked", async () => {
  longPolicy(true, false, 25);
  let saved = "island-24.example";
  hostRuleStatus = (host: string) =>
    host === saved ? { ...savedStatus([], "rule_saved"), host } : null;
  const p = mount();
  p.open();
  await flush();
  const progress = () => p.q("[data-rule-progress]")?.textContent ?? "";
  const note = () => p.q("[data-policy-list]")?.textContent ?? "";
  expect(progress(), "INITIAL_COUNT_IS_PARTIAL").toContain("Rule count incomplete");
  p.press(p.q("[data-check-rules]"));
  await flush();
  expect(progress()).toBe("");
  p.press(p.q('[data-filter="rules"]'));
  await flush();
  saved = "island-0.example";
  await focusPanel();
  expect(statusHosts()).toEqual(["island-24.example"]);
  expect(p.labels()).toEqual([]);
  expect(note(), "NO_FALSE_EMPTY_STATE").not.toContain("in this chat");
  expect(note()).toContain("No rules found yet");
  expect(progress()).toContain("Rule count incomplete");
  expect(p.q("[data-check-rules]")?.textContent).toContain("24 left");
  requests = [];
  p.press(p.q("[data-check-rules]"));
  await flush();
  expect(statusHosts()).toHaveLength(20);
  expect(progress()).toContain("Rule count incomplete");
  const finish = delayRuleReads();
  requests = [];
  p.press(p.q("[data-check-rules]"));
  await flush();
  expect(statusHosts()).toHaveLength(4);
  expect(progress(), "PENDING_IS_NOT_COMPLETE").toContain("Rule count incomplete");
  expect(note()).toContain("No rules found yet");
  await finish();
  expect(p.labels()).toEqual([saved]);
  expect(progress()).toBe("");
  expect(p.q('[data-filter="rules"]')?.getAttribute("aria-label")).toBe("1 rules");
  saved = "";
  await focusPanel();
  for (let i = 0; i < 2; i++) {
    p.press(p.q("[data-check-rules]"));
    await flush();
  }
  expect(note(), "ALL_HOSTS_CHECKED").toContain("No rules in this chat");
});

test("a Rules refresh cannot read replacement pages as saved rules disappear", async () => {
  longPolicy(true, false, 80);
  hostRuleStatus = (host: string) => ({ ...savedStatus([], "rule_saved"), host });
  const p = mount();
  p.open();
  await flush();
  for (let i = 0; i < 3; i++) {
    requests = [];
    p.press(p.q("[data-check-rules]"));
    await flush();
    expect(statusHosts()).toHaveLength(20);
  }
  expect(p.q('[data-filter="rules"]')?.getAttribute("aria-label")).toBe("80 rules");
  p.press(p.q('[data-filter="rules"]'));
  await flush();
  hostRuleStatus = null;
  for (let remaining = 60; remaining >= 0; remaining -= 20) {
    const drawn = p.labels();
    await focusPanel();
    expect(statusHosts().length, "ONE_DRAWN_PAGE_PER_FOCUS").toBe(20);
    expect(statusHosts().sort()).toEqual(drawn.sort());
    expect(p.labels()).toHaveLength(Math.min(20, remaining));
  }
  // With no visible rules, every host is still reachable without leaving Rules.
  hostRuleStatus = (host: string) => ({ ...savedStatus([], "rule_saved"), host });
  await focusPanel();
  expect(statusHosts()).toHaveLength(0);
  p.press(p.q("[data-check-rules]"));
  await flush();
  expect(statusHosts().length, "NO_AUTOMATIC_REPLAY_OF_THE_EXPLICIT_BATCH").toBe(20);
  expect(p.labels().length).toBe(20);
});

test("a Rules refresh of the same history recovers the drawn host after begin", async () => {
  const records = longPolicy(true, false, 25);
  hostRuleStatus = (host: string) =>
    host === "island-24.example" ? { ...savedStatus([], "rule_saved"), host } : null;
  const p = mount();
  p.open();
  await flush();
  p.press(p.q('[data-filter="rules"]'));
  await flush();
  requests = [];
  act(() => root.stores.safety.getState().begin("refresh"));
  expect(statusHosts()).toHaveLength(0);
  evidence({ records, projection: { unresolvedCount: 0 }, hostFutureRules: true });
  await flush();
  expect(statusHosts(), "RECHECK_THE_HELD_RULES_PAGE").toEqual(["island-24.example"]);
  expect(p.labels()).toEqual(["island-24.example"]);
});

for (const trigger of ["reopen", "focus", "refresh"]) {
  test(`a Rules ${trigger} lets the owner recheck every off-page status in bounded batches`, async () => {
    const records = longPolicy(true, false, 25);
    const offPage = Array.from({ length: 5 }, (_, i) => `island-${i}.example`);
    hostRuleStatus = (host: string) => {
      const index = offPage.indexOf(host);
      if (index < 1) return null;
      return {
        ...savedStatus(
          [],
          index === 2 ? "unknown" : "rule_saved",
          index === 1 ? "removed" : "present",
        ),
        host,
      };
    };
    const p = mount();
    p.open();
    await flush();
    p.press(p.q("[data-check-rules]"));
    await flush();
    expect(p.q("[data-check-rules]")).toBeNull();
    expect(p.q('[data-filter="rules"]')?.getAttribute("aria-label")).toBe("3 rules");
    hostRuleStatus = (host: string) =>
      offPage.includes(host) ? { ...savedStatus([], "rule_saved"), host } : null;
    requests = [];
    if (trigger === "focus") await focusPanel();
    if (trigger === "reopen") {
      act(() => control.close());
      p.open();
    }
    if (trigger === "refresh") {
      act(() => root.stores.safety.getState().begin("refresh"));
      evidence({ records, projection: { unresolvedCount: 0 }, hostFutureRules: true });
    }
    await flush();
    expect(statusHosts().length).toBe(20);
    expect(p.q("[data-check-rules]")?.textContent ?? "", "RECHECK_ALL_OFF_PAGE_STATES").toContain(
      "5 more hosts",
    );
    requests = [];
    p.press(p.q("[data-check-rules]"));
    await flush();
    expect(statusHosts().sort()).toEqual(offPage.sort());
    expect(p.q('[data-filter="rules"]')?.getAttribute("aria-label")).toBe("5 rules");
    p.press(p.q('[data-filter="rules"]'));
    await flush();
    expect(p.labels().sort()).toEqual(offPage);
  });
}

test("a repeated multi-group mark takes focus away from an unrelated open detail", async () => {
  longPolicy(false, false, 45);
  const p = mount();
  const ids = ["island_0", "island_1"];
  act(() => control.openAt(ids));
  await flush();
  p.openRow("island-44.example");
  act(() => control.openAt(ids));
  expect(p.detail()).toBeNull();
  expect(document.activeElement === p.rowButton("island-1.example"), "MARK_SUPERSEDES_BACK").toBe(
    true,
  );
  await flush();
});

test("a late input's Accept mounts the next unresolved input outside the detail page", async () => {
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 120; i++) {
    const id = `sail_${i}`;
    records[id] = occurrence(id, { observedAt: at + i * 1000 });
  }
  evidence({ records, projection: { unresolvedCount: 120 } });
  const p = mount();
  act(() => control.openAt(["sail_1"]));
  p.press(p.q("[data-highlighted] [data-occurrence-accept]"));
  await flush();
  await flush();
  expect(p.occurrences()).toHaveLength(100);
  expect(document.activeElement?.hasAttribute("data-occurrence-accept")).toBe(true);
  p.press(
    document
      .activeElement!.closest("[data-occurrence]")!
      .querySelector('button[aria-label^="Show"]'),
  );
  expect(shownInChat, "FOLLOW_LOGICAL_INPUT_ORDER").toEqual(["sail_0"]);
});

test("rule reads on open and focus are limited to mounted hosts, including the late target", async () => {
  longPolicy(false);
  const p = mount();
  act(() => control.openAt(["island_1"]));
  await flush();
  expect(statusHosts().length, "BOUNDED_READS_ON_OPEN").toBeLessThanOrEqual(20);
  expect(statusHosts().sort()).toEqual(p.labels().sort());
  expect(statusHosts()).toContain("island-1.example");
  await focusPanel();
  expect(statusHosts().sort(), "ONLY_DRAWN_ON_FOCUS").toEqual(p.labels().sort());
});

test("accepting a late target reveals the following unresolved row beyond the page", async () => {
  const records = longPolicy(false);
  const p = mount();
  act(() => control.openAt(["island_1"]));
  await flush();
  p.press(p.action("Accept"));
  await flush();
  evidence({
    records: { ...records, v: verdict("island_1") },
    projection: { unresolvedCount: 999 },
  });
  expect(p.detail()).toBeNull();
  expect(document.activeElement, "NEXT_LATE_ROW").toBe(p.rowButton("island-0.example"));
  await flush();
  expect(p.rows().length).toBeLessThanOrEqual(20);
});

test("two UI roots address only their own policy panel and heading", async () => {
  evidence();
  const first = mount();
  const second = mount();
  first.open();
  second.open();
  await flush();
  const ids = [first, second]
    .map((p) => {
      const panel = p.q("[data-policy-panel]")!;
      const heading = p.q("[data-policy-band] h2")!;
      expect(p.disc().getAttribute("aria-controls")).toBe(panel.id);
      expect(panel.getAttribute("aria-labelledby")).toBe(heading.id);
      return [panel.id, heading.id];
    })
    .flat();
  expect(new Set(ids).size, "ROOT_LOCAL_PANEL_AND_TITLE").toBe(4);
});

const fetchCall = {
  id: "tool_a",
  name: "WebFetch",
  inputJson: "{}",
  input: {},
  output: "notice",
  status: "complete" as const,
};
function MarkScene({
  step,
  Sheet = ChatPolicySheet,
}: {
  step: boolean;
  Sheet?: typeof ChatPolicySheet;
}) {
  const controller = useChatPolicyController();
  return (
    <BrainUiProvider root={root}>
      <ChatPolicyProvider value={controller}>
        <ChatPolicyDisc
          Sheet={Sheet}
          controller={controller}
          phone={false}
          onNewChat={() => {}}
          canShow={() => true}
          onShow={() => {}}
        />
        {step && <ToolSafetyIndicator turnId="voyage" toolCalls={[fetchCall]} />}
      </ChatPolicyProvider>
    </BrainUiProvider>
  );
}
const stepInput = () => occurrence("occ_fetch", { entry: { kind: "tool", toolUseId: "tool_a" } });

test("a first-page step survives reconnect until its own page returns", () => {
  evidence({ records: { occ_fetch: stepInput() } });
  act(() => root.stores.safety.setState({ status: "partial" }));
  const view = render(<MarkScene step />);
  const mark = () => view.container.querySelector("[data-safety-indicator]");
  const original = mark();
  expect(original).not.toBeNull();
  act(() => root.stores.safety.getState().disconnected());
  act(() => root.stores.safety.getState().begin("return"));
  expect(mark() === original, "RECONNECT_KEEPS_FIRST_PAGE_MARK").toBe(true);
  act(() =>
    root.stores.safety.setState({
      status: "partial",
      projection: projection(),
      records: { second: occurrence("second") },
    }),
  );
  expect(mark() === original, "OTHER_PAGE_KEEPS_FIRST_PAGE_MARK").toBe(true);
  evidence({ records: { occ_fetch: stepInput(), decided: verdict("occ_fetch") } });
  expect(mark()?.getAttribute("data-unresolved")).toBe("false");
});

test("a step first revealed mid-refresh uses the same accepted evidence as its panel", async () => {
  evidence({ records: { occ_fetch: stepInput(), decided: verdict("occ_fetch") } });
  const view = render(<MarkScene step={false} />);
  act(() => root.stores.safety.getState().begin("refresh"));
  act(() =>
    root.stores.safety.setState({
      status: "partial",
      projection: projection(),
      records: { occ_fetch: stepInput() },
    }),
  );
  view.rerender(<MarkScene step />);
  const mark = view.container.querySelector("[data-safety-indicator] button")!;
  expect(mark?.getAttribute("aria-label"), "NEW_MARK_KEEPS_VERDICT").toBe(
    "Input accepted by you · Opens chat policy",
  );
  fireEvent.click(mark);
  await flush();
  expect(view.container.querySelector("[data-occurrence]")?.textContent).toContain(
    "accepted by you",
  );
});

test("a pruned input reads only its own rule status and verifies the returned identity", async () => {
  const options = {
    originRules: true,
    hostFutureRules: true,
    records: { expired: occurrence("expired", { detailPruned: true }), other: occurrence("other") },
  };
  evidence(options);
  const prepared = {
    version: 1,
    requestId: "req_rule",
    session,
    occurrenceId: "expired",
    stage: "prepared",
    rule: ruleReceipt("prepared", "not_published", "unknown"),
    verdict: null,
    currentProjection: projection(),
  };
  inputRuleStatus = prepared;
  const p = mount();
  p.open();
  p.openRow("Web fetch");
  await flush();
  expect(requests, "READ_BY_OCCURRENCE_ONLY").toEqual([
    {
      path: "/api/sessions/ithaca/safety/reviews/future/status",
      body: { version: 1, session, occurrenceId: "expired" },
    },
  ]);
  const statuses = () =>
    p.qa("[data-occurrence]").filter((o) => o.textContent?.includes("Future rule"));
  expect(statuses()).toHaveLength(1);
  expect(statuses()[0]?.textContent).toContain("Future rule prepared");
  inputRuleStatus = {
    ...prepared,
    stage: "verdict_committed",
    rule: ruleReceipt("committed", "proved", "removed"),
  };
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await flush();
  expect(statuses()[0]?.textContent).toContain("Future rule removed");
  inputRuleStatus = { ...prepared, session: { ...session, historyGeneration: "2" } };
  evidence({ ...options, revision: "9" });
  await flush();
  expect(statuses()[0]?.textContent).toContain("Future rule status unavailable");
  evidence({ ...options, review: false });
  expect(statuses()).toHaveLength(0);
});

for (const replacement of [{ historyOwnerId: "penelope" }, { historyGeneration: "2" }]) {
  test(`a different ${Object.keys(replacement)[0]} discards a rule selection on the same host`, async () => {
    harborRules();
    const p = mount();
    await openRule(p);
    expect(rulePrepares().at(-1)?.occurrenceIds).toEqual(["har_new", "har_old"]);
    const identity = { ...session, ...replacement };
    requests = [];
    act(() =>
      root.stores.safety.setState({
        identity,
        projection: projection({ session: identity, unresolvedCount: 1 }),
        records: { fresh: fromHost("fresh", HARBOR) },
      }),
    );
    await flush();
    await flush();
    expect(rulePrepares(), "NO_PREPARE_FROM_A_PREVIOUS_SELECTION").toEqual([]);
    expect(ruleScreen(p) === null, "DISCARD_THE_PREVIOUS_RULE_SCREEN").toBe(true);
    expect(p.labels()).toEqual([HARBOR]);
    p.openRow(HARBOR);
    p.press(p.action("Always allow…"));
    await flush();
    await flush();
    expect(rulePrepares().at(-1)).toMatchObject({
      session: identity,
      ruleOccurrenceId: "fresh",
      occurrenceIds: ["fresh"],
    });
  });

  test(
    "retained rows drop at the first page with a different " + Object.keys(replacement)[0],
    async () => {
      evidence({ records: { occ_fetch: stepInput() } });
      const view = render(<MarkScene step />);
      const mark = () => view.container.querySelector("[data-safety-indicator]");
      fireEvent.click(view.container.querySelector('button[aria-label^="Chat policy:"]')!);
      await flush();
      const rows = () =>
        [...view.container.querySelectorAll("[data-policy-row-label]")].map((e) => e.textContent);
      expect(rows()).toEqual(["Web fetch"]);
      act(() => root.stores.safety.getState().begin("return"));
      expect(mark()).not.toBeNull();
      const identity = { ...session, ...replacement };
      act(() =>
        root.stores.safety.setState({
          identity,
          status: "partial",
          projection: projection({ session: identity }),
          records: { new_input: fromHost("new_input", "ithaca.example") },
        }),
      );
      expect(rows(), "ONLY_REPLACEMENT_ROWS").toEqual(["ithaca.example"]);
      expect(mark()).toBeNull();
      act(() => root.stores.safety.getState().disconnected());
      expect(rows()).toEqual(["ithaca.example"]);
      expect(mark()).toBeNull();
    },
  );
}

test("a replacement history reusing an occurrence ID requires a fresh mark request", async () => {
  harborRules();
  const p = mount();
  act(() => control.openAt(["har_old"]));
  await flush();
  expect(p.detail()).not.toBeNull();
  act(() => root.stores.safety.getState().begin("return"));
  expect(p.detail()).not.toBeNull();
  const identity = { ...session, historyGeneration: "2" };
  act(() =>
    root.stores.safety.setState({
      identity,
      status: "ready",
      projection: projection({ session: identity, unresolvedCount: 1 }),
      records: { har_old: fromHost("har_old", HARBOR) },
    }),
  );
  expect(p.detail() === null, "NO_INHERITED_MARK").toBe(true);
  expect(p.qa("[data-highlighted]")).toHaveLength(0);
  act(() => control.openAt(["har_old"]));
  expect(p.detail()).not.toBeNull();
  expect(p.q("[data-occurrence][data-highlighted]")).not.toBeNull();
  await flush();
});

test("an occurrence ID matching a prototype name has no inherited review", async () => {
  evidence({ records: { toString: occurrence("toString") } });
  const p = mount();
  p.open();
  p.openRow("Web fetch");
  expect(p.enabled(p.action("Accept"))).toBe(true);
  expect(p.q('[data-occurrence] button[aria-label^="Show"]')).not.toBeNull();
  p.press(p.action("Accept"));
  await flush();
  expect(requests[0]?.body).toMatchObject({ occurrenceId: "toString" });
});

for (const [status, receipt] of [
  ["present", "Undo"],
  ["removed", "Rule removed"],
  ["unknown", "Check"],
] as const) {
  test(`an unknown review stays recoverable with host rule status ${status}`, async () => {
    harborRules({
      hostReview: false,
      records: { har_new: fromHost("har_new", HARBOR) },
      projection: { unresolvedCount: 1 },
    });
    let release!: () => void;
    holdCommit = new Promise((resolve) => {
      release = resolve;
    });
    commitLost = true;
    const p = mount();
    p.open();
    await flush();
    p.acceptRow(HARBOR);
    await flush();
    expect(requests.at(-1)?.path).toEndWith("/req_ogygia/commit");
    // A live decision and a rule status both arrive before the lost reply.
    const { records } = root.stores.safety.getState();
    act(() =>
      root.stores.safety.setState({
        records: { ...records, decision: verdict("har_new", "req_other") },
        projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
        revision: "9",
      }),
    );
    hostRuleStatus = savedStatus([], status === "unknown" ? "unknown" : "rule_saved", status);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    expect(p.row(HARBOR)?.textContent).toContain(receipt);
    release();
    await flush();
    await flush();
    expect(p.row(HARBOR)?.textContent, "UNSETTLED_RESULT_BEFORE_RECEIPT").toContain(
      "result unknown",
    );
    expect(p.rowButton(HARBOR) !== null, "ROW_STILL_OPENS_RECOVERY").toBe(true);
    p.openRow(HARBOR);
    expect(p.occurrences()).toEqual(["unknown"]);
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    const tick = root.stores.safety.getState().refreshTick;
    p.press(p.action("Refresh"));
    expect(root.stores.safety.getState().refreshTick).toBe(tick + 1);
    p.back();
    expect(p.row(HARBOR)?.textContent).not.toContain("result unknown");
    expect(p.row(HARBOR)?.textContent, "RECEIPT_AFTER_RECOVERY").toContain(receipt);
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
  });
}

test("a partial repository result follows its input to the cleared row after a live verdict", async () => {
  repositoryRead(true);
  repositoryPartial = true;
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  p.open();
  p.openRow("Workspace read");
  p.press(p.action("Always allow…"));
  await flush();
  await flush();
  p.press(save(p));
  await flush();
  expect(requests.at(-1)?.path).toEndWith("/future/commit");
  const { records } = root.stores.safety.getState();
  act(() =>
    root.stores.safety.setState({
      records: { ...records, decision: verdict("occ_read", "req_other") },
      projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
      revision: "9",
    }),
  );
  release();
  await flush();
  await flush();
  expect(p.q("[data-policy-rule-unconfirmed]")?.textContent).toContain(
    "did not complete its verdict",
  );
  p.back();
  p.back();
  const row = p.row("Workspace read")!;
  expect(row.dataset.policyRow).toBe("cleared");
  expect(row.textContent, "PARTIAL_ON_CLEARED_ROW").toContain("result incomplete");
  p.openRow("Workspace read");
  expect(p.detail()?.textContent).toContain("did not complete its verdict");
  expect(p.enabled(p.action("Refresh"))).toBe(true);
  const tick = root.stores.safety.getState().refreshTick;
  p.press(p.action("Refresh"));
  expect(root.stores.safety.getState().refreshTick).toBe(tick + 1);
  expect(p.action("Refresh")).toBeNull();
  p.back();
  expect(p.row("Workspace read")!.textContent).not.toContain("result incomplete");
  expect(requests.filter(({ path }) => path.endsWith("/future/commit"))).toHaveLength(1);
});

for (const operation of ["Accept", "partial", "lost"] as const) {
  test(`regrouped inputs keep their ${operation} result and Refresh after a live verdict`, async () => {
    if (operation === "Accept") {
      harbor();
      commitLost = true;
    } else {
      harborRules({
        records: { har_old: fromHost("har_old", HARBOR), har_new: fromHost("har_new", HARBOR) },
        projection: { unresolvedCount: 2 },
      });
      hostRuleCommit = operation;
    }
    let release!: () => void;
    holdCommit = new Promise((resolve) => {
      release = resolve;
    });
    const p = mount();
    if (operation === "Accept") {
      p.open();
      p.openRow(HARBOR);
      p.press(p.action("Accept 2"));
    } else {
      await openRule(p);
      p.press(save(p));
    }
    await flush();
    await flush();
    expect(requests.at(-1)?.path).toEndWith(
      operation === "Accept" ? "/host/req_harbor/commit" : "/future/host/commit",
    );
    const { records } = root.stores.safety.getState();
    const decisions = {
      old: verdict("har_old", "req_other"),
      recent: verdict("har_new", "req_other"),
    };
    const cleared = projection({ unresolvedCount: 0, earliestUnresolvedId: null });
    act(() =>
      root.stores.safety.setState({
        records: { ...records, ...decisions },
        projection: cleared,
        revision: "9",
      }),
    );
    // The host removes provenance. Both named inputs now share a source row
    // with an unrelated accepted input from the same turn.
    const pruned = (id: string) =>
      occurrence(id, { source: "egress_connection", detailPruned: true });
    act(() =>
      root.stores.safety.setState({
        records: {
          har_old: pruned("har_old"),
          har_new: pruned("har_new"),
          ...decisions,
          earlier: pruned("earlier"),
          other: verdict("earlier", "req_earlier"),
        },
        revision: "10",
      }),
    );
    release();
    await flush();
    await flush();
    const label = operation === "partial" ? "result incomplete" : "result unknown";
    const source = "Network input";
    expect(p.row(source)?.textContent, "REGROUPED_ROW").toContain(label);
    for (const replacement of [{ historyOwnerId: "penelope" }, { historyGeneration: "2" }]) {
      const identity = { ...session, ...replacement };
      act(() =>
        root.stores.safety.setState({ identity, projection: { ...cleared, session: identity } }),
      );
      expect(p.row(source)?.textContent, "NO_RESULT_IN_ANOTHER_HISTORY").not.toContain(label);
    }
    act(() => root.stores.safety.setState({ identity: session, projection: cleared }));
    p.openRow(source);
    expect(p.occurrences().sort(), "ONLY_THE_NAMED_INPUTS").toEqual([
      "accepted",
      "unknown",
      "unknown",
    ]);
    expect(p.detail()?.textContent).toContain(label);
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    const tick = root.stores.safety.getState().refreshTick;
    p.press(p.action("Refresh"));
    expect(root.stores.safety.getState().refreshTick).toBe(tick + 1);
    expect(p.occurrences()).toEqual(["accepted", "accepted", "accepted"]);
    p.back();
    expect(p.row(source)?.textContent).not.toContain(label);
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
  });
}

test("regrouped inputs from two reviews at the same host recover independently", async () => {
  harbor();
  commitLost = true;
  const p = mount();
  p.open();
  const records: Record<string, SafetyRecord> = {};
  for (const ids of [
    ["har_new", "har_old"],
    ["sail", "rope"],
  ]) {
    act(() =>
      root.stores.safety.setState({
        records: { ...records, ...Object.fromEntries(ids.map((id) => [id, fromHost(id, HARBOR)])) },
        projection: projection({ unresolvedCount: 2 }),
      }),
    );
    p.openRow(HARBOR);
    p.press(p.action("Accept 2"));
    await flush();
    await flush();
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    for (const id of ids) {
      records[id] = occurrence(id, { source: "egress_connection", detailPruned: true });
      records["verdict_" + id] = verdict(id, "req_" + ids[0]);
    }
    act(() =>
      root.stores.safety.setState({
        records: { ...records },
        projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
      }),
    );
  }
  p.openRow("Network input");
  expect(
    p.occurrences().filter((state) => state === "unknown"),
    "BOTH_HOST_DECISIONS",
  ).toHaveLength(4);
  p.press(p.action("Refresh"));
  expect(p.occurrences().filter((state) => state === "unknown")).toHaveLength(2);
  p.press(p.action("Refresh"));
  expect(p.occurrences()).toEqual(["accepted", "accepted", "accepted", "accepted"]);
  expect(p.action("Refresh")).toBeNull();
  expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(2);
});

for (const action of ["host", "group", "rule"] as const) {
  test(`a marked input counts once at the 100-input ${action} review boundary`, async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `island_${99 - i}`);
    const records: Record<string, SafetyRecord> = {};
    for (const [i, id] of ["accepted", ...ids].entries()) {
      const observedAt = at + 100 - i;
      records[id] =
        action === "group" ? occurrence(id, { observedAt }) : fromHost(id, HARBOR, { observedAt });
    }
    records.done = verdict("accepted");
    evidence({
      records,
      projection: { unresolvedCount: 100 },
      hostReview: true,
      hostFutureRules: true,
      groupKinds: ["source_turn"],
    });
    const p = mount();
    act(() => control.openAt(["island_1"]));
    expect(p.occurrences()).toHaveLength(100);
    expect(
      p.occurrences().filter((state) => state === "review"),
      "ALL_NAMED_REVIEWS_DRAWN",
    ).toHaveLength(100);
    expect(p.enabled(p.action("Accept 100"))).toBe(true);
    p.press(p.action(action === "rule" ? "Always allow…" : "Accept 100"));
    await flush();
    await flush();
    const path = action === "rule" ? "/future/host/prepare" : `/${action}/prepare`;
    const prepared = requests.filter((request) => request.path.endsWith(path));
    expect(prepared).toHaveLength(1);
    expect(prepared[0]!.body).toMatchObject({ occurrenceIds: ids });
  });
}

/** One host's or turn's newest inputs, already cleared, ahead of `waiting` to review. */
function clearedAndWaiting(
  action: "host" | "group" | "rule",
  cleared: number,
  waiting: number,
  rest: Record<string, SafetyRecord> = {},
) {
  const one = (id: string, observedAt: number) =>
    action === "group" ? occurrence(id, { observedAt }) : fromHost(id, HARBOR, { observedAt });
  const done = Array.from({ length: cleared }, (_, i) => `sail_${i}`);
  const ids = Array.from({ length: waiting }, (_, i) => `island_${i}`);
  const records: Record<string, SafetyRecord> = { ...rest };
  done.forEach((id, i) => {
    records[id] = one(id, at + 10_000 - i);
    records[`v_${id}`] = verdict(id);
  });
  ids.forEach((id, i) => {
    records[id] = one(id, at + 5000 - i);
  });
  evidence({
    records,
    projection: { unresolvedCount: waiting },
    hostReview: true,
    hostFutureRules: true,
    groupKinds: ["source_turn"],
  });
  return { records, done, ids };
}
const drawnAs = (p: ReturnType<typeof mount>, state: string) =>
  p.occurrences().filter((s) => s === state).length;

for (const action of ["host", "group", "rule"] as const) {
  for (const marked of [1, 3]) {
    test(`${marked} cleared marked inputs leave the whole 100-input ${action} review drawn`, async () => {
      // Two more cleared inputs, unmarked, stay behind "Show more".
      const { done, ids } = clearedAndWaiting(action, marked + 2, 100);
      const p = mount();
      act(() => control.openAt(done.slice(2)));
      expect(drawnAs(p, "review"), "ALL_NAMED_REVIEWS_DRAWN").toBe(100);
      expect(p.occurrences(), "ONLY_THE_MARKS_ON_TOP").toHaveLength(100 + marked);
      expect(p.qa("[data-occurrence][data-highlighted]").length).toBe(marked);
      expect(document.activeElement === p.q("[data-occurrence][data-highlighted]")).toBe(true);
      expect(p.q("[data-more-inputs]")?.textContent).toContain("2 left");
      p.press(p.action(action === "rule" ? "Always allow…" : "Accept 100"));
      await flush();
      await flush();
      const path = action === "rule" ? "/future/host/prepare" : `/${action}/prepare`;
      const prepared = requests.filter((request) => request.path.endsWith(path));
      expect(prepared).toHaveLength(1);
      expect(prepared[0]!.body).toMatchObject({ occurrenceIds: ids });
    });
  }

  test(`a cleared mark never widens a ${action} review past the 100-input ceiling`, async () => {
    const { done } = clearedAndWaiting(action, 1, 101);
    const p = mount();
    act(() => control.openAt(done));
    await flush();
    expect(p.occurrences(), "STILL_ONE_PAGE").toHaveLength(100);
    expect(p.qa("[data-occurrence][data-highlighted]").length).toBe(1);
    expect(p.action("Accept 99") === null).toBe(true);
    expect(p.action("Accept 100") === null).toBe(true);
    p.press(p.q("[data-more-inputs]"));
    expect(drawnAs(p, "review")).toBe(101);
    expect(p.action("Accept 101") === null, "THE_HOST_CEILING_HOLDS").toBe(true);
    if (action !== "rule") return;
    p.press(p.action("Always allow…"));
    await flush();
    await flush();
    const prepared = requests.filter(({ path }) => path.endsWith("/future/host/prepare"));
    expect(prepared[0]!.body).toMatchObject({ occurrenceIds: [] });
  });
}

test("a page of cleared marks does not hide the one input left to review", async () => {
  const { done, ids } = clearedAndWaiting("host", 150, 1);
  const p = mount();
  act(() => control.openAt(done));
  expect(drawnAs(p, "review"), "THE_REVIEW_IS_DRAWN").toBe(1);
  expect(p.occurrences()).toHaveLength(101);
  p.press(p.action("Accept"));
  await flush();
  await flush();
  const prepared = requests.filter(({ path }) => path.endsWith("/host/prepare"));
  expect(prepared[0]!.body).toMatchObject({ occurrenceIds: ids });
});

test("marks still arriving or never delivered leave the whole review drawn", async () => {
  const rest = {
    late: fromHost("late", HARBOR, { observedAt: at + 1, exposure: "open" }),
    lost: fromHost("lost", HARBOR, { observedAt: at, exposure: "interrupted_unknown" }),
  };
  const { done, ids } = clearedAndWaiting("host", 1, 100, rest);
  const p = mount();
  act(() => control.openAt(["late", "lost", ...done]));
  expect(p.occurrences()).toHaveLength(103);
  expect(p.qa("[data-occurrence][data-highlighted]").length).toBe(3);
  expect(drawnAs(p, "arriving")).toBe(1);
  p.press(p.action("Accept 100"));
  await flush();
  await flush();
  const prepared = requests.filter(({ path }) => path.endsWith("/host/prepare"));
  expect(prepared[0]!.body, "ONLY_THE_REVIEWS_NAMED").toMatchObject({ occurrenceIds: ids });
});

test("the drawn page holds still while a marked review of 100 is accepted", async () => {
  const { records, done, ids } = clearedAndWaiting("host", 2, 100);
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  commitLost = true;
  const p = mount();
  act(() => control.openAt(done.slice(1)));
  expect(p.occurrences()).toHaveLength(101);
  p.press(p.action("Accept 100"));
  await flush();
  await flush();
  expect(p.occurrences(), "PENDING").toHaveLength(101);
  release();
  await flush();
  await flush();
  expect(drawnAs(p, "unknown"), "REPLY_LOST").toBe(100);
  expect(p.occurrences()).toHaveLength(101);
  // The live verdicts settle every input, and the result is still unknown here.
  const decided = Object.fromEntries(ids.map((id) => [`v_${id}`, verdict(id, "req_harbor")]));
  act(() =>
    root.stores.safety.setState({
      records: { ...records, ...decided },
      projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
    }),
  );
  act(() => control.openAt(done.slice(1)));
  await flush();
  expect(drawnAs(p, "unknown"), "EVERY_UNKNOWN_RESULT_DRAWN").toBe(100);
  expect(p.occurrences()).toHaveLength(101);
  expect(p.enabled(p.action("Refresh"))).toBe(true);
});

test("marks add no rows to an overview page full of unsettled results", async () => {
  const { records } = clearedAndWaiting("host", 0, 20);
  commitLost = true;
  const p = mount();
  p.open();
  p.openRow(HARBOR);
  p.press(p.action("Accept 20"));
  await flush();
  await flush();
  // Each unsettled input moves to its own row, beside two marked ones.
  Object.keys(records).forEach((id, i) => {
    records[id] = fromHost(id, `${id.replace("_", "-")}.example`, { observedAt: at + i });
  });
  for (const id of ["sail_a", "sail_b"]) {
    records[id] = fromHost(id, `${id.replace("_", "-")}.example`, { observedAt: at - 1 });
    records[`v_${id}`] = verdict(id);
  }
  act(() =>
    root.stores.safety.setState({
      records: { ...records },
      projection: projection({ unresolvedCount: 20 }),
    }),
  );
  act(() => control.openAt(["sail_a", "sail_b"]));
  await flush();
  expect(p.detail() === null).toBe(true);
  expect(p.rows().length, "THE_OVERVIEW_KEEPS_ITS_PAGE").toBe(20);
  expect(p.rows().filter((r) => r.textContent?.includes("result unknown")).length).toBe(19);
  expect(document.activeElement === p.q("[data-policy-row][data-highlighted] button")).toBe(true);
});

test("a cleared input the focus was moved to leaves the whole group review drawn", async () => {
  const { records, ids } = clearedAndWaiting("group", 0, 102);
  const p = mount();
  act(() => control.openAt([ids[100]!]));
  const settle = (left: number, ...accepted: string[]) => {
    for (const id of accepted) records[`v_${id}`] = verdict(id);
    act(() =>
      root.stores.safety.setState({
        status: "ready",
        records: { ...records },
        projection: projection({ unresolvedCount: left }),
      }),
    );
  };
  p.press(p.q("[data-highlighted] [data-occurrence-accept]"));
  await flush();
  await flush();
  settle(101, ids[100]!);
  // The next input was outside the page, and is drawn for the focus.
  const next = document.activeElement?.closest("[data-occurrence]");
  expect(next?.getAttribute("data-occurrence"), "THE_NEXT_REVIEW_HAS_FOCUS").toBe("review");
  expect(p.action("Accept 101") === null).toBe(true);
  settle(100, ids[101]!);
  expect(drawnAs(p, "review"), "THE_PIN_TAKES_NO_REVIEW_SLOT").toBe(100);
  expect(p.occurrences()).toHaveLength(102);
  expect(p.enabled(p.action("Accept 100"))).toBe(true);
});

test("Back reserves a pinned and marked overview row only once at the 20-row boundary", async () => {
  longPolicy(false, false, 21);
  const p = mount();
  act(() => control.openAt(Array.from({ length: 20 }, (_, i) => `island_${i}`)));
  await flush();
  const drawn = p.labels();
  expect(drawn).toHaveLength(20);
  expect(drawn).not.toContain("island-20.example");
  p.openRow("island-19.example");
  p.back();
  expect(p.labels(), "DISTINCT_TARGETS_ON_BACK").toEqual(drawn);
  await flush();
});

for (const mode of ["open", "repeat", "move", "replace"] as const) {
  test(`a retained multi-group request waits for the buttons after refresh: ${mode}`, async () => {
    const records = longPolicy(false);
    const p = mount();
    if (mode === "repeat") {
      act(() => control.openAt(["island_0", "island_1"]));
      await flush();
    }
    requests = [];
    act(() => root.stores.safety.getState().begin("return"));
    act(() => control.openAt(["island_0", "island_1"]));
    await flush();
    expect(p.rows()).toHaveLength(20);
    expect(p.rowButton("island-1.example")).toBeNull();
    expect(p.qa("[data-policy-row][data-highlighted]")).toHaveLength(2);
    const close = p.q('button[aria-label="Close chat policy"]')!;
    if (mode === "move") close.focus();
    if (mode === "replace") {
      const identity = { ...session, historyGeneration: "2" };
      act(() =>
        root.stores.safety.setState({
          identity,
          status: "ready",
          projection: projection({ session: identity, unresolvedCount: 1000 }),
          records,
        }),
      );
      expect(p.qa("[data-highlighted]")).toHaveLength(0);
      expect(p.row("island-1.example")).toBeNull();
      await flush();
      return;
    }
    evidence({ records, projection: { unresolvedCount: 1000 }, hostFutureRules: true });
    await flush();
    expect(p.rows()).toHaveLength(20);
    expect(statusHosts()).toHaveLength(20);
    const button = p.rowButton("island-1.example");
    expect(button).not.toBeNull();
    expect(
      document.activeElement === (mode === "move" ? close : button),
      "REVEAL_THE_RETAINED_MARK_ONCE",
    ).toBe(true);
    close.focus();
    await focusPanel();
    expect(document.activeElement === close, "DO_NOT_REPLAY_THE_REQUEST").toBe(true);
  });
}

for (const stage of ["partial", "lost"] as const) {
  test(`a live verdict before the ${stage} host rule reply keeps recovery on that host`, async () => {
    harborRules({
      records: { har_new: fromHost("har_new", HARBOR) },
      projection: { unresolvedCount: 1 },
    });
    hostRuleCommit = stage;
    let release!: () => void;
    holdCommit = new Promise((resolve) => {
      release = resolve;
    });
    const p = mount();
    await openRule(p);
    p.press(save(p));
    await flush();
    expect(requests.at(-1)?.path).toEndWith("/future/host/commit");
    act(() =>
      root.stores.safety.setState({
        records: {
          har_new: fromHost("har_new", HARBOR),
          decision: verdict("har_new", "req_other"),
        },
        projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
        revision: "9",
      }),
    );
    if (stage === "partial") hostRuleStatus = savedStatus(["har_new"], "partial");
    release();
    await flush();
    await flush();
    const label = stage === "partial" ? "result incomplete" : "result unknown";
    const note = p.q("[data-policy-rule-unconfirmed]")?.textContent;
    p.back();
    expect(p.occurrences(), "HOST_DETAIL_KEEPS_THE_UNSETTLED_VERDICT").toEqual(["unknown"]);
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    p.back();
    expect(p.row(HARBOR)?.textContent).toContain(label);
    if (stage === "partial") {
      expect(note).toContain("The rule was saved");
      expect(note).not.toContain("Nothing was accepted");
      expect(p.row(HARBOR)?.textContent).not.toContain("Rule not confirmed");
    }
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await flush();
    expect(p.row(HARBOR)?.textContent).toContain(label);
    p.openRow(HARBOR);
    expect(p.detail()?.textContent).toContain(label);
    const tick = root.stores.safety.getState().refreshTick;
    p.press(p.action("Refresh"));
    expect(root.stores.safety.getState().refreshTick).toBe(tick + 1);
    expect(p.action("Refresh")).toBeNull();
    p.back();
    if (stage === "partial")
      expect(p.row(HARBOR)?.textContent, "PROVED_PUBLICATION_AFTER_RECOVERY").toContain("Undo");
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
  });

  test(`a later prepare for the same host preserves a regrouped ${stage} rule result`, async () => {
    harborRules({
      records: { har_new: fromHost("har_new", HARBOR), har_old: fromHost("har_old", HARBOR) },
      projection: { unresolvedCount: 2 },
    });
    hostRuleCommit = stage;
    const p = mount();
    await openRule(p);
    p.press(save(p));
    await flush();
    await flush();
    const records: Record<string, SafetyRecord> = {};
    for (const id of ["har_old", "har_new"]) {
      records[id] = occurrence(id, { source: "egress_connection", detailPruned: true });
      records["verdict_" + id] = verdict(id, "req_other");
    }
    act(() =>
      root.stores.safety.setState({
        records,
        projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
        revision: "9",
      }),
    );
    const label = stage === "partial" ? "result incomplete" : "result unknown";
    expect(p.row("Network input")?.textContent).toContain(label);
    act(() =>
      root.stores.safety.setState({
        records: { ...records, fresh: fromHost("fresh", HARBOR) },
        projection: projection({ unresolvedCount: 1 }),
        revision: "10",
      }),
    );
    await flush();
    p.openRow(HARBOR);
    p.press(p.action("Always allow…"));
    await flush();
    await flush();
    expect(rulePrepares().at(-1)?.occurrenceIds).toEqual(["fresh"]);
    p.back();
    p.back();
    expect(p.row("Network input")?.textContent, "NEW_PREPARE_KEEPS_OLDER_RESULT").toContain(label);
    p.openRow("Network input");
    await flush();
    expect(p.occurrences()).toEqual(["unknown", "unknown"]);
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    p.press(p.action("Refresh"));
    expect(p.occurrences()).toEqual(["accepted", "accepted"]);
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
  });
}

test("Check distinguishes a proved partial publication from an unconfirmed save", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR) },
    projection: { unresolvedCount: 1 },
  });
  hostRuleCommit = "lost";
  const p = mount();
  await openRule(p);
  p.press(save(p));
  await flush();
  await flush();
  p.back();
  p.back();
  const check = p.row(HARBOR)?.querySelector("button");
  expect(check?.textContent).toBe("Check");
  hostRuleStatus = savedStatus(["har_new"], "partial");
  const reads = statusHosts().length;
  p.press(check!);
  await flush();
  expect(statusHosts().length, "ONE_READ_FOR_CHECK").toBe(reads + 1);
  expect(p.row(HARBOR)?.textContent, "CHECK_FOUND_PROVED_PUBLICATION").toContain(
    "result incomplete",
  );
  p.openRow(HARBOR);
  expect(p.detail()?.textContent).toContain("The rule was saved");
  expect(p.enabled(p.action("Refresh"))).toBe(true);
  expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
});

test("a retained partial receipt identifies its named input once and preserves Undo after Refresh", async () => {
  harborRules({
    records: {
      har_new: fromHost("har_new", HARBOR),
      har_old: fromHost("har_old", HARBOR),
      first: verdict("har_new"),
      second: verdict("har_old"),
    },
    projection: { unresolvedCount: 0, earliestUnresolvedId: null },
  });
  hostRuleStatus = savedStatus(["har_new"], "partial");
  const p = mount();
  p.open();
  await flush();
  expect(p.row(HARBOR)?.textContent).toContain("result incomplete");
  p.openRow(HARBOR);
  expect(p.occurrences().sort()).toEqual(["accepted", "unknown"]);
  p.press(p.action("Refresh"));
  p.back();
  await focusPanel();
  expect(p.row(HARBOR)?.textContent).toContain("Undo");
  expect(p.row(HARBOR)?.textContent).not.toContain("result incomplete");
  expect(statusHosts()).toHaveLength(1);
});

test("a later receipt for the same host and input cannot confirm a different operation", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR) },
    projection: { unresolvedCount: 1 },
  });
  hostRuleCommit = "lost";
  const p = mount();
  await openRule(p);
  p.press(save(p));
  await flush();
  await flush();
  p.back();
  p.back();
  const status = savedStatus(["har_new"], "verdict_committed");
  hostRuleStatus = {
    ...status,
    requestId: "req_other",
    rule: { ...status.rule, requestId: "req_other" },
  };
  act(() =>
    root.stores.safety.setState({
      records: { har_new: fromHost("har_new", HARBOR), decision: verdict("har_new", "req_other") },
      projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
      revision: "9",
    }),
  );
  await focusPanel();
  expect(p.row(HARBOR)?.textContent, "RECEIPT_MUST_MATCH_THE_SAVE").toContain("result unknown");
  p.openRow(HARBOR);
  expect(p.enabled(p.action("Refresh"))).toBe(true);
});

for (const mode of ["move", "vanish", "split", "manual", "back"] as const) {
  test(`a retained mark follows its input after pruning: ${mode}`, async () => {
    const records = longPolicy(false, true, 150);
    const p = mount();
    act(() => root.stores.safety.getState().begin("return"));
    act(() => control.openAt(mode === "split" ? ["island_0", "island_1"] : ["island_0"]));
    await flush();
    expect(p.occurrences()).toHaveLength(100);
    expect(document.activeElement === p.q("[data-occurrence][data-highlighted]")).toBe(true);
    const close = p.q('button[aria-label="Close chat policy"]')!;
    if (mode === "manual") close.focus();
    if (mode === "back") p.back();
    records.island_0 = occurrence("island_0", { source: "egress_connection", detailPruned: true });
    const visible = mode === "vanish" ? { island_0: records.island_0 } : { ...records };
    evidence({
      records: visible,
      projection: { unresolvedCount: Object.keys(visible).length },
      hostFutureRules: true,
    });
    await flush();
    expect(statusHosts()).toEqual(mode === "vanish" ? [] : [HARBOR]);
    if (mode === "back" || mode === "split") {
      expect(!p.detail(), "SPLIT_RETURNS_TO_MARKED_ROWS").toBe(true);
      expect(p.qa("[data-policy-row][data-highlighted]")).toHaveLength(mode === "split" ? 2 : 1);
      if (mode === "split") expect(document.activeElement === p.rowButton(HARBOR)).toBe(true);
      return;
    }
    const moved = p.q("[data-occurrence][data-highlighted]");
    expect(!!moved, "FOLLOW_THE_INPUT_OUT_OF_THE_HOST").toBe(true);
    expect(p.occurrences()).toHaveLength(1);
    expect(document.activeElement === (mode === "manual" ? close : moved)).toBe(true);
    p.back();
    expect(document.activeElement === p.rowButton("Network input")).toBe(true);
  });
}

for (const interruption of ["refresh", "reopen", "replacement"] as const) {
  test(`a cancelled Undo cannot block the next rule read after ${interruption}`, async () => {
    const records = { har_new: fromHost("har_new", HARBOR), v1: verdict("har_new", "req_rule") };
    harborRules({ records, projection: { unresolvedCount: 0 } });
    hostRuleStatus = savedStatus(["har_new"], "verdict_committed");
    const p = mount();
    p.open();
    await flush();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    const commit = root.api.trustCommit;
    root.api.trustCommit = async (...args) => {
      const result = await commit(...args);
      signal = args[1];
      await held;
      return result;
    };
    try {
      p.press(p.row(HARBOR)!.querySelector("button"));
      await flush();
      await flush();
      expect(signal?.aborted).toBe(false);
      expect(p.row(HARBOR)?.textContent).toContain("removing the rule");
      if (interruption === "reopen") {
        act(() => control.close());
        p.open();
      } else {
        const ready = root.stores.safety.getState();
        act(() => ready.begin("return"));
        const identity =
          interruption === "replacement" ? { ...session, historyGeneration: "2" } : session;
        const currentProjection = projection({ unresolvedCount: 0, session: identity });
        hostRuleStatus = {
          ...savedStatus(["har_new"], "verdict_committed"),
          session: identity,
          currentProjection,
        };
        act(() =>
          root.stores.safety.setState({ ...ready, identity, projection: currentProjection }),
        );
      }
      await flush();
      expect(signal?.aborted).toBe(true);
      expect(statusHosts(), "READ_AFTER_INTERRUPTED_UNDO").toEqual([HARBOR, HARBOR]);
      expect(p.row(HARBOR)?.textContent).toContain("Undo");
      release();
      await flush();
      expect(p.row(HARBOR)?.textContent).toContain("Undo");
      expect(requests.filter(({ path }) => path.endsWith("/trust-settings/commit"))).toHaveLength(
        1,
      );
    } finally {
      release();
      root.api.trustCommit = commit;
      await flush();
    }
  });
}

for (const mode of [
  "after",
  "before",
  "during",
  "filtered",
  "removed",
  "rule only",
  "different",
  "other detail",
] as const) {
  test(`focus reads a completed rule after a lost Save reply: ${mode}`, async () => {
    const blocked = mode === "rule only";
    const records = {
      har_new: fromHost("har_new", HARBOR, blocked ? { exposure: "interrupted_unknown" } : {}),
    };
    harborRules({ records, projection: { unresolvedCount: 1 } });
    hostRuleCommit = "lost";
    let release!: () => void;
    holdCommit = new Promise((resolve) => {
      release = resolve;
    });
    const p = mount();
    if (mode === "filtered") {
      p.open();
      p.press(p.q('[data-filter="review"]'));
      p.openRow(HARBOR);
      p.press(p.action("Always allow…"));
      await flush();
      await flush();
    } else await openRule(p);
    p.press(save(p));
    await flush();
    expect(requests.at(-1)?.path).toEndWith("/future/host/commit");
    if (!blocked)
      act(() =>
        root.stores.safety.setState({
          records: { ...records, decision: verdict("har_new", "req_rule") },
          projection: projection({ unresolvedCount: 0, earliestUnresolvedId: null }),
          revision: "9",
        }),
      );
    hostRuleStatus = savedStatus(
      blocked ? [] : [mode === "different" ? "another" : "har_new"],
      blocked ? "rule_saved" : "verdict_committed",
      mode === "removed" ? "removed" : "present",
    );
    const focus = () =>
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
    const finish = mode === "during" ? delayRuleReads() : null;
    if (mode === "before" || finish) {
      focus();
      await flush();
    }
    release();
    await flush();
    await flush();
    if (finish) await finish();
    else if (mode !== "before") {
      expect(!!p.q("[data-policy-rule-unconfirmed]")).toBe(true);
      if (mode === "other detail") {
        p.back();
        p.back();
        act(() =>
          root.stores.safety.setState({
            records: {
              ...records,
              decision: verdict("har_new", "req_rule"),
              other: fromHost("other", SIGNALS),
            },
            projection: projection({ unresolvedCount: 1 }),
            revision: "10",
          }),
        );
        p.openRow(SIGNALS);
      }
      focus();
      await flush();
    }
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
    expect(rulePrepares()).toHaveLength(1);
    if (mode === "different") {
      expect(!!p.q("[data-policy-rule-unconfirmed]"), "DO_NOT_CLOSE_A_DIFFERENT_DECISION").toBe(
        true,
      );
      return;
    }
    expect(!ruleScreen(p), "CONFIRMED_SAVE_RETURNS_TO_THE_RECEIPT").toBe(true);
    if (mode === "other detail") {
      expect(p.detail()?.textContent).toContain(SIGNALS);
      return;
    }
    expect(!p.detail()).toBe(true);
    expect(p.row(HARBOR)?.textContent).toContain(mode === "removed" ? "Rule removed" : "Undo");
    expect(document.activeElement === p.row(HARBOR)?.querySelector("button")).toBe(true);
  });
}

for (const mode of [
  "lost",
  "filtered",
  "regrouped",
  "partial",
  "filtered partial",
  "filtered rule lost",
  "marked",
  "marked regrouped",
] as const) {
  test(`row 20 keeps its recovery after the verdict moves it off the page: ${mode}`, async () => {
    const rule = mode.includes("partial") || mode === "filtered rule lost";
    const records = longPolicy(false, false, 25);
    records.island_5 = fromHost("island_5", HARBOR, { observedAt: at + 5 });
    harborRules({
      records: { ...records },
      projection: { unresolvedCount: 25 },
      hostReview: rule,
    });
    let release!: () => void;
    holdCommit = new Promise((resolve) => {
      release = resolve;
    });
    const p = mount();
    if (mode.startsWith("marked"))
      act(() => control.openAt(Array.from({ length: 20 }, (_, i) => `island_${24 - i}`)));
    else p.open();
    await flush();
    if (mode.startsWith("filtered")) p.press(p.q('[data-filter="review"]'));
    expect(p.labels().at(-1)).toBe(HARBOR);
    p.openRow(HARBOR);
    if (rule) {
      hostRuleCommit = mode.includes("partial") ? "partial" : "lost";
      p.press(p.action("Always allow…"));
      await flush();
      await flush();
      p.press(save(p));
      await flush();
      p.back();
      p.back();
      // The next detail can be opened before the save settles.
      p.openRow("island-24.example");
      p.back();
    } else {
      commitLost = true;
      p.press(p.action("Accept"));
      await flush();
      await flush();
    }
    expect(requests.at(-1)?.path).toEndWith("/commit");
    if (mode.includes("regrouped"))
      records.island_5 = occurrence("island_5", {
        source: "egress_connection",
        detailPruned: true,
      });
    act(() =>
      root.stores.safety.setState({
        records: { ...records, decision: verdict("island_5", "req_other") },
        projection: projection({ unresolvedCount: 24 }),
        revision: "9",
      }),
    );
    release();
    await flush();
    await flush();
    const name = mode.includes("regrouped") ? "Network input" : HARBOR;
    expect(p.rows()).toHaveLength(20);
    const warning = mode.includes("partial") ? "result incomplete" : "result unknown";
    expect(p.row(name)?.textContent ?? "", "RECOVERY_ON_THE_DRAWN_PAGE").toContain(warning);
    if (!rule) {
      expect(
        document.activeElement === p.rowButton("island-4.example"),
        "KEEP_THE_NEXT_FOCUS",
      ).toBe(true);
      expect(!!p.rowButton("island-4.example")).toBe(true);
    }
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
    await focusPanel();
    expect(statusHosts().length).toBeLessThanOrEqual(20);
    expect(p.row(name)?.textContent ?? "").toContain(warning);
    p.openRow(name);
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    p.press(p.action("Refresh"));
    p.back();
    expect(p.row(name)?.textContent ?? "").not.toContain(warning);
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(0);
    await flush();
  });
}

test("local results survive new marks, explicit filters and resolving one of several decisions", async () => {
  const records = longPolicy(false, false, 45);
  commitLost = true;
  const p = mount();
  p.open();
  await flush();
  const host = (i: number) => `island-${i}.example`;
  for (const i of [43, 44]) {
    p.acceptRow(host(i));
    await flush();
    await flush();
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    records[`decision_${i}`] = verdict(`island_${i}`);
    act(() =>
      root.stores.safety.setState({
        records: { ...records },
        projection: projection({ unresolvedCount: 45 - (i - 42) }),
      }),
    );
  }
  expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(2);
  for (const size of [19, 20, 21]) {
    act(() => control.openAt(Array.from({ length: size }, (_, i) => `island_${i}`)));
    await flush();
    expect(document.activeElement === p.rowButton(host(size - 1))).toBe(true);
    expect(p.rows()).toHaveLength(20);
    for (const i of [43, 44])
      expect(p.row(host(i))?.textContent ?? "", "ALL_LOCAL_WARNINGS_BEFORE_EXTRA_MARKS").toContain(
        "result unknown",
      );
  }
  p.press(p.q('[data-filter="review"]'));
  expect(p.q("[data-policy-note]")?.textContent).toContain("Showing to review only");
  expect(p.labels()).not.toContain(host(43));
  await focusPanel();
  expect(p.labels("review")).toHaveLength(20);
  expect(statusHosts()).toHaveLength(20);
  p.press(p.q('[data-filter="review"]'));
  p.openRow(host(43));
  p.press(p.action("Refresh"));
  p.back();
  act(() => control.openAt(Array.from({ length: 21 }, (_, i) => `island_${i}`)));
  await flush();
  expect(p.labels()).not.toContain(host(43));
  expect(p.row(host(44))?.textContent).toContain("result unknown");
  p.press(p.q("[data-policy-more]"));
  expect(new Set(p.labels()).size).toBe(40);
  p.press(p.q("[data-policy-more]"));
  expect(new Set(p.labels()).size).toBe(45);
  expect(p.row(host(43))?.textContent).not.toContain("result unknown");
  expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(0);
  await flush();
});

test("Back during Accept gives the next detail ownership of focus and its return row", async () => {
  const records = longPolicy(false, false, 25);
  commitLost = true;
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  p.open();
  await flush();
  p.press(p.q('[data-filter="review"]'));
  p.acceptRow("island-5.example");
  await flush();
  await flush();
  expect(requests.at(-1)?.path).toEndWith("/commit");
  p.back();
  p.openRow("island-24.example");
  const back = p.q("[data-policy-back]");
  expect(document.activeElement === back).toBe(true);
  act(() =>
    root.stores.safety.setState({
      records: { ...records, decision: verdict("island_5") },
      projection: projection({ unresolvedCount: 24 }),
    }),
  );
  release();
  await flush();
  await flush();
  expect(document.activeElement === back, "NO_LATE_FOCUS_TRANSFER").toBe(true);
  expect(p.detail()?.textContent).toContain("island-24.example");
  p.back();
  expect(document.activeElement === p.rowButton("island-24.example")).toBe(true);
  expect(p.row("island-5.example")?.textContent).toContain("result unknown");
  await flush();
});

test("a full page of local results prioritizes the new mark and most recent decisions", async () => {
  const records = longPolicy(false, false, 45);
  commitLost = true;
  const p = mount();
  // Each new press opens a distinct input, including those outside page one.
  for (let i = 44; i >= 24; i--) {
    act(() => control.openAt([`island_${i}`]));
    p.press(p.action("Accept"));
    await flush();
    await flush();
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    records[`decision_${i}`] = verdict(`island_${i}`);
    act(() =>
      root.stores.safety.setState({
        records: { ...records },
        projection: projection({ unresolvedCount: i }),
      }),
    );
  }
  expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(21);
  act(() => control.openAt(Array.from({ length: 20 }, (_, i) => `island_${i}`)));
  await flush();
  expect(document.activeElement === p.rowButton("island-19.example")).toBe(true);
  const warnings = () => p.rows().filter((r) => r.textContent?.includes("result unknown"));
  expect(p.rows()).toHaveLength(20);
  expect(warnings(), "FIRST_MARK_AND_NINETEEN_LOCAL_RESULTS").toHaveLength(19);
  expect(p.row("island-24.example")?.textContent).toContain("result unknown");
  expect(p.labels()).not.toContain("island-44.example");
  await focusPanel();
  expect(statusHosts()).toHaveLength(20);
  p.press(p.q("[data-policy-more]"));
  expect(new Set(p.labels()).size).toBe(40);
  expect(warnings()).toHaveLength(21);
  p.openRow("island-44.example");
  expect(p.enabled(p.action("Refresh"))).toBe(true);
  await flush();
});

test("a late verdict reveals the lost rule after Back and a stale read cannot restore a resolved warning", async () => {
  const records = { har_new: fromHost("har_new", HARBOR), signals: fromHost("signals", SIGNALS) };
  harborRules({ records, projection: { unresolvedCount: 2 } });
  hostRuleCommit = "lost";
  const p = mount();
  p.open();
  p.press(p.q('[data-filter="review"]'));
  p.openRow(HARBOR);
  p.press(p.action("Always allow…"));
  await flush();
  await flush();
  p.press(save(p));
  await flush();
  await flush();
  p.back();
  p.back();
  expect(p.row(HARBOR)?.textContent).toContain("Check");
  expect(p.q('[data-filter="review"]')?.getAttribute("aria-pressed")).toBe("true");
  act(() =>
    root.stores.safety.setState({
      records: { ...records, decision: verdict("har_new", "req_rule") },
      projection: projection({ unresolvedCount: 1 }),
    }),
  );
  await flush();
  expect(p.row(HARBOR)?.textContent ?? "", "REVEAL_ON_LATER_VERDICT").toContain("result unknown");
  hostRuleStatus = (host: string) => (host === HARBOR ? savedStatus(["har_new"], "partial") : null);
  const finish = delayRuleReads();
  await focusPanel();
  expect(statusHosts()).toContain(HARBOR);
  hostRuleStatus = (host: string) =>
    host === HARBOR ? savedStatus(["har_new"], "verdict_committed") : null;
  await focusPanel();
  expect(statusHosts()).toContain(HARBOR);
  await finish();
  expect(p.row(HARBOR)?.textContent).toContain("Undo");
  expect(p.row(HARBOR)?.textContent).not.toContain("result incomplete");
  p.press(p.q('[data-filter="review"]'));
  await focusPanel();
  expect(p.labels()).toEqual([SIGNALS]);
  expect(statusHosts()).toEqual([SIGNALS]);
});

test("a full detail keeps the unsettled input visible alongside the requested mark", async () => {
  const records = longPolicy(false, true, 101);
  commitLost = true;
  const p = mount();
  act(() => control.openAt(["island_0"]));
  p.press(p.action("Accept"));
  await flush();
  await flush();
  expect(p.enabled(p.action("Refresh"))).toBe(true);
  act(() =>
    root.stores.safety.setState({
      records: { ...records, decision: verdict("island_0") },
      projection: projection({ unresolvedCount: 100 }),
    }),
  );
  act(() => control.openAt(Array.from({ length: 100 }, (_, i) => `island_${i + 1}`)));
  await flush();
  expect(p.occurrences()).toHaveLength(100);
  expect(document.activeElement === p.q("[data-occurrence][data-highlighted]")).toBe(true);
  expect(p.occurrences(), "THE_UNSETTLED_INPUT_REMAINS_VISIBLE").toContain("unknown");
  expect(p.enabled(p.action("Refresh"))).toBe(true);
  p.press(p.action("Refresh"));
  expect(p.occurrences().filter((state) => state === "review")).toHaveLength(100);
  expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
  await flush();
});

for (const trigger of ["reopen", "focus", "refresh"] as const) {
  test(`resolving a lost save on ${trigger} reads only the original drawn page`, async () => {
    const records = longPolicy(false, false, 25);
    records.island_5 = fromHost("island_5", HARBOR, { observedAt: at + 5 });
    harborRules({ records: { ...records }, projection: { unresolvedCount: 25 } });
    hostRuleCommit = "lost";
    const p = mount();
    await openRule(p);
    p.press(save(p));
    await flush();
    await flush();
    records.decision = verdict("island_5", "req_rule");
    const show = () =>
      harborRules({ records: { ...records }, projection: { unresolvedCount: 24 } });
    show();
    p.back();
    p.back();
    p.openRow("island-24.example");
    p.back();
    await flush();
    const drawn = p.labels();
    expect(drawn).toHaveLength(20);
    expect(p.row(HARBOR)?.textContent).toContain("result unknown");
    hostRuleStatus = (name: string) =>
      name === HARBOR ? savedStatus(["island_5"], "verdict_committed") : null;
    requests = [];
    if (trigger === "focus") await focusPanel();
    else if (trigger === "reopen") {
      act(() => control.close());
      p.open();
    } else {
      act(() => root.stores.safety.getState().begin("refresh"));
      show();
    }
    await flush();
    await flush();
    expect(p.labels()).not.toContain(HARBOR);
    expect(statusHosts().sort(), "ONE_STATUS_SNAPSHOT").toEqual(drawn.sort());
    expect(p.q("[data-check-rules]")?.textContent).toContain("5 more hosts");
    const next = p.labels();
    await focusPanel();
    expect(statusHosts().sort()).toEqual(next.sort());
    requests = [];
    p.press(p.q("[data-policy-more]"));
    await flush();
    expect(p.row(HARBOR)?.textContent).toContain("Undo");
    expect(statusHosts().sort()).toEqual(p.labels().sort());
  });
}

for (const mode of ["together", "before", "last", "another mark", "back"] as const) {
  test(`Accept on a marked input finishes navigation across a host change: ${mode}`, async () => {
    const records = longPolicy(false, false, mode === "last" ? 1 : 25);
    const id = mode === "last" ? "island_0" : "island_1";
    const p = mount();
    act(() => control.openAt([id]));
    await flush();
    p.press(p.action("Accept"));
    await flush();
    await flush();
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(1);
    if (mode === "another mark") act(() => control.openAt(["island_12"]));
    if (mode === "back") {
      p.back();
      p.openRow("island-24.example");
    }
    records[id] = occurrence(id, { source: "egress_connection", detailPruned: true });
    if (mode === "before") {
      evidence({ records: { ...records }, projection: { unresolvedCount: 25 } });
      expect(p.detail()?.textContent).toContain("Network input");
    }
    evidence({
      records: { ...records, decision: verdict(id) },
      projection: { unresolvedCount: mode === "last" ? 0 : 24 },
    });
    await flush();
    if (mode === "another mark" || mode === "back") {
      expect(p.detail()?.textContent).toContain(
        mode === "back" ? "island-24.example" : "island-12.example",
      );
      expect(
        p.detail()?.contains(document.activeElement) ||
          document.activeElement === p.q("[data-policy-back]"),
      ).toBe(true);
      return;
    }
    expect(!p.detail(), "CLOSE_THE_ACCEPTED_MARK_AFTER_REGROUPING").toBe(true);
    const destination =
      mode === "last" ? p.q("[data-policy-band] h2") : p.rowButton("island-0.example");
    expect(!!destination && document.activeElement === destination).toBe(true);
    expect(p.rows().length).toBeLessThanOrEqual(20);
  });
}

for (const mode of ["generation", "owner", "return", "same", "pressed again", "batched"] as const) {
  test(`a cold policy sheet binds a mark before its chunk loads: ${mode}`, async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const Sheet = eagerLazyChunk(async () => {
      await held;
      return { default: ChatPolicySheet };
    });
    const marked = (host: string) =>
      fromHost("har_new", host, { entry: { kind: "tool", toolUseId: "tool_a" } });
    harborRules({ records: { har_new: marked(HARBOR) }, projection: { unresolvedCount: 1 } });
    const scene = render(<MarkScene step Sheet={Sheet} />);
    const mark = () =>
      scene.container.querySelector<HTMLButtonElement>("[data-safety-indicator] button")!;
    const detail = () => scene.container.querySelector("[data-policy-detail]");
    const highlighted = () => scene.container.querySelector("[data-occurrence][data-highlighted]");
    const replace = (identity: typeof session, host: string) =>
      root.stores.safety.setState({
        identity,
        status: "ready",
        projection: projection({ session: identity, unresolvedCount: 1 }),
        records: { har_new: marked(host) },
      });
    const identity =
      mode === "owner"
        ? { ...session, historyOwnerId: "penelope" }
        : { ...session, historyGeneration: "2" };
    if (mode === "batched")
      act(() => {
        mark().click();
        replace(identity, SIGNALS);
      });
    else {
      act(() => root.stores.safety.getState().begin("return"));
      fireEvent.click(mark());
      act(() => replace(mode === "same" ? session : identity, SIGNALS));
    }
    if (mode === "return") act(() => replace(session, HARBOR));
    if (mode === "pressed again") fireEvent.click(mark());
    expect(Sheet.isLoaded()).toBe(false);
    expect(scene.container.querySelector("[data-policy-panel]")).toBeNull();
    await act(async () => {
      release();
      await Sheet.preload();
    });
    await flush();
    expect(!!scene.container.querySelector("[data-policy-panel]")).toBe(true);
    if (mode !== "same" && mode !== "pressed again") {
      expect(!detail(), "NO_MARK_INHERITED_DURING_LAZY_LOAD").toBe(true);
      expect(scene.container.querySelector("[data-highlighted]")).toBeNull();
      fireEvent.click(mark());
      await flush();
    }
    expect(detail()?.textContent).toContain(mode === "return" ? HARBOR : SIGNALS);
    expect(!!highlighted() && highlighted() === document.activeElement).toBe(true);
  });
}

test("a submitted rule protects its inputs after Back and preserves recovery beside an independent commit", async () => {
  const records = {
    har_new: fromHost("har_new", HARBOR),
    signals: fromHost("signals", SIGNALS),
  };
  harborRules({ records, projection: { unresolvedCount: 2 } });
  hostRuleCommit = "lost";
  let release!: () => void, finish!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  await openRule(p);
  p.press(save(p));
  await flush();
  expect(requests.at(-1)?.path).toEndWith("/future/host/commit");
  holdCommit = new Promise((resolve) => {
    finish = resolve;
  });
  try {
    p.back();
    // Try the competing action if offered. Keep all later replies in flight.
    if (p.enabled(p.action("Accept"))) p.press(p.action("Accept"));
    await flush();
    await flush();
    const competing = requests.filter(({ path }) => path.endsWith("/commit"));
    if (p.detail()) p.back();
    p.openRow(SIGNALS);
    expect(p.enabled(p.action("Accept")), "UNRELATED_ACTION_STILL_AVAILABLE").toBe(true);
    p.press(p.action("Accept"));
    await flush();
    await flush();
    expect(requests.at(-1)?.body).toMatchObject({ occurrenceIds: ["signals"] });
    act(() =>
      root.stores.safety.setState({
        records: { ...records, decision: verdict("har_new", "req_rule") },
        projection: projection({ unresolvedCount: 1 }),
        revision: "9",
      }),
    );
    release();
    await flush();
    await flush();
    expect([competing.length, p.row(HARBOR)?.textContent], "ONE_SAVE_AND_VISIBLE_RECOVERY").toEqual(
      [1, expect.stringContaining("result unknown")],
    );
    p.openRow(HARBOR);
    expect(p.enabled(p.action("Refresh"))).toBe(true);
    p.press(p.action("Refresh"));
    p.back();
    p.openRow(SIGNALS);
    expect(p.occurrences()).toEqual(["accepting"]);
    expect(requests.filter(({ path }) => path.endsWith("/commit"))).toHaveLength(2);
  } finally {
    release();
    finish();
    await flush();
    await flush();
  }
});

test("a submitted rule follows each input through reopen and regrouping in its own history", async () => {
  harborRules();
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  await openRule(p);
  p.press(save(p));
  await flush();
  try {
    p.open();
    p.open();
    p.openRow(HARBOR);
    expect(p.enabled(p.action("Accept 2")), "NO_SECOND_HOST_DECISION").toBe(false);
    expect(p.enabled(p.action("Always allow…"))).toBe(false);
    expect(p.occurrences().filter((state) => state === "accepting")).toHaveLength(2);
    p.back();
    act(() =>
      root.stores.safety.setState({
        projection: projection({ unresolvedCount: 3 }),
        records: {
          har_old: occurrence("har_old", { source: "egress_connection", detailPruned: true }),
          har_new: occurrence("har_new", { source: "egress_connection", detailPruned: true }),
          fresh: fromHost("fresh", HARBOR),
        },
        revision: "9",
      }),
    );
    p.openRow("Network input");
    expect(p.occurrences()).toEqual(["accepting", "accepting"]);
    expect(p.qa("[data-occurrence-accept]:not([disabled])")).toHaveLength(0);
    p.back();
    p.openRow(HARBOR);
    expect(p.enabled(p.action("Accept")), "UNRELATED_INPUT_AT_ORIGINAL_HOST").toBe(true);
    expect(p.enabled(p.action("Always allow…")), "ONE_PUBLICATION_PER_HOST").toBe(false);
    p.back();
    // A replacement history cancels the submitted operation. Its unknown
    // result belongs to the original history, even with reused IDs.
    const identity = { ...session, historyGeneration: "2" };
    act(() =>
      root.stores.safety.setState({ identity, projection: projection({ session: identity }) }),
    );
    p.openRow("Network input");
    expect(p.qa("[data-occurrence-accept]:not([disabled])")).toHaveLength(2);
    p.back();
    p.openRow(HARBOR);
    expect(p.enabled(p.action("Always allow…"))).toBe(true);
    p.back();
    act(() => root.stores.safety.setState({ identity: session, projection: projection() }));
    p.openRow("Network input");
  } finally {
    release();
    await flush();
    await flush();
  }
  expect(p.occurrences()).toEqual(["unknown", "unknown"]);
  expect(p.enabled(p.action("Refresh"))).toBe(true);
});

test("a submitted rule without inputs cannot be saved again or undone before its own reply", async () => {
  harborRules({
    records: { har_lost: fromHost("har_lost", HARBOR, { exposure: "interrupted_unknown" }) },
    projection: { unresolvedCount: 1 },
  });
  hostRuleCommit = "rule_saved";
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  await openRule(p);
  p.press(save(p));
  await flush();
  try {
    p.back();
    expect(p.enabled(p.action("Always allow…")), "NO_DUPLICATE_PUBLICATION").toBe(false);
    expect(p.enabled(p.action("New chat"))).toBe(true);
    p.back();
    hostRuleStatus = savedStatus([], "rule_saved");
    await focusPanel();
    expect(p.row(HARBOR)?.textContent, "NO_EARLY_UNDO").not.toContain("Undo");
    p.openRow(HARBOR);
    expect(p.action("Saving rule…")?.hasAttribute("disabled")).toBe(true);
    p.back();
  } finally {
    release();
    await flush();
    await flush();
  }
  expect(p.row(HARBOR)?.textContent).toContain("Undo");
});

test("a submitted repository rule reserves only the named read and keeps its partial result", async () => {
  repositoryRead(true, 2);
  repositoryPartial = true;
  let release!: () => void;
  holdCommit = new Promise((resolve) => {
    release = resolve;
  });
  const p = mount();
  p.open();
  p.openRow("Workspace read");
  p.press(p.action("Always allow…"));
  await flush();
  await flush();
  p.press(save(p));
  await flush();
  expect(requests.at(-1)?.path).toEndWith("/future/commit");
  try {
    p.back();
    expect(p.occurrences(), "ONLY_REVIEWED_READ_PENDING").toEqual(["accepting", "review"]);
    expect(p.qa("[data-occurrence-accept]:not([disabled])")).toHaveLength(0);
    expect(p.enabled(p.action("Always allow…"))).toBe(false);
    const { records } = root.stores.safety.getState();
    act(() =>
      root.stores.safety.setState({
        records: { ...records, decision: verdict("occ_read", "req_repo") },
        projection: projection({ unresolvedCount: 1 }),
        revision: "9",
      }),
    );
  } finally {
    release();
    await flush();
    await flush();
  }
  expect(p.occurrences()).toEqual(["unknown", "review"]);
  expect(p.enabled(p.action("Refresh"))).toBe(true);
  p.press(p.action("Refresh"));
  expect(p.qa("[data-occurrence-accept]:not([disabled])")).toHaveLength(1);
});

test("leaving a rule prepare before Save keeps ordinary Accept available", async () => {
  harborRules();
  let finish!: () => void;
  holdPrepare = new Promise((resolve) => {
    finish = resolve;
  });
  const p = mount();
  try {
    await openRule(p);
    expect(save(p).textContent).toBe("Preparing…");
    p.back();
    expect(p.enabled(p.action("Accept 2")), "PREPARATION_IS_NOT_A_SAVE").toBe(true);
    p.press(p.action("Accept 2"));
    await flush();
    await flush();
    expect(requests.at(-1)?.path).toEndWith("/host/req_harbor/commit");
  } finally {
    finish();
    await flush();
    await flush();
  }
});

/** A complete read of the same history, as the client begins and finishes it. */
function reread(patch: Parameters<typeof harborRules>[0]) {
  act(() => root.stores.safety.getState().begin("reread"));
  harborRules(patch);
}
const reviewCommits = () => requests.filter(({ path }) => path.endsWith("/commit"));
const removals = () =>
  requests
    .filter(({ path }) => path.endsWith("/trust-settings/prepare"))
    .map(({ body }) => (body as { change: { ruleId: string } }).change.ruleId);
/** The host's receipt of another save, for its own rule. */
function otherRule(ruleId: string, ids: string[] = []) {
  const status = savedStatus(ids, "verdict_committed"),
    requestId = `req_${ruleId}`;
  return { ...status, requestId, rule: { ...status.rule, requestId, ruleId } };
}

for (const mode of ["refresh", "reopen", "failed read", "read during the save"] as const) {
  test(`a second save at the same host withdraws the earlier Undo until its own receipt is read: ${mode}`, async () => {
    const before = { old: fromHost("old", HARBOR), decided: verdict("old", "req_rule_old") };
    const records = { ...before, fresh: fromHost("fresh", HARBOR, { observedAt: at + 1 }) };
    harborRules({ records: before, projection: { unresolvedCount: 0 } });
    hostRuleStatus = otherRule("rule_old", ["old"]);
    const p = mount();
    p.open();
    await flush();
    expect(p.row(HARBOR)?.textContent).toContain("Undo");
    harborRules({ records, projection: { unresolvedCount: 1 }, revision: "8" });
    p.openRow(HARBOR);
    p.press(p.action("Always allow…"));
    await flush();
    await flush();
    let release!: () => void;
    holdCommit = new Promise((resolve) => {
      release = resolve;
    });
    p.press(save(p));
    await flush();
    // This read still finds the earlier rule: the save has not reached the host.
    if (mode === "read during the save") await focusPanel();
    const read = root.api.safetyHostFutureStatus;
    const finish = delayRuleReads();
    hostRuleStatus = savedStatus(["fresh"], "verdict_committed");
    release();
    await flush();
    const settled = {
      records: { ...records, second: verdict("fresh", "req_rule") },
      projection: { unresolvedCount: 0 },
      revision: "9",
    };
    if (mode === "reopen") act(() => control.close());
    reread(settled);
    if (mode === "reopen") p.open();
    await flush();
    // Press whatever the row still offers for the earlier rule.
    const early = p.row(HARBOR)!.querySelector("button");
    if (early?.textContent === "Undo") p.press(early);
    await flush();
    await flush();
    expect(removals(), "NO_UNDO_OF_THE_EARLIER_RULE").toEqual([]);
    expect(p.row(HARBOR)?.textContent).toContain("checking the rule");
    if (mode === "failed read") {
      root.api.safetyHostFutureStatus = async () => {
        throw new TypeError("Network connection lost");
      };
      await focusPanel();
      expect(p.row(HARBOR)?.textContent).toContain("Rule not confirmed");
      root.api.safetyHostFutureStatus = read;
      p.press(p.row(HARBOR)!.querySelector("button"));
      await flush();
    }
    await finish();
    expect(p.row(HARBOR)?.textContent, "ITS_OWN_RECEIPT").toContain("Undo");
    p.press(p.row(HARBOR)!.querySelector("button"));
    await flush();
    await flush();
    expect(removals(), "UNDO_THE_RULE_ON_THE_ROW").toEqual(["rule_harbor"]);
    expect(p.row(HARBOR)?.textContent).toContain("Rule removed");
  });
}

test("Undo during a status read removes the rule it named and then shows the newer one", async () => {
  harborRules({
    records: { old: fromHost("old", HARBOR), decided: verdict("old", "req_rule_old") },
    projection: { unresolvedCount: 0 },
  });
  hostRuleStatus = otherRule("rule_old", ["old"]);
  const p = mount();
  p.open();
  await flush();
  // Another client saved a rule for this host. The read that says so is held.
  hostRuleStatus = savedStatus([], "rule_saved");
  const finish = delayRuleReads();
  await focusPanel();
  p.press(p.row(HARBOR)!.querySelector("button"));
  await flush();
  await flush();
  await finish();
  await flush();
  expect(removals()).toEqual(["rule_old"]);
  expect(p.row(HARBOR)?.textContent, "THE_NEWER_RULE_IS_STILL_ACTIVE").toContain("Undo");
  p.press(p.row(HARBOR)!.querySelector("button"));
  await flush();
  await flush();
  expect(removals()).toEqual(["rule_old", "rule_harbor"]);
  expect(p.row(HARBOR)?.textContent).toContain("Rule removed");
});

/** 120 inputs of one turn whose source detail has expired, and six settled hosts. */
function expiredInputs() {
  const records: Record<string, SafetyRecord> = {};
  for (let i = 0; i < 120; i++) {
    const id = `old_${i}`;
    records[id] = occurrence(id, {
      source: "egress_connection",
      detailPruned: true,
      observedAt: at + i,
    });
    records[`v_${i}`] = verdict(id);
  }
  for (let i = 0; i < 6; i++) {
    records[`isle_${i}`] = fromHost(`isle_${i}`, `isle-${i}.example`, { observedAt: at + 200 + i });
    records[`isle_v_${i}`] = verdict(`isle_${i}`);
  }
  return records;
}
const inputReads = () =>
  requests
    .filter(({ path }) => path.endsWith("/safety/reviews/future/status"))
    .map(({ body }) => (body as { occurrenceId: string }).occurrenceId);

test("one focus reads each drawn expired input once while partial receipts arrive one by one", async () => {
  harborRules({ records: expiredInputs(), projection: { unresolvedCount: 0 } });
  const p = mount();
  p.open();
  await flush();
  p.openRow("Network input");
  await flush();
  expect(p.occurrences()).toHaveLength(100);
  expect(inputReads()).toHaveLength(100);
  hostRuleStatus = (host: string) => {
    const i = Number(/isle-(\d)/.exec(host)![1]);
    return { ...savedStatus([`old_${i}`], "partial"), host };
  };
  const waiting: (() => void)[] = [];
  const read = root.api.safetyHostFutureStatus;
  root.api.safetyHostFutureStatus = async (...args) => {
    const result = await read(...args);
    await new Promise<void>((resolve) => waiting.push(resolve));
    return result;
  };
  await focusPanel();
  expect(waiting).toHaveLength(6);
  for (const release of waiting) {
    release();
    await flush();
    await flush();
  }
  root.api.safetyHostFutureStatus = read;
  expect(p.detail()?.textContent).toContain("The rule was saved");
  expect(p.occurrences()).toHaveLength(100);
  expect(inputReads().length, "ONE_READ_PER_DRAWN_INPUT").toBe(100);
  expect(new Set(inputReads()).size).toBe(100);
  // More rows read only what they add. The next focus reads what is drawn.
  requests = [];
  p.press(p.q("[data-more-inputs]"));
  await flush();
  expect(inputReads().sort(), "ONLY_THE_ADDED_INPUTS").toEqual(
    Array.from({ length: 20 }, (_, i) => `old_${i}`).sort(),
  );
  await focusPanel();
  await flush();
  expect(new Set(inputReads()).size).toBe(120);
  expect(inputReads()).toHaveLength(120);
});

for (const mode of ["check", "focus", "other review pending"] as const) {
  test(`a confirmed save holds its inputs until fresh evidence shows the decision: ${mode}`, async () => {
    const records = {
      har_new: fromHost("har_new", HARBOR),
      signals: fromHost("signals", SIGNALS),
    };
    harborRules({ records, projection: { unresolvedCount: 2 } });
    hostRuleCommit = "lost";
    const p = mount();
    await openRule(p);
    p.press(save(p));
    await flush();
    await flush();
    p.back();
    p.back();
    let finish = () => {};
    if (mode === "other review pending") {
      // Its own reply is lost too, so only this recovery reads the evidence.
      commitLost = true;
      holdCommit = new Promise((resolve) => {
        finish = resolve;
      });
      p.openRow(SIGNALS);
      p.press(p.action("Accept"));
      await flush();
      await flush();
      p.back();
    }
    const tick = () => root.stores.safety.getState().refreshTick;
    const start = tick();
    hostRuleStatus = savedStatus(["har_new"], "verdict_committed");
    // The host says the decision is recorded; its live verdict has not arrived.
    if (mode === "check") p.press(p.row(HARBOR)!.querySelector("button"));
    else
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
    await flush();
    await flush();
    if (mode === "other review pending") {
      expect(tick(), "DO_NOT_CANCEL_ANOTHER_REVIEW").toBe(start);
    } else expect(tick(), "REFRESH_AFTER_CONFIRMATION").toBe(start + 1);
    p.openRow(HARBOR);
    expect(p.enabled(p.action("Accept")), "NO_ACCEPT_AT_THE_OLD_REVISION").toBe(false);
    expect(p.enabled(p.action("Always allow…"))).toBe(false);
    p.back();
    finish();
    await flush();
    await flush();
    expect(tick(), "ONE_REFRESH").toBe(start + 1);
    await focusPanel();
    expect(tick(), "ONE_REFRESH").toBe(start + 1);
    reread({
      records: { ...records, decision: verdict("har_new", "req_rule") },
      projection: { unresolvedCount: 1 },
      revision: "8",
    });
    await flush();
    await flush();
    expect(p.row(HARBOR)?.textContent, "THE_RECEIPT_AFTER_THE_READ").toContain("Undo");
    expect(rulePrepares()).toHaveLength(0);
    expect(tick()).toBe(start + 1);
  });
}

for (const mode of ["one input", "rule only", "a newer input"] as const) {
  test(`Back once during a save keeps its lost result on the open detail: ${mode}`, async () => {
    const blocked = mode === "rule only";
    const records: Record<string, SafetyRecord> = {
      har_new: fromHost("har_new", HARBOR, blocked ? { exposure: "interrupted_unknown" } : {}),
    };
    harborRules({ records, projection: { unresolvedCount: 1 } });
    hostRuleCommit = "lost";
    let release!: () => void;
    holdCommit = new Promise((resolve) => {
      release = resolve;
    });
    const p = mount();
    await openRule(p);
    p.press(save(p));
    await flush();
    p.back();
    if (mode === "a newer input") {
      records.later = fromHost("later", HARBOR, { observedAt: at + 5 });
      act(() => root.stores.safety.setState({ records, projection: projection(), revision: "8" }));
    }
    release();
    await flush();
    await flush();
    const accept = () =>
      p.qa("[role=button], button").filter((b) => /^Accept( \d+)?$/.test(b.textContent ?? ""));
    expect(
      accept().filter((b) => p.enabled(b)),
      "NO_COMPETING_ACCEPT",
    ).toHaveLength(0);
    expect(p.enabled(p.action("Always allow…")), "NO_COMPETING_RULE").toBe(false);
    expect(p.detail()?.textContent).toContain("Couldn't confirm the rule was saved");
    expect(p.enabled(p.action("Refresh")), "RECOVERY_IN_THE_DETAIL").toBe(true);
    p.back();
    expect(p.row(HARBOR)?.querySelector("button")?.textContent).toBe("Check");
    if (blocked) return;
    // The band opens the same detail without passing the row's Check.
    p.press(p.q("[data-policy-action]"));
    expect(
      accept().filter((b) => p.enabled(b)),
      "THE_BAND_IS_NO_BYPASS",
    ).toHaveLength(0);
    const finish = delayRuleReads();
    p.press(p.action("Refresh"));
    hostRuleStatus = null;
    reread({ records, projection: { unresolvedCount: 1 }, revision: "8" });
    await flush();
    expect(
      accept().filter((b) => p.enabled(b)),
      "WAIT_FOR_THE_FIRST_OPERATION",
    ).toHaveLength(0);
    await finish();
    expect(
      accept().filter((b) => p.enabled(b)),
      "ACCEPT_ON_CURRENT_EVIDENCE",
    ).toHaveLength(1);
    expect(reviewCommits()).toHaveLength(1);
  });
}

test("changing filters, pages and marks keeps the hosts already checked in this pass", async () => {
  longPolicy(true, false, 25);
  hostRuleStatus = (host: string) =>
    host === "island-0.example" ? { ...savedStatus([], "rule_saved"), host } : null;
  const p = mount();
  p.open();
  await flush();
  p.press(p.q("[data-check-rules]"));
  await flush();
  const complete = async (step: string, reads: number) => {
    await flush();
    expect(p.q("[data-rule-progress]")?.textContent ?? "", `${step}_KEEPS_CHECKED`).toBe("");
    expect(p.q("[data-check-rules]"), `${step}_ASKS_NOTHING_AGAIN`).toBeNull();
    expect(p.q('[data-filter="rules"]')?.getAttribute("aria-label")).toBe("1 rules");
    expect(statusHosts().length, `${step}_READS_ONLY_ITS_PAGE`).toBe(reads);
    requests = [];
  };
  requests = [];
  p.press(p.q('[data-filter="rules"]'));
  await complete("RULES", 1);
  expect(p.labels()).toEqual(["island-0.example"]);
  p.press(p.q('[data-filter="cleared"]'));
  await complete("CLEARED", 20);
  p.press(p.q("[data-policy-more]"));
  await complete("SHOW_MORE", 25);
  p.press(p.q('[data-filter="cleared"]'));
  await complete("ALL", 20);
  act(() => control.openAt(["island_1", "island_2"]));
  await complete("MARK", 20);
  // Focus is a new pass: only the drawn page counts as checked again.
  await focusPanel();
  expect(p.q("[data-check-rules]")?.textContent).toContain("5 more hosts");
  p.press(p.q("[data-check-rules]"));
  await flush();
  // So is new evidence, even with a filter open.
  p.press(p.q('[data-filter="rules"]'));
  await flush();
  longPolicy(true, false, 26);
  await flush();
  expect(p.q("[data-check-rules]")?.textContent, "NEW_EVIDENCE_IS_A_NEW_PASS").toContain("25 left");
});

test("one page of checked hosts stays complete when Rules draws fewer rows", async () => {
  longPolicy(true, false, 5);
  hostRuleStatus = (host: string) =>
    host === "island-0.example" ? { ...savedStatus([], "rule_saved"), host } : null;
  const p = mount();
  p.open();
  await flush();
  expect(p.q("[data-rule-progress]")).toBeNull();
  const finish = delayRuleReads();
  p.press(p.q('[data-filter="rules"]'));
  await flush();
  // The drawn row is read again. The other four are not asked for.
  expect(p.q("[data-rule-progress]")?.textContent).toContain("Checking hosts");
  expect(p.q("[data-check-rules]"), "NOTHING_LEFT_TO_CHECK").toBeNull();
  await finish();
  expect(p.q("[data-rule-progress]")).toBeNull();
});

/** A partial save as the host reports it once its evidence reached `revision`. */
const partialAt = (ids: string[], revision: string) => ({
  ...savedStatus(ids, "partial"),
  currentProjection: projection({ evidenceRevision: revision }),
});

test("an input accepted by a later request is not marked incomplete on any page load", async () => {
  // The verdict is sequence 9, and the host still says partial at revision 9:
  // another request accepted the input.
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR), later: verdict("har_new", "req_later") },
    projection: { unresolvedCount: 0, earliestUnresolvedId: null },
  });
  hostRuleStatus = partialAt(["har_new"], "9");
  for (const load of ["FIRST", "SECOND"]) {
    const p = mount();
    p.open();
    await flush();
    expect(p.row(HARBOR)?.textContent, `${load}_LOAD_SHOWS_THE_ACCEPTED_INPUT`).not.toContain(
      "result incomplete",
    );
    expect(p.row(HARBOR)?.querySelector("button")?.textContent).toBe("Undo");
    expect(p.row(HARBOR)?.dataset.policyRow).toBe("cleared");
    act(() => control.close());
    p.view.unmount();
  }
  expect(reviewCommits()).toHaveLength(0);
});

test("a verdict newer than the partial status keeps the warning until a later read settles it", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR), decided: verdict("har_new", "req_any") },
    projection: { unresolvedCount: 0, earliestUnresolvedId: null },
  });
  hostRuleStatus = partialAt(["har_new"], "8");
  const p = mount();
  p.open();
  await flush();
  // Sequence 9 can still be the save's own decision.
  expect(p.row(HARBOR)?.textContent, "AMBIGUOUS_VERDICT_WARNS").toContain("result incomplete");
  hostRuleStatus = partialAt(["har_new"], "9");
  await focusPanel();
  expect(p.row(HARBOR)?.textContent, "PROVEN_BY_A_LATER_READ").not.toContain("result incomplete");
  expect(p.row(HARBOR)?.querySelector("button")?.textContent).toBe("Undo");
  // A read that comes back with the older status cannot prove the reverse.
  hostRuleStatus = partialAt(["har_new"], "8");
  await focusPanel();
  expect(p.row(HARBOR)?.textContent, "OLDER_STATUS_ADDS_NOTHING").not.toContain(
    "result incomplete",
  );
});

test("a partial save warns only for the inputs no other request accepted", async () => {
  const records = {
    har_new: fromHost("har_new", HARBOR),
    har_old: fromHost("har_old", HARBOR),
    later: verdict("har_new", "req_later"),
  };
  harborRules({ records, projection: { unresolvedCount: 1 } });
  hostRuleStatus = partialAt(["har_new", "har_old"], "9");
  const p = mount();
  p.open();
  await flush();
  expect(p.row(HARBOR)?.textContent).toContain("result incomplete");
  p.openRow(HARBOR);
  expect(p.occurrences().sort(), "ONLY_THE_OPEN_INPUT").toEqual(["accepted", "unknown"]);
  p.back();
  // Its own late decision still completes the whole save.
  hostRuleStatus = savedStatus(["har_new", "har_old"], "verdict_committed");
  harborRules({
    records: { ...records, own: { ...verdict("har_old", "req_rule"), sequence: "10" } },
    projection: { unresolvedCount: 0, earliestUnresolvedId: null, evidenceRevision: "10" },
  });
  await focusPanel();
  expect(p.row(HARBOR)?.textContent, "COMPLETED_BY_ITS_OWN_DECISION").toContain("Undo");
});

test("a partial save made here stays visible after a verdict arrives first, until Refresh", async () => {
  harborRules({
    records: { har_new: fromHost("har_new", HARBOR) },
    projection: { unresolvedCount: 1 },
  });
  hostRuleCommit = "partial";
  const p = mount();
  await openRule(p);
  hostRuleStatus = partialAt(["har_new"], "9");
  act(() =>
    root.stores.safety.setState({
      records: { har_new: fromHost("har_new", HARBOR), live: verdict("har_new", "req_other") },
      projection: projection({ unresolvedCount: 1 }),
    }),
  );
  p.press(save(p));
  await flush();
  await flush();
  p.back();
  p.back();
  await focusPanel();
  expect(p.row(HARBOR)?.textContent, "THE_OWNERS_SAVE_KEEPS_ITS_RESULT").toContain(
    "result incomplete",
  );
  p.openRow(HARBOR);
  p.press(p.action("Refresh"));
  p.back();
  await focusPanel();
  expect(p.row(HARBOR)?.textContent).toContain("Undo");
});
