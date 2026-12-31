/**
 * Real-component proofs for #5687: a Network card's "Always allow this host"
 * saves its exact destination as a standing recipient rule through the
 * protected Settings writer, in two server steps (`network_rule_prepare` →
 * `tool_approval` echoing the review). Real proxy, real trust settings, real
 * WebSocket handlers; nothing here reaches a model.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until as waitFor } from "../../../tests/helpers/until.js";
import {
  resolveGovernancePolicy,
  type GovernancePolicyInput,
} from "@schlessera/brain-common/internal/governance-policy";
import type { NetworkRuleReview, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  createKeyedLock,
  SAFETY_ADMISSION_REFUSALS,
  type BackendBridge,
} from "@schlessera/brain-ui-sdk/server";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { openSqliteWriter } from "../src/db/write-worker.js";
import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createModelPricing } from "../src/pricing/model-pricing.js";
import { resolveStandalonePricingConfig } from "../src/config/env.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { occurrence } from "../src/governance/occurrence.js";
import { sessionTaint } from "../src/governance/session-taint.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { WsHost } from "../src/ws/host.js";
import { makeBridge } from "../src/ws/bridge.js";
import type { RunningTurn } from "../src/ws/turns.js";
import {
  handleNetworkRulePrepare,
  handleToolApproval,
} from "../src/ws/handlers/tool-permission.js";
import { NETWORK_RULE_REFUSALS, prepareTurnEgress } from "../src/brain/turn-egress.js";
import { createTrustSettings, trustSettingsAuthority } from "../src/brain/trust-settings.js";
import {
  createNetworkRecipientRules,
  NETWORK_RULE_LABEL,
  networkRuleSelector,
} from "../src/brain/network-recipient-rules.js";
import { originTrustMatchSnapshot } from "../src/brain/origin-trust.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";

type Card = Extract<ServerMessage, { type: "tool_approval_request" }>;
type RuleReviewFrame = Extract<ServerMessage, { type: "network_rule_review" }>;

/** CONNECT through the proxy; resolves with the proxy's response head. */
function connectViaProxy(socketPath: string, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let head = "";
    socket.on("connect", () =>
      socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
    );
    socket.on("data", (chunk) => {
      head += chunk.toString();
      if (head.includes("\r\n\r\n")) socket.destroy();
    });
    socket.on("close", () => resolve(head));
    socket.on("error", reject);
  });
}

function fetchViaProxy(socketPath: string, url: URL): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: url.href }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

async function openRuleHarness(
  options: {
    originEnforcement?: boolean;
    checkpoint?: (stage: string) => void;
    /** The host's sign-in mode, read by the real Settings authority. */
    authMode?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "brain-rule-5687-"));
  mkdirSync(join(root, "context/policies"), { recursive: true });
  writeFileSync(join(root, "context/policies/governance.md"), "---\nschema_version: 1\n---\n");
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const writes = createGovernanceWrites(db, writer);
  const store = createActivityStore(db);
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  let owner = true;
  // The Settings clock, moved forward to let a review expire.
  let skew = 0;
  let checkpoint = options.checkpoint;
  const settings = createTrustSettings({
    root,
    db,
    writer,
    lock: createKeyedLock(),
    ...(options.originEnforcement === false ? {} : { originEnforcement: true as const }),
    // The host's own Settings authority, and a switch that ends this owner's sign-in.
    authority: (id) =>
      owner ? trustSettingsAuthority(db, options.authMode ?? "password")(id) : null,
    observe: async (_id, operation) => {
      await operation();
    },
    checkpoint: (stage) => checkpoint?.(stage),
    now: () => Date.now() + skew,
  });
  await settings.snapshot();
  const rules = createNetworkRecipientRules(settings);
  const backend = makeFakeBackend({ id: "claude" });
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    store,
    governance: writes,
    pricing: createModelPricing(resolveStandalonePricingConfig()),
  });
  const host = new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog,
    isPrincipalAuthorized: (id) => id === principal.id,
    originTrust: settings.live,
    safetyTrust: settings.live,
    networkRecipientRules: rules,
    activity: {
      store,
      stream: createActivityStream(store),
      governanceDb: db,
      governanceWrites: writes,
    },
  });
  const authorization = host.coordinator.openAuthorization({
    principalId: principal.id,
    valid: true,
    expiresAt: Number.MAX_SAFE_INTEGER,
  });
  const frames: ServerMessage[] = [];
  const ws = {
    send(text: string) {
      frames.push(JSON.parse(text) as ServerMessage);
    },
  };
  host.clients.add(ws, principal.id);
  const capabilities = {
    toolResolution: true,
    approvalUpdates: true,
    networkApprovalScopes: true,
    networkGrants: true,
  };
  host.clients.setCapabilities(ws as never, capabilities);
  const ctx = {
    host,
    ws,
    requireEcho: true,
    connection: { principal, authorization, capabilities },
  } as never;

  const turns: { stop(): Promise<void> }[] = [];
  const openTurn = async (turnId: string, sessionId: string, policy?: GovernancePolicyInput) => {
    const controller = new AbortController();
    const turn = {
      sessionId: null,
      turnId,
      principalId: principal.id,
      authorization,
      startedAt: Date.now(),
      abortController: controller,
      queue: [],
    } as unknown as RunningTurn;
    await writes.safetyBegin({
      turnId,
      bindingId: `binding-${turnId}`,
      sessionId: null,
      principalId: principal.id,
      backendId: backend.id,
      at: Date.now(),
    });
    await writes.safetyReady(turnId, backend.id, 1);
    const bridge: BackendBridge = await makeBridge(host, turn, {
      promptText: "Odysseus sails.",
      backendId: backend.id,
      bridgeToolPrefix: backend.id === "claude" ? "mcp__brain-ui__" : "",
    });
    bridge.emit({ type: "session_info", sessionId, isNew: true });
    turn.sessionId = sessionId;
    await catalog.settled!();
    const egress = await prepareTurnEgress({
      controller,
      turnId,
      sessionId: () => turn.sessionId,
      model: () => "claude-haiku-4-5",
      origin: "interactive",
      profile: "governed",
      policy: resolveGovernancePolicy(policy ?? { schema_version: 1 }),
      bridge,
      trust: settings.live,
      governanceDb: db,
      governanceWrites: writes,
      record: (event) => writes.record(event),
      networkRefusal: (id) => host.coordinator.networkRefusal(turnId, id),
      recipientRule: {
        available: () => rules.available(principal.id),
        commit: (principalId, confirm, binding, check) =>
          rules.commit(principalId, confirm, binding, check),
      },
    });
    const opened = {
      turn,
      egress,
      async stop() {
        controller.abort();
        egress.stop();
        await egress.settled();
      },
    };
    turns.push(opened);
    return opened;
  };
  const taint = (
    turnId: string,
    sessionId: string,
    source: "web_fetch" | "chat_attachment" = "web_fetch",
  ) =>
    writes.firstTaint({
      turnId,
      sessionId,
      actor: "interactive",
      model: null,
      profile: "governed",
      kind: "taint",
      payload: {
        source,
        tool: source === "web_fetch" ? "WebFetch" : null,
        detail: "https://untrusted.invalid/page",
        occurrence: occurrence(
          `binding-${turnId}`,
          "tool_web_input",
          `occ-${crypto.randomUUID().slice(0, 8)}`,
          "open",
        ),
      },
    });
  const cards = () => frames.filter((f): f is Card => f.type === "tool_approval_request");
  const latest = (toolUseId: string) => cards().findLast((c) => c.toolUseId === toolUseId)!;
  const reviews = () =>
    frames.filter((f): f is RuleReviewFrame => f.type === "network_rule_review");
  const resolutions = () =>
    frames.filter(
      (f): f is Extract<ServerMessage, { type: "tool_resolution" }> => f.type === "tool_resolution",
    );
  const prepare = async (card: Card) => {
    const before = reviews().length;
    await handleNetworkRulePrepare(ctx, {
      type: "network_rule_prepare",
      toolUseId: card.toolUseId,
      turnId: card.turnId,
      revision: card.revision,
    });
    return reviews().slice(before).at(-1)!;
  };
  const confirm = (
    card: Card,
    review: Pick<NetworkRuleReview, "requestId" | "reviewId" | "reviewedBytesHash">,
    extra: { channel?: "card" | "voice"; revision?: string } = {},
  ) =>
    handleToolApproval(ctx, {
      type: "tool_approval",
      toolUseId: card.toolUseId,
      turnId: card.turnId,
      channel: extra.channel ?? "card",
      revision: extra.revision ?? latest(card.toolUseId).revision,
      networkRule: {
        requestId: review.requestId,
        reviewId: review.reviewId,
        reviewedBytesHash: review.reviewedBytesHash,
      },
    });
  const policyRules = () => settings.live.read().rules;
  const egressRecords = () =>
    queryGovernanceEvents(db, { kinds: ["egress_connection"], limit: 100 }).map(
      (e) => e.payload as Record<string, unknown>,
    );
  return {
    root,
    db,
    writer,
    writes,
    host,
    principal,
    settings,
    rules,
    ctx,
    frames,
    openTurn,
    taint,
    cards,
    latest,
    reviews,
    resolutions,
    prepare,
    confirm,
    policyRules,
    egressRecords,
    advanceSettingsClock(ms: number) {
      skew += ms;
    },
    setOwner(value: boolean) {
      owner = value;
    },
    setCheckpoint(value: ((stage: string) => void) | undefined) {
      checkpoint = value;
    },
    async close() {
      for (const turn of turns) await turn.stop();
      settings.close();
      await host.close();
      authorization.release();
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("a Network card saves its host as a standing recipient rule (#5687)", () => {
  test("the confirmed rule admits the waiting tunnel as a rule admission, and a new tainted chat reaches the same selector with no card", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    const authority = `127.0.0.2:${island.port}`;
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, authority);
      await waitFor(() => h.cards().length === 1, "chat A raises a Network card");
      const card = h.cards()[0]!;
      expect(card.network, "RULE_OFFERED_ON_A_TAINTED_INTERACTIVE_CARD").toMatchObject({
        transport: "connect",
        recipientRule: true,
      });
      const frame = await h.prepare(card);
      expect(frame.review, "PREPARE_RETURNS_THE_EXACT_TUNNEL_REVIEW").toMatchObject({
        authority,
        selector: "tunnel_authority",
      });
      expect(h.policyRules(), "PREPARE_PUBLISHES_NOTHING").toEqual([]);
      expect(h.host.coordinator.pendingApprovals.has(card.toolUseId), "CARD_STAYS_PENDING").toBe(
        true,
      );

      await h.confirm(card, frame.review!);
      expect(await waiting, "WAITING_TUNNEL_ADMITTED").toStartWith("HTTP/1.1 200");
      const [rule] = h.policyRules();
      expect(rule, "SAVED_RULE_IS_RECIPIENT_ONLY").toMatchObject({
        label: NETWORK_RULE_LABEL,
        selector: { kind: "tunnel_authority", host: "127.0.0.2", port: island.port },
        incomingContent: false,
        recipientWhileRestricted: true,
      });
      expect(
        h.resolutions().find((r) => r.toolUseId === card.toolUseId),
        "CARD_RECEIPT_NAMES_THE_RULE",
      ).toMatchObject({ outcome: "granted", reason: `Always allowed · ${authority}` });
      await waitFor(
        () => h.egressRecords().some((r) => r.standingRecipient === true),
        "chat A's admission is recorded",
      );
      expect(
        h.egressRecords().find((r) => r.host === "127.0.0.2")?.recipientAdmission,
        "CHAT_A_ADMISSION_NAMES_THE_RULE",
      ).toMatchObject({ ruleId: rule!.id });

      const b = await h.openTurn("turn-b", "chat-b");
      await h.taint("turn-b", "chat-b");
      await h.writer.idle();
      const cardsBefore = h.cards().length;
      expect(
        await connectViaProxy(b.egress.socketPath, authority),
        "CHAT_B_ADMITTED_WITHOUT_A_CARD",
      ).toStartWith("HTTP/1.1 200");
      expect(h.cards().length, "CHAT_B_RAISES_NO_CARD").toBe(cardsBefore);
      await waitFor(
        () => h.egressRecords().filter((r) => r.standingRecipient === true).length === 2,
        "chat B's admission is recorded",
      );
      expect(
        h.egressRecords().filter((r) => r.standingRecipient === true),
        "CHAT_B_ADMISSION_NAMES_THE_RULE",
      ).toEqual([
        expect.objectContaining({
          recipientAdmission: expect.objectContaining({ ruleId: rule!.id }),
        }),
        expect.objectContaining({
          recipientAdmission: expect.objectContaining({ ruleId: rule!.id }),
        }),
      ]);
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("a different port or a plain-HTTP origin on the same host still asks; removing the rule in Settings makes the next connection ask again", async () => {
    const h = await openRuleHarness();
    const saved = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    const other = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    const authority = `127.0.0.2:${saved.port}`;
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, authority);
      await waitFor(() => h.cards().length === 1, "first card");
      const card = h.cards()[0]!;
      await h.confirm(card, (await h.prepare(card)).review!);
      expect(await waiting).toStartWith("HTTP/1.1 200");
      const ruleId = h.policyRules()[0]!.id;

      const b = await h.openTurn("turn-b", "chat-b");
      await h.taint("turn-b", "chat-b");
      await h.writer.idle();
      const portCards = h.cards().length;
      const otherPort = connectViaProxy(b.egress.socketPath, `127.0.0.2:${other.port}`);
      await waitFor(() => h.cards().length === portCards + 1, "another port asks");
      expect(h.cards().at(-1)!.input, "OTHER_PORT_ASKS").toMatchObject({ port: other.port });
      await handleNetworkRuleDeny(h, h.cards().at(-1)!);
      expect(await otherPort).toStartWith("HTTP/1.1 403");

      const httpCards = h.cards().length;
      const plain = fetchViaProxy(b.egress.socketPath, new URL(`http://${authority}/`));
      await waitFor(() => h.cards().length === httpCards + 1, "a plain-HTTP origin asks");
      expect(h.cards().at(-1)!.network, "PLAIN_HTTP_ORIGIN_ASKS").toMatchObject({
        transport: "http",
        scheme: "http",
        port: saved.port,
      });
      await handleNetworkRuleDeny(h, h.cards().at(-1)!);
      expect(await plain).toBe(403);

      // Remove the rule in Settings, as any other rule.
      const list = await h.settings.list(h.principal.id);
      const removal = await h.settings.prepare(h.principal.id, {
        version: 1,
        expectedTrustRevision: list.revision,
        expectedPolicyHash: list.policyHash,
        change: { action: "remove", ruleId },
      });
      await h.settings.commit(h.principal.id, {
        version: 1,
        requestId: removal.receipt.requestId,
        reviewId: removal.review.reviewId,
        reviewedBytesHash: removal.review.reviewedBytesHash,
      });
      expect(h.policyRules(), "RULE_REMOVED_IN_SETTINGS").toEqual([]);
      const removedCards = h.cards().length;
      const again = connectViaProxy(b.egress.socketPath, authority);
      await waitFor(() => h.cards().length === removedCards + 1, "the removed host asks again");
      expect(h.cards().at(-1)!.input, "REMOVED_RULE_ASKS_AGAIN").toMatchObject({
        port: saved.port,
        method: "CONNECT",
      });
      await handleNetworkRuleDeny(h, h.cards().at(-1)!);
      expect(await again).toStartWith("HTTP/1.1 403");
    } finally {
      saved.stop(true);
      other.stop(true);
      await h.close();
    }
  });

  test("the saved rule never makes the host a trusted source: a fetch from it in an untainted chat still taints", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    const authority = `127.0.0.2:${island.port}`;
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, authority);
      await waitFor(() => h.cards().length === 1, "card");
      await h.confirm(h.cards()[0]!, (await h.prepare(h.cards()[0]!)).review!);
      expect(await waiting).toStartWith("HTTP/1.1 200");

      const c = await h.openTurn("turn-c", "chat-c");
      await h.writer.idle();
      expect(sessionTaint(h.db, "turn-c", "chat-c"), "CHAT_C_STARTS_UNTAINTED").toBeNull();
      expect(await connectViaProxy(c.egress.socketPath, authority)).toStartWith("HTTP/1.1 200");
      await h.writer.idle();
      expect(
        sessionTaint(h.db, "turn-c", "chat-c"),
        "FETCH_FROM_RULE_HOST_STILL_TAINTS",
      ).toMatchObject({ source: "egress_connection" });
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("a failed rule publication admits nothing and the card says so", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      await waitFor(() => h.cards().length === 1, "card");
      const card = h.cards()[0]!;
      const review = (await h.prepare(card)).review!;
      h.setCheckpoint((stage) => {
        if (stage === "writing") throw new Error("injected publication failure");
      });
      await h.confirm(card, review);
      expect(await waiting, "FAILED_PUBLICATION_ADMITS_NOTHING").toStartWith("HTTP/1.1 403");
      expect(h.policyRules(), "FAILED_PUBLICATION_SAVES_NO_RULE").toEqual([]);
      expect(
        h.resolutions().find((r) => r.toolUseId === card.toolUseId),
        "CARD_REPORTS_THE_FAILURE",
      ).toMatchObject({
        outcome: "expired",
        expiryCause: "grant_storage_failed",
        reason: NETWORK_RULE_REFUSALS.not_saved,
      });
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("a commit that throws after the policy was published is read back from its receipt, never reported as not saved", async () => {
    for (const readable of [true, false]) {
      const h = await openRuleHarness();
      const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
      const commit = h.settings.commit.bind(h.settings);
      const commitSpy = spyOn(h.settings, "commit").mockImplementation(async (...args) => {
        await commit(...args);
        throw new Error("injected failure after publication");
      });
      const read = h.settings.read.bind(h.settings);
      const readSpy = spyOn(h.settings, "read").mockImplementation(async (...args) => {
        if (!readable) throw new Error("injected unreadable receipt");
        return read(...args);
      });
      try {
        const a = await h.openTurn("turn-a", "chat-a");
        await h.taint("turn-a", "chat-a");
        await h.writer.idle();
        const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
        await waitFor(() => h.cards().length === 1, "card");
        const card = h.cards()[0]!;
        await h.confirm(card, (await h.prepare(card)).review!);
        expect(h.policyRules(), `readable=${readable}: RULE_WAS_PUBLISHED`).toHaveLength(1);
        const resolution = () => h.resolutions().find((r) => r.toolUseId === card.toolUseId);
        if (readable) {
          // The durable receipt says committed and enforced: the published rule admits.
          expect(await waiting, "READ_BACK_RECEIPT_ADMITS_AS_THE_RULE").toStartWith("HTTP/1.1 200");
          expect(resolution(), "READ_BACK_RECEIPT_GRANTS").toMatchObject({ outcome: "granted" });
        } else {
          expect(await waiting, "UNREADABLE_RECEIPT_ADMITS_NOTHING").toStartWith("HTTP/1.1 403");
          await waitFor(() => resolution() !== undefined, "the card settles");
          expect(resolution(), "UNREADABLE_RECEIPT_SAYS_UNKNOWN").toMatchObject({
            outcome: "expired",
            reason: NETWORK_RULE_REFUSALS.unknown,
          });
        }
      } finally {
        commitSpy.mockRestore();
        readSpy.mockRestore();
        island.stop(true);
        await h.close();
      }
    }
  });

  test("new evidence caught at the publication fence publishes nothing and expires the card as a safety change, not a failed save", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      await waitFor(() => h.cards().length === 1, "card");
      const card = h.cards()[0]!;
      const review = (await h.prepare(card)).review!;
      // A new kind of untrusted input lands while the rule is being written.
      h.setCheckpoint(async (stage) => {
        if (stage !== "writing") return;
        h.setCheckpoint(undefined);
        await h.taint("turn-a", "chat-a", "chat_attachment");
        await h.writer.idle();
      });
      await h.confirm(card, review);
      expect(await waiting, "FENCED_CONFIRM_ADMITS_NOTHING").toStartWith("HTTP/1.1 403");
      expect(h.policyRules(), "FENCED_CONFIRM_PUBLISHES_NOTHING").toEqual([]);
      await waitFor(
        () => h.resolutions().some((r) => r.toolUseId === card.toolUseId),
        "the card settles",
      );
      expect(
        h.resolutions().find((r) => r.toolUseId === card.toolUseId),
        "FENCED_CONFIRM_IS_A_SAFETY_CHANGE",
      ).toMatchObject({
        outcome: "expired",
        expiryCause: "safety_changed",
        reason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
      });
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("a confirm whose review another saved rule made stale keeps its card pending and asks for a fresh review", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    const other = Bun.serve({ hostname: "127.0.0.3", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const first = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      const second = connectViaProxy(a.egress.socketPath, `127.0.0.3:${other.port}`);
      await waitFor(() => new Set(h.cards().map((c) => c.toolUseId)).size === 2, "two cards");
      const [one, two] = [...new Map(h.cards().map((c) => [c.toolUseId, c])).values()];
      // Both reviews prepared, then the first saved: the second's base is gone.
      const oneReview = (await h.prepare(one!)).review!;
      const staleReview = (await h.prepare(two!)).review!;
      await h.confirm(one!, oneReview);
      expect(await first).toStartWith("HTTP/1.1 200");
      const before = h.reviews().length;
      await h.confirm(two!, staleReview);
      expect(h.policyRules(), "STALE_CONFIRM_PUBLISHES_NOTHING").toHaveLength(1);
      expect(
        h.host.coordinator.pendingApprovals.has(two!.toolUseId),
        "STALE_CONFIRM_LEAVES_THE_CARD_PENDING",
      ).toBe(true);
      expect(h.reviews().slice(before), "STALE_CONFIRM_ASKS_FOR_A_FRESH_REVIEW").toEqual([
        expect.objectContaining({ toolUseId: two!.toolUseId, refused: { code: "review_stale" } }),
      ]);
      // A fresh review for the same card applies.
      const fresh = (await h.prepare(h.latest(two!.toolUseId))).review!;
      expect(fresh.requestId, "FRESH_REVIEW_IS_NEW").not.toBe(staleReview.requestId);
      await h.confirm(two!, fresh);
      expect(await second, "FRESH_REVIEW_ADMITS").toStartWith("HTTP/1.1 200");
      expect(h.policyRules()).toHaveLength(2);
    } finally {
      island.stop(true);
      other.stop(true);
      await h.close();
    }
  });

  test("a confirm whose review expired keeps its card pending and asks for a fresh review", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      await waitFor(() => h.cards().length === 1, "card");
      const card = h.cards()[0]!;
      const expired = (await h.prepare(card)).review!;
      // The confirm stays open past the review's 15 minutes.
      h.advanceSettingsClock(16 * 60_000);
      const before = h.reviews().length;
      await h.confirm(card, expired);
      expect(h.policyRules(), "EXPIRED_CONFIRM_PUBLISHES_NOTHING").toEqual([]);
      expect(
        h.host.coordinator.pendingApprovals.has(card.toolUseId),
        "EXPIRED_CONFIRM_LEAVES_THE_CARD_PENDING",
      ).toBe(true);
      expect(h.reviews().slice(before), "EXPIRED_CONFIRM_ASKS_FOR_A_FRESH_REVIEW").toEqual([
        expect.objectContaining({ toolUseId: card.toolUseId, refused: { code: "review_expired" } }),
      ]);
      const fresh = (await h.prepare(h.latest(card.toolUseId))).review!;
      expect(fresh.requestId, "EXPIRED_REVIEW_IS_NOT_REUSED").not.toBe(expired.requestId);
      await h.confirm(card, fresh);
      expect(await waiting, "FRESH_REVIEW_ADMITS").toStartWith("HTTP/1.1 200");
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("a confirm whose card was updated in place while its review was checked is redelivered, not applied", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      await waitFor(() => h.cards().length === 1, "card");
      const card = h.cards()[0]!;
      const review = (await h.prepare(card)).review!;
      // New untrusted input updates the card in place while its review is checked.
      const current = h.rules.current.bind(h.rules);
      const spy = spyOn(h.rules, "current").mockImplementation(async (...args) => {
        const verdict = await current(...args);
        await h.taint("turn-a", "chat-a", "chat_attachment");
        await h.writer.idle();
        await waitFor(
          () => h.latest(card.toolUseId).revision !== card.revision,
          "the card is updated in place",
        );
        return verdict;
      });
      const before = h.cards().length;
      try {
        await h.confirm(card, review, { revision: card.revision });
      } finally {
        spy.mockRestore();
      }
      expect(h.policyRules(), "OUTDATED_CONFIRM_PUBLISHES_NOTHING").toEqual([]);
      expect(
        h.host.coordinator.pendingApprovals.has(card.toolUseId),
        "OUTDATED_CONFIRM_LEAVES_THE_CARD_PENDING",
      ).toBe(true);
      expect(h.cards().length, "OUTDATED_CONFIRM_REDELIVERS_THE_CARD").toBeGreaterThan(before + 1);
      // Answered at the card's new revision, after its arming window, the same review applies.
      await Bun.sleep(600);
      await h.confirm(card, review);
      expect(await waiting, "CURRENT_CONFIRM_ADMITS").toStartWith("HTTP/1.1 200");
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("a tool_approval carrying a rule without its own prepare publishes nothing, admits nothing and leaves the card pending; so does a voice confirm", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const first = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      await waitFor(() => h.cards().length === 1, "card");
      const card = h.cards()[0]!;
      const forged = {
        requestId: "forged-request",
        reviewId: "forged-review",
        reviewedBytesHash: "0".repeat(64),
      };
      const redelivered = h.cards().length;
      await h.confirm(card, forged);
      expect(h.policyRules(), "UNPREPARED_CONFIRM_PUBLISHES_NOTHING").toEqual([]);
      expect(
        h.host.coordinator.pendingApprovals.has(card.toolUseId),
        "UNPREPARED_CONFIRM_LEAVES_THE_CARD_PENDING",
      ).toBe(true);
      expect(h.cards().length, "UNPREPARED_CONFIRM_REDELIVERS_THE_CARD").toBe(redelivered + 1);

      // A review prepared for another card never confirms this one.
      const second = connectViaProxy(a.egress.socketPath, `127.0.0.3:${island.port}`);
      await waitFor(() => new Set(h.cards().map((c) => c.toolUseId)).size === 2, "second card");
      const other = h.cards().find((c) => c.toolUseId !== card.toolUseId)!;
      const otherReview = (await h.prepare(other)).review!;
      await h.confirm(card, otherReview);
      expect(h.policyRules(), "ANOTHER_CARDS_REVIEW_PUBLISHES_NOTHING").toEqual([]);
      expect(h.host.coordinator.pendingApprovals.has(card.toolUseId)).toBe(true);

      // An ordinary Settings commit cannot publish a card's review either.
      // Settled by hand: `.rejects` on a ui.db worker reply hangs instead of failing.
      const settingsCommit = await h.settings
        .commit(h.principal.id, {
          version: 1,
          requestId: otherReview.requestId,
          reviewId: otherReview.reviewId,
          reviewedBytesHash: otherReview.reviewedBytesHash,
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(settingsCommit, "SETTINGS_COMMIT_REFUSES_A_CARD_REVIEW").toMatchObject({
        code: "request_conflict",
      });

      // Voice may deny; it may never grant, a rule included.
      const ownReview = (await h.prepare(card)).review!;
      await h.confirm(card, ownReview, { channel: "voice" });
      expect(h.policyRules(), "VOICE_CONFIRM_PUBLISHES_NOTHING").toEqual([]);
      expect(
        h.host.coordinator.pendingApprovals.has(card.toolUseId),
        "VOICE_CONFIRM_LEAVES_THE_CARD_PENDING",
      ).toBe(true);
      for (const pending of [card, other])
        await handleNetworkRuleDeny(h, h.latest(pending.toolUseId));
      expect(await first).toStartWith("HTTP/1.1 403");
      expect(await second).toStartWith("HTTP/1.1 403");
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("where Settings cannot publish, the choice is not offered and a forged confirm is refused with the card pending", async () => {
    for (const where of ["non-owner", "non-password", "no-origin-enforcement"] as const) {
      const h = await openRuleHarness(
        where === "no-origin-enforcement"
          ? { originEnforcement: false }
          : where === "non-password"
            ? { authMode: "token" }
            : {},
      );
      const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
      try {
        let prepared: NetworkRuleReview | undefined;
        if (where === "non-owner") {
          // A review prepared while the owner signed in, then the authority ends.
          prepared = await h.rules.prepare(h.principal.id, {
            toolUseId: "elsewhere",
            turnId: "elsewhere",
            destination: { transport: "connect", scheme: "connect", host: "127.0.0.2", port: 1 },
          });
          h.setOwner(false);
        }
        const a = await h.openTurn("turn-a", "chat-a");
        await h.taint("turn-a", "chat-a");
        await h.writer.idle();
        const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
        await waitFor(() => h.cards().length === 1, "card");
        const card = h.cards()[0]!;
        expect(card.network?.recipientRule, `${where}: CHOICE_NOT_OFFERED`).toBeUndefined();
        expect((await h.prepare(card)).refused, `${where}: PREPARE_REFUSED`).toBeDefined();
        await h.confirm(
          card,
          prepared ?? {
            requestId: "forged",
            reviewId: "forged",
            reviewedBytesHash: "0".repeat(64),
          },
        );
        expect(h.policyRules(), `${where}: FORGED_CONFIRM_PUBLISHES_NOTHING`).toEqual([]);
        expect(
          h.host.coordinator.pendingApprovals.has(card.toolUseId),
          `${where}: FORGED_CONFIRM_LEAVES_THE_CARD_PENDING`,
        ).toBe(true);
        await handleNetworkRuleDeny(h, h.latest(card.toolUseId));
        expect(await waiting).toStartWith("HTTP/1.1 403");
      } finally {
        island.stop(true);
        await h.close();
      }
    }
  });

  test("a confirm whose principal may no longer publish is refused at answer time, and the card stays answerable", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      await h.writer.idle();
      const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      await waitFor(() => h.cards().length === 1, "card");
      const card = h.cards()[0]!;
      expect(card.network?.recipientRule, "OFFERED_WHILE_THE_OWNER_MAY_PUBLISH").toBe(true);
      const review = (await h.prepare(card)).review!;
      // The sign-in ends between the review and its confirm.
      h.setOwner(false);
      const redelivered = h.cards().length;
      await h.confirm(card, review);
      expect(h.policyRules(), "ANSWER_TIME_REFUSAL_PUBLISHES_NOTHING").toEqual([]);
      expect(
        h.host.coordinator.pendingApprovals.has(card.toolUseId),
        "ANSWER_TIME_REFUSAL_LEAVES_THE_CARD_PENDING",
      ).toBe(true);
      expect(h.cards().length, "ANSWER_TIME_REFUSAL_REDELIVERS_THE_CARD").toBe(redelivered + 1);
      // Signed in again, the same reviewed confirm applies.
      h.setOwner(true);
      await h.confirm(card, review);
      expect(await waiting, "SAME_CARD_STILL_ANSWERABLE").toStartWith("HTTP/1.1 200");
      expect(h.policyRules()).toHaveLength(1);
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("publishing the rule withdraws a sibling outward card pending in another live turn with the trust-revision refusal", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    const outward = Bun.serve({ hostname: "127.0.0.4", port: 0, fetch: () => new Response("ok") });
    try {
      const a = await h.openTurn("turn-a", "chat-a");
      await h.taint("turn-a", "chat-a");
      const b = await h.openTurn("turn-b", "chat-b", {
        schema_version: 1,
        outward: { hosts: ["127.0.0.4"] },
      });
      await h.writer.idle();
      const sibling = fetchViaProxy(
        b.egress.socketPath,
        new URL(`http://127.0.0.4:${outward.port}/`),
      );
      await waitFor(() => h.cards().length === 1, "chat B's outward card");
      const outwardCard = h.cards()[0]!;
      expect(outwardCard.network, "SIBLING_IS_AN_OUTWARD_CARD").toBeUndefined();
      const waiting = connectViaProxy(a.egress.socketPath, `127.0.0.2:${island.port}`);
      await waitFor(() => h.cards().length === 2, "chat A's Network card");
      const card = h.cards()[1]!;
      await h.confirm(card, (await h.prepare(card)).review!);
      expect(await waiting).toStartWith("HTTP/1.1 200");
      await waitFor(
        () => h.resolutions().some((r) => r.toolUseId === outwardCard.toolUseId),
        "the sibling outward card settles",
      );
      expect(
        h.resolutions().find((r) => r.toolUseId === outwardCard.toolUseId),
        "SIBLING_WITHDRAWN_WITH_TRUST_REVISION_REFUSAL",
      ).toMatchObject({
        outcome: "expired",
        expiryCause: "safety_changed",
        reason: SAFETY_ADMISSION_REFUSALS.evidence_changed,
      });
      expect(await sibling).toBe(403);
    } finally {
      island.stop(true);
      outward.stop(true);
      await h.close();
    }
  });

  test("a turn's network counts include a card the saved rule settled in another chat, and count a connection that also needed an outward approval once (#6570)", async () => {
    const h = await openRuleHarness();
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("ok") });
    const outward = Bun.serve({ hostname: "127.0.0.4", port: 0, fetch: () => new Response("ok") });
    const authority = `127.0.0.2:${island.port}`;
    const counts = (sessionId: string) =>
      h.host
        .networkTurns!.frames(sessionId)
        .flatMap((frame) => frame.turns)
        .map(({ sites, exceptions }) => ({ sites, exceptions }));
    try {
      for (const id of ["turn-a", "turn-b", "turn-c"]) h.host.networkTurns!.begin(id);
      const a = await h.openTurn("turn-a", "chat-a");
      const b = await h.openTurn("turn-b", "chat-b");
      const c = await h.openTurn("turn-c", "chat-c", {
        schema_version: 1,
        outward: { hosts: ["127.0.0.4"] },
      });
      await h.taint("turn-a", "chat-a");
      await h.taint("turn-b", "chat-b");
      await h.taint("turn-c", "chat-c");
      await h.writer.idle();

      const url = new URL(`http://127.0.0.4:${outward.port}/`);
      const ask = async <T>(request: () => Promise<T>) => {
        const before = h.cards().length;
        const answer = request();
        await waitFor(() => h.cards().length > before, "a card");
        return { answer, card: h.cards().at(-1)! };
      };
      const approve = (card: ReturnType<typeof h.cards>[number], networkScope?: "once") =>
        handleToolApproval(h.ctx, {
          type: "tool_approval",
          toolUseId: card.toolUseId,
          turnId: card.turnId,
          ...(networkScope ? { networkScope } : {}),
          channel: "card",
        });
      const tainted = await ask(() => fetchViaProxy(c.egress.socketPath, url));
      expect(tainted.card.network, "the first card is for the untrusted input").toBeDefined();
      const outwardCard = await ask(async () => approve(tainted.card, "once"));
      expect(outwardCard.card.network, "the second is the outward approval").toBeUndefined();
      await approve(outwardCard.card);
      expect(await tainted.answer).toBe(200);
      expect(counts("chat-c"), "two cards, one connection").toEqual([
        { sites: [{ host: "127.0.0.4", once: 1 }], exceptions: [] },
      ]);

      const other = await ask(() => connectViaProxy(b.egress.socketPath, authority));
      const saving = await ask(() => connectViaProxy(a.egress.socketPath, authority));
      await h.confirm(saving.card, (await h.prepare(saving.card)).review!);
      expect(await saving.answer).toStartWith("HTTP/1.1 200");
      expect(await other.answer, "the rule lets the other chat's card through").toStartWith(
        "HTTP/1.1 200",
      );
      const byRule = [{ sites: [{ host: "127.0.0.2", rule: 1 }], exceptions: [] }];
      expect(counts("chat-a"), "the answer saved the rule").toEqual(byRule);
      expect(counts("chat-b"), "nobody answered; the rule allowed it").toEqual(byRule);
    } finally {
      island.stop(true);
      outward.stop(true);
      await h.close();
    }
  });
});

/** Deny a card through the real handler; its connection is refused. */
async function handleNetworkRuleDeny(
  h: Awaited<ReturnType<typeof openRuleHarness>>,
  card: Card,
): Promise<void> {
  const { handleToolDenial } = await import("../src/ws/handlers/tool-permission.js");
  await handleToolDenial(h.ctx, {
    type: "tool_denial",
    toolUseId: card.toolUseId,
    turnId: card.turnId,
    channel: "card",
    revision: card.revision,
    message: "Declined",
  });
}

describe("the rule a Network card saves is exact (#5687)", () => {
  test("only the exact tunnel matches: a subdomain, another port or a web origin on the same host does not", async () => {
    const h = await openRuleHarness();
    try {
      const review = await h.rules.prepare(h.principal.id, {
        toolUseId: "card",
        turnId: "turn",
        destination: { transport: "connect", scheme: "connect", host: "ithaca.example", port: 443 },
      });
      expect(review, "TUNNEL_REVIEW").toMatchObject({
        authority: "ithaca.example:443",
        selector: "tunnel_authority",
      });
      const receipt = await h.rules.commit(
        h.principal.id,
        review,
        { toolUseId: "card", turnId: "turn", authority: "ithaca.example:443" },
        () => {},
      );
      expect(receipt, "PUBLISHED_AND_ENFORCED").toMatchObject({
        publication: "proved",
        stage: "committed",
        enforcement: "enforced",
      });
      const live = h.settings.live.read();
      const match = (destination: {
        host: string;
        port: number;
        method: string;
        protocol?: string;
      }) => originTrustMatchSnapshot(live, destination, "recipientWhileRestricted", "0");
      expect(
        match({ host: "ithaca.example", port: 443, method: "CONNECT" }),
        "EXACT",
      ).not.toBeNull();
      expect(
        match({ host: "www.ithaca.example", port: 443, method: "CONNECT" }),
        "SUBDOMAIN",
      ).toBeNull();
      expect(match({ host: "ithaca.example", port: 8443, method: "CONNECT" }), "PORT").toBeNull();
      expect(
        match({ host: "ithaca.example", port: 443, method: "GET", protocol: "http:" }),
        "PLAIN_HTTP",
      ).toBeNull();
      expect(
        originTrustMatchSnapshot(
          live,
          { host: "ithaca.example", port: 443, method: "CONNECT" },
          "incomingContent",
          "0",
        ),
        "NEVER_A_SOURCE",
      ).toBeNull();
    } finally {
      await h.close();
    }
  });

  test("an existing rule for the same selector refuses as a conflict; a full policy refuses as such, never as a conflict", async () => {
    const policyWith = (count: number) => {
      const rules = Array.from({ length: count }, (_, i) => ({
        id: `odysseus-${i}`,
        label: "Ithaca harbour",
        selector: { kind: "tunnel_authority", host: `h${i}.ithaca.example`, port: 443 },
        incomingContent: true,
      }));
      writeFileSync(
        join(h.root, "context/policies/governance.md"),
        `---\nschema_version: 1\ntaint: ${JSON.stringify({ trusted_sources: rules })}\n---\n`,
      );
    };
    const refusal = (host: string) =>
      h.rules
        .prepare(h.principal.id, {
          toolUseId: "card",
          turnId: "turn",
          destination: { transport: "connect", scheme: "connect", host, port: 443 },
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
    const h = await openRuleHarness();
    try {
      // A source-only rule for the same tunnel: the owner changes that rule in Settings.
      policyWith(1);
      await h.settings.snapshot();
      expect(await refusal("h0.ithaca.example"), "SAME_SELECTOR_IS_A_CONFLICT").toMatchObject({
        code: "rule_conflict",
      });
      // At the rule limit, a new host is refused as a full policy.
      policyWith(256);
      await h.settings.snapshot();
      expect(await refusal("pylos.example"), "FULL_POLICY_IS_NOT_A_CONFLICT").toMatchObject({
        code: "rule_refused",
      });
    } finally {
      await h.close();
    }
  });

  test("asking again for one card reuses its review, so choose and cancel never fill the owner's pending Settings slots", async () => {
    const h = await openRuleHarness();
    try {
      const card = {
        toolUseId: "card",
        turnId: "turn",
        destination: {
          transport: "connect" as const,
          scheme: "connect" as const,
          host: "ithaca.example",
          port: 443,
        },
      };
      const first = await h.rules.prepare(h.principal.id, card);
      for (let round = 0; round < 40; round++)
        expect(
          (await h.rules.prepare(h.principal.id, card)).requestId,
          "SAME_CARD_REUSES_ITS_REVIEW",
        ).toBe(first.requestId);
      const pending = () =>
        (
          h.db
            .query("SELECT count(*) n FROM trust_settings_operations WHERE stage='prepared'")
            .get() as { n: number }
        ).n;
      expect(pending(), "ONE_PENDING_SLOT_PER_CARD").toBe(1);
      // Settings → Security can still prepare.
      const list = await h.settings.list(h.principal.id);
      const settingsReview = await h.settings.prepare(h.principal.id, {
        version: 1,
        expectedTrustRevision: list.revision,
        expectedPolicyHash: list.policyHash,
        change: {
          action: "create",
          rule: {
            id: "pylos",
            label: "Pylos harbour",
            selector: { kind: "web_origin", scheme: "https", host: "pylos.example", port: 443 },
          },
        },
      });
      await h.settings.commit(h.principal.id, {
        version: 1,
        requestId: settingsReview.receipt.requestId,
        reviewId: settingsReview.review.reviewId,
        reviewedBytesHash: settingsReview.review.reviewedBytesHash,
      });
      // The policy moved on: the earlier review would be stale, so a new one is prepared.
      expect(
        (await h.rules.prepare(h.principal.id, card)).requestId,
        "A_STALE_REVIEW_IS_NOT_REUSED",
      ).not.toBe(first.requestId);
    } finally {
      await h.close();
    }
  });

  test("an internationalised host is reviewed as its punycode host:port; any other spelling is not offered", () => {
    expect(
      networkRuleSelector({
        transport: "connect",
        scheme: "connect",
        host: "xn--bcher-kva.example",
        port: 443,
      }),
      "PUNYCODE_TUNNEL",
    ).toEqual({ kind: "tunnel_authority", host: "xn--bcher-kva.example", port: 443 });
    expect(
      networkRuleSelector({
        transport: "connect",
        scheme: "connect",
        host: "bücher.example",
        port: 443,
      }),
      "UNICODE_SPELLING_NOT_OFFERED",
    ).toBeNull();
    expect(
      networkRuleSelector({ transport: "http", scheme: "http", host: "ithaca.example", port: 80 }),
      "PLAIN_HTTP_IS_ITS_WEB_ORIGIN",
    ).toEqual({ kind: "web_origin", scheme: "http", host: "ithaca.example", port: 80 });
    expect(
      networkRuleSelector({ transport: "connect", scheme: "connect", host: "::1", port: 443 }),
      "IPV6_IS_BRACKETED",
    ).toEqual({ kind: "tunnel_authority", host: "[::1]", port: 443 });
  });

  test("only an owner signed in by password or passkey on a password-mode host may publish", () => {
    const root = mkdtempSync(join(tmpdir(), "brain-rule-auth-5687-"));
    const db = createUiDb(join(root, "ui.db"));
    try {
      const owner = createPrincipal(db, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const agent = createPrincipal(db, {
        authMethod: "delegated",
        label: "Mentor",
        createdBy: owner.id,
        ttlSeconds: 3600,
      });
      expect(trustSettingsAuthority(db, "password")(owner.id), "PASSWORD_OWNER").not.toBeNull();
      expect(trustSettingsAuthority(db, "password")(agent.id), "NON_OWNER_PRINCIPAL").toBeNull();
      for (const mode of ["none", "proxy", "tailscale", "token"])
        expect(trustSettingsAuthority(db, mode)(owner.id), `NON_PASSWORD_AUTH_${mode}`).toBeNull();
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
