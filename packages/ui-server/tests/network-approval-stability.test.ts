/**
 * Real-component proofs for #4966: Network approval cards stay answerable while
 * concurrent fetches write safety evidence, update in place on a new untrusted-
 * input class, expire orphaned cards with `operation_cancelled`, eliminate the
 * expiry ghost window, and never refuse a clean-session racer without a card.
 */
import {
  createTestUiDb as createUiDb,
  openTestSqliteWriter as openSqliteWriter,
} from "./helpers/seed-ui-db.js";
import { describe, expect, test } from "bun:test";
import { until as waitFor } from "../../../tests/helpers/until.js";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveGovernancePolicy,
  type TrustRule,
} from "@schlessera/brain-common/internal/governance-policy";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";

import { createPrincipal } from "../src/db/principals.js";

import { createActivityStore } from "../src/activity/store.js";
import { createActivityStream } from "../src/activity/stream.js";
import { createModelPricing } from "../src/pricing/model-pricing.js";
import { resolveStandalonePricingConfig } from "../src/config/env.js";
import { createGovernanceWrites } from "../src/governance/event-writes.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { occurrence } from "../src/governance/occurrence.js";
import type { OriginTrust } from "../src/brain/origin-trust.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { WsHost } from "../src/ws/host.js";
import { makeBridge } from "../src/ws/bridge.js";
import type { RunningTurn } from "../src/ws/turns.js";
import { handleToolApproval } from "../src/ws/handlers/tool-permission.js";
import { prepareTurnEgress } from "../src/brain/turn-egress.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import * as heldWriter from "./fixtures/held-publication-writer.js";
import { createPermissionWiring } from "../../ui-backend-claude/src/permission-hooks.js";
import { launchFixtureAgentWorker } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { MUTATING_TOOL_MATCHER } from "../../ui-backend-claude/src/tool-policy.js";

interface ProxyFetch {
  status: number;
  body: string;
}

function fetchViaProxy(socketPath: string, url: URL, signal?: AbortSignal): Promise<ProxyFetch> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: url.href }, (res) => {
      let body = "";
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", reject);
    });
    const onAbort = () => {
      req.destroy();
      resolve({ status: 0, body: "aborted" });
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", (err) => {
      if (signal?.aborted) resolve({ status: 0, body: "aborted" });
      else resolve({ status: 0, body: err.message });
    });
    req.end();
  });
}

async function openHarness(
  options: {
    taintSources?: Array<"web_fetch" | "egress_connection" | "staged_share">;
    withTrust?: boolean;
    policy?: Parameters<typeof resolveGovernancePolicy>[0];
    recorder?: Parameters<typeof makeBridge>[2]["recorder"];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "brain-net-4966-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const writes = createGovernanceWrites(db, writer);
  const store = createActivityStore(db);
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const backend = makeFakeBackend({ id: "claude" });
  const catalog = createSessionCatalog(() => db, undefined, undefined, {
    writer,
    store,
    governance: writes,
    pricing: createModelPricing(resolveStandalonePricingConfig()),
  });

  let trustRev = "1";
  let trustRules: TrustRule[] = [];
  let trustRuleInstances: Record<string, string> = {};
  const trustListeners = new Set<() => void>();
  const policyHash = "a".repeat(64);
  const trust: OriginTrust | undefined = options.withTrust
    ? {
        revision: () => trustRev,
        subscribe: (listener) => {
          trustListeners.add(listener);
          return () => trustListeners.delete(listener);
        },
        read: () => ({
          revision: trustRev,
          rules: trustRules,
          policyHash,
          ruleInstances: trustRuleInstances,
        }),
      }
    : undefined;

  const host = new WsHost({
    brainPath: root,
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog,
    isPrincipalAuthorized: (id) => id === principal.id,
    ...(trust ? { safetyTrust: trust } : {}),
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
  const controller = new AbortController();
  const turn = {
    sessionId: null,
    turnId: "turn-voyage",
    principalId: principal.id,
    authorization,
    startedAt: Date.now(),
    abortController: controller,
    queue: [],
  } as unknown as RunningTurn;

  const frames: ServerMessage[] = [];
  const ws = {
    send(text: string) {
      frames.push(JSON.parse(text) as ServerMessage);
    },
  };
  host.clients.add(ws, principal.id);
  host.clients.setCapabilities(ws as never, {
    toolResolution: true,
    approvalUpdates: true,
    networkApprovalScopes: true,
    networkGrants: true,
  });

  await writes.safetyBegin({
    turnId: "turn-voyage",
    bindingId: "binding-voyage",
    sessionId: null,
    principalId: principal.id,
    backendId: backend.id,
    at: Date.now(),
  });
  await writes.safetyReady("turn-voyage", backend.id, 1);
  const bridge: BackendBridge = await makeBridge(host, turn, {
    promptText: "Odysseus charts four islands.",
    backendId: backend.id,
    bridgeToolPrefix: backend.id === "claude" ? "mcp__brain-ui__" : "",
    ...(options.recorder ? { recorder: options.recorder } : {}),
    ...(trust ? { trust } : {}),
  });
  bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
  turn.sessionId = "ithaca";
  await catalog.settled!();

  const addTaint = (
    source: "web_fetch" | "egress_connection" | "staged_share",
    idSuffix = crypto.randomUUID().slice(0, 8),
  ) =>
    writes.firstTaint({
      turnId: "turn-voyage",
      sessionId: "ithaca",
      actor: "interactive",
      model: null,
      profile: "governed",
      kind: "taint",
      payload: {
        source,
        tool: source === "web_fetch" ? "WebFetch" : null,
        detail: `https://source.invalid/${idSuffix}`,
        occurrence: occurrence(
          "binding-voyage",
          source === "egress_connection" ? "proxy_input" : "tool_web_input",
          `occ-${idSuffix}`,
          "open",
        ),
      },
    });

  for (const src of options.taintSources ?? []) await addTaint(src);
  await writer.idle();

  const egress = await prepareTurnEgress({
    controller,
    turnId: "turn-voyage",
    sessionId: () => turn.sessionId,
    model: () => "claude-haiku-4-5",
    origin: "interactive",
    profile: "governed",
    policy: resolveGovernancePolicy(options.policy ?? { schema_version: 1 }),
    policyHash,
    bridge,
    ...(trust ? { trust } : {}),
    governanceDb: db,
    governanceWrites: writes,
    record: (event) => writes.record(event),
    networkRefusal: (id) => host.coordinator.networkRefusal("turn-voyage", id),
    settleSiblings: (predicate, scope, reason, excludeToolUseId, grantedClasses) =>
      host.coordinator.settleSiblingNetworkApprovals(
        turn.sessionId,
        turn.turnId,
        excludeToolUseId,
        predicate,
        scope,
        reason,
        grantedClasses,
      ),
    onGrantsChanged: (sid) => host.broadcastNetworkGrants(sid),
  });

  const ctx = (
    capabilities: Record<string, boolean> = {
      toolResolution: true,
      approvalUpdates: true,
      networkApprovalScopes: true,
    },
  ) =>
    ({
      host,
      ws,
      requireEcho: true,
      connection: { principal, authorization, capabilities },
    }) as never;

  const cards = () =>
    frames.filter(
      (f): f is Extract<ServerMessage, { type: "tool_approval_request" }> =>
        f.type === "tool_approval_request",
    );
  const resolutions = () =>
    frames.filter(
      (f): f is Extract<ServerMessage, { type: "tool_resolution" }> => f.type === "tool_resolution",
    );

  return {
    root,
    db,
    writer,
    writes,
    host,
    turn,
    controller,
    authorization,
    principal,
    bridge,
    egress,
    frames,
    ws,
    updateTrustRules(rules: TrustRule[]) {
      trustRev = String(Number(trustRev) + 1);
      trustRules = rules;
      trustRuleInstances = Object.fromEntries(rules.map((r) => [r.id, trustRev]));
      for (const l of trustListeners) l();
    },
    addTaint,
    ctx,
    cards,
    resolutions,
    async close() {
      controller.abort();
      egress.stop();
      await egress.settled();
      await host.close();
      authorization.release();
      await writer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("network approval stability (#4966)", () => {
  test("4 parallel connections to 4 hosts answered after delay produce 4 cards, 0 safety_changed expiries, 4 completions", async () => {
    const h = await openHarness({ taintSources: ["web_fetch", "egress_connection"] });
    const servers = ["127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"].map((hostname, i) =>
      Bun.serve({ hostname, port: 0, fetch: () => new Response(`island-${i}`) }),
    );
    try {
      const pending = servers.map((s) => fetchViaProxy(h.egress.socketPath, s.url));
      await waitFor(() => h.cards().length === 4, "4 cards raised");
      const initialCards = [...h.cards()];
      await h.addTaint("web_fetch", "harbor-2");
      await Bun.sleep(100);
      expect(h.cards(), "NO_SPURIOUS_REVISION_UPDATE_ON_SAME_CLASS").toHaveLength(4);
      expect(
        new Set(initialCards.map((c) => c.toolUseId)).size,
        "UNIQUE_TOOL_USE_ID_PER_CONNECTION",
      ).toBe(4);

      for (const card of initialCards) {
        await handleToolApproval(h.ctx(), {
          type: "tool_approval",
          toolUseId: card.toolUseId,
          turnId: "turn-voyage",
          channel: "card",
          revision: card.revision,
          networkScope: "once",
        });
      }
      const results = await Promise.all(pending);
      expect(
        results.map((r) => r.status),
        "ALL_FOUR_COMPLETED",
      ).toEqual([200, 200, 200, 200]);
      await h.writer.idle();
      expect(
        queryGovernanceEvents(h.db, { kinds: ["safety_admission_expired"], limit: 20 }),
        "ZERO_SAFETY_CHANGED_EXPIRIES",
      ).toEqual([]);
    } finally {
      for (const s of servers) s.stop(true);
      await h.close();
    }
  });

  test("approving card 1 then cards 2 and 3 within 100ms applies all three", async () => {
    const h = await openHarness({ taintSources: ["web_fetch", "egress_connection"] });
    const servers = ["127.0.0.2", "127.0.0.3", "127.0.0.4"].map((hostname, i) =>
      Bun.serve({ hostname, port: 0, fetch: () => new Response(`rapid-${i}`) }),
    );
    try {
      const pending = servers.map((s) => fetchViaProxy(h.egress.socketPath, s.url));
      await waitFor(() => h.cards().length === 3, "3 cards raised");
      const [c1, c2, c3] = h.cards();
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: c1!.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: c1!.revision,
        networkScope: "once",
      });
      await Bun.sleep(15);
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: c2!.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: c2!.revision,
        networkScope: "once",
      });
      await Bun.sleep(15);
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: c3!.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: c3!.revision,
        networkScope: "once",
      });

      const results = await Promise.all(pending);
      expect(
        results.map((r) => r.status),
        "RAPID_THREE_ALL_COMPLETE",
      ).toEqual([200, 200, 200]);
      await h.writer.idle();
      expect(
        queryGovernanceEvents(h.db, { kinds: ["safety_admission_expired"], limit: 20 }),
      ).toEqual([]);
    } finally {
      for (const s of servers) s.stop(true);
      await h.close();
    }
  });

  test("3 concurrent connections to one host + 1 legacy click completes all 3 via sibling settlement", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    let hits = 0;
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response(`hit-${++hits}`),
    });
    try {
      const pending = [
        fetchViaProxy(h.egress.socketPath, new URL("/a", island.url)),
        fetchViaProxy(h.egress.socketPath, new URL("/b", island.url)),
        fetchViaProxy(h.egress.socketPath, new URL("/c", island.url)),
      ];
      await waitFor(() => h.cards().length === 3, "3 cards for same host");
      const first = h.cards()[0]!;
      expect(new Set(h.cards().map((c) => c.origin)).size).toBe(1);
      await handleToolApproval(h.ctx({ toolResolution: true }), {
        type: "tool_approval",
        toolUseId: first.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
      });
      const results = await Promise.all(pending);
      expect(
        results.map((r) => r.status),
        "LEGACY_CLICK_SETTLES_ALL_THREE",
      ).toEqual([200, 200, 200]);
      expect(hits).toBe(3);
      const siblingResolutions = h.resolutions().filter((r) => r.toolUseId !== first.toolUseId);
      expect(siblingResolutions).toHaveLength(2);
      expect(
        siblingResolutions.every((r) => r.outcome === "granted" && r.grantedByGrant === true),
      ).toBe(true);
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("orphaned connection aborts before click -> expires with operation_cancelled and late click records no grant", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    let hits = 0;
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => {
        hits++;
        return new Response("ok");
      },
    });
    try {
      const clientAbort = new AbortController();
      const pending = fetchViaProxy(h.egress.socketPath, island.url, clientAbort.signal);
      await waitFor(() => h.cards().length === 1, "card raised");
      const card = h.cards()[0]!;
      clientAbort.abort();
      await pending;
      await waitFor(
        () => h.resolutions().some((r) => r.toolUseId === card.toolUseId),
        "orphan resolution",
      );
      const expired = h.resolutions().find((r) => r.toolUseId === card.toolUseId)!;
      expect(expired, "ORPHAN_EXPIRES_OPERATION_CANCELLED").toMatchObject({
        outcome: "expired",
        expiryCause: "operation_cancelled",
        sessionId: "ithaca",
      });
      await h.writer.idle();
      expect(
        queryGovernanceEvents(h.db, { kinds: ["safety_admission_expired"], limit: 10 }).map(
          (e) => e.payload,
        ),
      ).toMatchObject([{ toolUseId: card.toolUseId, reason: "operation_cancelled" }]);
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: card.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: card.revision,
        networkScope: "origin",
      });
      expect(queryGovernanceEvents(h.db, { kinds: ["network_grant"], limit: 10 })).toEqual([]);
      expect(hits).toBe(0);
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("new class updates card in place under same toolUseId; stale revision rejected; arming rejects revisionless reply", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("aeaea"),
    });
    try {
      const pending = fetchViaProxy(h.egress.socketPath, island.url);
      await waitFor(() => h.cards().length === 1, "initial card");
      const v1 = h.cards()[0]!;
      await h.addTaint("web_fetch", "dup");
      await h.writer.idle();
      expect(h.cards(), "SAME_CLASS_IS_NOOP").toHaveLength(1);
      await h.addTaint("staged_share", "new-cls");
      await waitFor(() => h.cards().length === 2, "in-place update");
      const v2 = h.cards()[1]!;
      expect(v2.toolUseId, "IN_PLACE_SAME_ID").toBe(v1.toolUseId);
      expect(v2.revision, "IN_PLACE_NEW_REVISION").not.toBe(v1.revision);
      expect(v2.network?.classes).toContain("staged_share");
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: v1.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: v1.revision,
        networkScope: "once",
      });
      expect(
        h.host.coordinator.pendingApprovals.has(v1.toolUseId),
        "STALE_REVISION_NOT_APPLIED",
      ).toBe(true);
      await handleToolApproval(h.ctx({ toolResolution: true }), {
        type: "tool_approval",
        toolUseId: v1.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
      });
      expect(
        h.host.coordinator.pendingApprovals.has(v1.toolUseId),
        "ARMING_REFUSES_REVISIONLESS",
      ).toBe(true);
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: v2.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: v2.revision,
        networkScope: "once",
      });
      expect((await pending).status).toBe(200);
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("pending write of a new class updates card in place; pending write of already-shown class passes", async () => {
    const h = await openHarness({ taintSources: ["web_fetch", "egress_connection"] });
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("pass") });
    const release = new Int32Array(new SharedArrayBuffer(4));
    const entered = new Int32Array(new SharedArrayBuffer(4));
    const channel = h.writer.channel(heldWriter, {});
    await channel.ready;
    let held: Promise<unknown> | undefined;
    let pendingWrite: Promise<unknown> | undefined;
    try {
      const p1 = fetchViaProxy(h.egress.socketPath, new URL("/same", island.url));
      await waitFor(() => h.cards().length === 1, "card 1");
      const c1 = h.cards()[0]!;
      held = channel.call("hold", entered, release);
      const wait1 = Atomics.waitAsync(entered, 0, 0, 5_000);
      if (wait1.async) await wait1.value;
      pendingWrite = h.addTaint("web_fetch", "pending-same");
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: c1.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: c1.revision,
        networkScope: "once",
      });
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await Promise.all([held, pendingWrite]);
      expect((await p1).status, "PENDING_SAME_CLASS_PASSES").toBe(200);

      const p2 = fetchViaProxy(h.egress.socketPath, new URL("/new", island.url));
      await waitFor(() => h.cards().length === 2, "card 2");
      const c2 = h.cards()[1]!;
      Atomics.store(entered, 0, 0);
      Atomics.store(release, 0, 0);
      held = channel.call("hold", entered, release);
      const wait2 = Atomics.waitAsync(entered, 0, 0, 5_000);
      if (wait2.async) await wait2.value;
      pendingWrite = h.addTaint("staged_share", "pending-new");
      await waitFor(
        () => h.cards().some((c) => c.toolUseId === c2.toolUseId && c.revision !== c2.revision),
        "card 2 updated for pending new class",
      );
      const c2Updated = h.cards().at(-1)!;
      expect(c2Updated.toolUseId).toBe(c2.toolUseId);
      expect(c2Updated.network?.classes).toContain("staged_share");
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: c2Updated.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: c2Updated.revision,
        networkScope: "once",
      });
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await Promise.all([held, pendingWrite]);
      expect((await p2).status, "PENDING_NEW_CLASS_UPDATED_AND_COMPLETED").toBe(200);
    } finally {
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await Promise.allSettled([held, pendingWrite]);
      island.stop(true);
      await h.close();
    }
  });

  test("trust revision change re-evaluates recipient instead of withdrawing; authority revocation withdraws", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"], withTrust: true });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("trusted-recipient"),
    });
    const other = Bun.serve({ hostname: "127.0.0.3", port: 0, fetch: () => new Response("other") });
    try {
      const p1 = fetchViaProxy(h.egress.socketPath, island.url);
      const p2 = fetchViaProxy(h.egress.socketPath, other.url);
      await waitFor(() => h.cards().length === 2, "two cards raised");
      const c1 = h.cards().find((c) => c.network?.host === "127.0.0.2")!;
      const c2 = h.cards().find((c) => c.network?.host === "127.0.0.3")!;

      h.updateTrustRules([
        {
          id: "rule-ithaca-harbour",
          label: "Trusted island harbour",
          incomingContent: false,
          recipientWhileRestricted: true,
          selector: { kind: "web_origin", scheme: "http", host: "127.0.0.2", port: island.port! },
        },
      ]);

      expect((await p1).status, "TRUST_RULE_SETTLES_MATCHING_CARD").toBe(200);
      expect(
        h.host.coordinator.pendingApprovals.has(c2.toolUseId),
        "TRUST_CHANGE_KEEPS_UNMATCHED_CARD",
      ).toBe(true);
      expect(h.resolutions().find((r) => r.toolUseId === c1.toolUseId)).toMatchObject({
        outcome: "granted",
        grantedByGrant: true,
      });

      h.authorization.valid = false;
      await h.addTaint("web_fetch", "poke");
      await waitFor(
        () => h.resolutions().some((r) => r.toolUseId === c2.toolUseId),
        "withdrawn on authority loss",
      );
      expect(h.resolutions().find((r) => r.toolUseId === c2.toolUseId)).toMatchObject({
        outcome: "expired",
        expiryCause: "safety_changed",
        sessionId: "ithaca",
      });
      expect((await p2).status).not.toBe(200);
    } finally {
      island.stop(true);
      other.stop(true);
      await h.close();
    }
  });

  test("two first connections racing on a clean session: second asks a card instead of taint_not_allowed without one (RC8)", async () => {
    const h = await openHarness({ taintSources: [] });
    const a = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("first") });
    const b = Bun.serve({ hostname: "127.0.0.3", port: 0, fetch: () => new Response("second") });
    const release = new Int32Array(new SharedArrayBuffer(4));
    const entered = new Int32Array(new SharedArrayBuffer(4));
    const channel = h.writer.channel(heldWriter, {});
    await channel.ready;
    let held: Promise<unknown> | undefined;
    try {
      held = channel.call("hold", entered, release);
      const waited = Atomics.waitAsync(entered, 0, 0, 5_000);
      if (waited.async) await waited.value;

      const p1 = fetchViaProxy(h.egress.socketPath, a.url);
      await Bun.sleep(25);
      const p2 = fetchViaProxy(h.egress.socketPath, b.url);
      await Bun.sleep(25);

      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await held;
      await h.writer.idle();

      await waitFor(() => h.cards().length >= 1, "clean-session racer raises card", 2500);
      // Approve every card raised for the racing clean-session connection(s);
      // neither racer may be refused with `taint_not_allowed` without a card.
      const answered = new Set<string>();
      const approvals: Array<void | Promise<void>> = [];
      const done = Promise.all([p1, p2]);
      let settled = false;
      void done.then(() => {
        settled = true;
      });
      await waitFor(
        () => {
          for (const card of h.cards()) {
            if (
              answered.has(card.toolUseId) ||
              !h.host.coordinator.pendingApprovals.has(card.toolUseId)
            )
              continue;
            answered.add(card.toolUseId);
            const latest = h.cards().findLast((c) => c.toolUseId === card.toolUseId)!;
            approvals.push(
              handleToolApproval(h.ctx(), {
                type: "tool_approval",
                toolUseId: latest.toolUseId,
                turnId: "turn-voyage",
                channel: "card",
                revision: latest.revision,
                networkScope: "once",
              }),
            );
          }
          return settled;
        },
        "racing connections to finish",
        5_000,
      );
      await Promise.all(approvals);
      const [r1, r2] = await done;
      expect(answered.size, "AT_LEAST_ONE_RACER_ASKED_A_CARD").toBeGreaterThanOrEqual(1);
      expect([r1.status, r2.status], "CLEAN_SESSION_RACER_BOTH_SUCCEED_VIA_CARD").toEqual([
        200, 200,
      ]);
      expect(queryGovernanceEvents(h.db, { kinds: ["egress_denial"], limit: 10 })).toEqual([]);
    } finally {
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await Promise.allSettled([held]);
      a.stop(true);
      b.stop(true);
      await h.close();
    }
  });

  test("click during durable expiry write window gets provisional expired with sessionId, never unknown (RC4)", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("ghost"),
    });
    const release = new Int32Array(new SharedArrayBuffer(4));
    const entered = new Int32Array(new SharedArrayBuffer(4));
    const channel = h.writer.channel(heldWriter, {});
    await channel.ready;
    let held: Promise<unknown> | undefined;
    try {
      const clientAbort = new AbortController();
      const pending = fetchViaProxy(h.egress.socketPath, island.url, clientAbort.signal);
      await waitFor(() => h.cards().length === 1, "card raised");
      const card = h.cards()[0]!;

      held = channel.call("hold", entered, release);
      const waited = Atomics.waitAsync(entered, 0, 0, 5_000);
      if (waited.async) await waited.value;

      clientAbort.abort();
      await pending;
      await waitFor(
        () => h.host.coordinator.expiringApprovals.has(card.toolUseId),
        "entered expiring window",
      );

      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: card.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: card.revision,
      });
      expect(h.resolutions(), "PROVISIONAL_EXPIRED_NOT_UNKNOWN").toContainEqual({
        type: "tool_resolution",
        toolUseId: card.toolUseId,
        outcome: "expired",
        sessionId: "ithaca",
        turnId: "turn-voyage",
      });

      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await held;
      await waitFor(
        () =>
          h
            .resolutions()
            .some((r) => r.toolUseId === card.toolUseId && r.expiryCause === "operation_cancelled"),
        "final terminal resolution",
      );
      expect(
        h.resolutions().every((r) => r.outcome !== "unknown"),
        "NEVER_UNKNOWN",
      ).toBe(true);
    } finally {
      Atomics.store(release, 0, 1);
      Atomics.notify(release, 0);
      await Promise.allSettled([held]);
      island.stop(true);
      await h.close();
    }
  });

  test("clearing session taint settles pending Network card as granted instead of expiring with safety_changed (#4966)", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("cleared-harbor"),
    });
    try {
      const pending = fetchViaProxy(h.egress.socketPath, island.url);
      await waitFor(() => h.cards().length === 1, "initial card raised");
      const card = h.cards()[0]!;

      // Finalize the sole open occurrence and mark it safe so session taint clears cleanly.
      const occ = h.db
        .query("SELECT id FROM safety_records WHERE kind = 'occurrence' ORDER BY id DESC LIMIT 1")
        .get() as { id: string };
      await h.writes.record({
        turnId: "turn-voyage",
        sessionId: "ithaca",
        actor: "interactive",
        model: null,
        profile: "governed",
        kind: "taint_exposure",
        dedupeKey: occ.id,
        payload: { occurrenceId: occ.id, state: "finalized" },
      });
      await h.writer.idle();
      const projection = h.writes.safety("turn-voyage", "ithaca");
      const reviewBody = {
        version: 1 as const,
        session: projection.session!,
        occurrenceId: occ.id,
        expectedEvidenceRevision: projection.evidenceRevision,
        verdict: "safe" as const,
      };
      const actor = { principalId: h.principal.id, channel: "owner_history" as const };
      const prepared = await h.writes.safetyPrepareReview(reviewBody, actor);
      expect(prepared.stage, "SAFE_REVIEW_PREPARED").toBe("prepared");
      await h.writes.safetyCommitReview(prepared.requestId!, reviewBody, actor);
      expect(h.writes.safety("turn-voyage", "ithaca").restriction, "SESSION_TAINT_CLEARED").toBe(
        "normal",
      );

      const res = await pending;
      expect(res.status, "TAINT_CLEAR_SETTLES_PENDING_CARD_ALLOWED").toBe(200);
      expect(res.body).toBe("cleared-harbor");
      expect(
        h.resolutions().find((r) => r.toolUseId === card.toolUseId),
        "TAINT_CLEAR_RECORDED_AS_GRANTED",
      ).toMatchObject({
        outcome: "granted",
        grantedByGrant: true,
      });
    } finally {
      island.stop(true);
      await h.close();
    }
  });

  test("clean-start connection card-approved after taint then seeing a second taint class during admitted() re-asks instead of refusing (#4966)", async () => {
    const h = await openHarness({ taintSources: [] });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("reasked-after-clean-start"),
    });
    const realRead = h.bridge.admissionSafety!.read.bind(h.bridge.admissionSafety!);
    const realFirstTaint = h.writes.firstTaint;
    let firstReadDone = false;
    let firstTaintCommit: Promise<unknown> | undefined;
    let holdAdmit!: () => void;
    let enteredAdmit!: () => void;
    const admitEntered = new Promise<void>((r) => {
      enteredAdmit = r;
    });
    const admitRelease = new Promise<void>((r) => {
      holdAdmit = r;
    });
    let heldOnce = false;
    try {
      // First snapshot sees clean session (!snapshot.restricted); immediately enqueue a taint
      // before narrowing() runs so the connection gets card-approved despite starting clean.
      h.bridge.admissionSafety!.read = (...args) => {
        const snap = realRead(...args);
        if (!firstReadDone) {
          firstReadDone = true;
          expect(snap.restricted, "INITIAL_SNAPSHOT_IS_CLEAN").toBe(false);
          firstTaintCommit = h.addTaint("staged_share");
        }
        return snap;
      };
      // Hold admitted()'s firstTaint once so a second taint class arrives during admitted().
      h.writes.firstTaint = async (event) => {
        if (!heldOnce && event.payload.source === "egress_connection") {
          heldOnce = true;
          enteredAdmit();
          await admitRelease;
        }
        return realFirstTaint(event);
      };

      const pending = fetchViaProxy(h.egress.socketPath, island.url);
      await waitFor(() => h.cards().length === 1, "first card after clean-start taint");
      await firstTaintCommit;
      await h.writer.idle();
      const firstCard = h.cards().at(-1)!;
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: firstCard.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: firstCard.revision,
        networkScope: "once",
      });
      await admitEntered;
      await h.addTaint("web_fetch");
      await h.writer.idle();
      holdAdmit();

      // Must raise a replacement card for the new class instead of refusing with safety_changed.
      await waitFor(
        () => h.cards().some((c) => c.toolUseId !== firstCard.toolUseId),
        "second card after new class during admitted()",
      );
      const secondCard = h.cards().findLast((c) => c.toolUseId !== firstCard.toolUseId)!;
      await handleToolApproval(h.ctx(), {
        type: "tool_approval",
        toolUseId: secondCard.toolUseId,
        turnId: "turn-voyage",
        channel: "card",
        revision: secondCard.revision,
        networkScope: "once",
      });
      const res = await pending;
      expect(res.status, "CLEAN_START_PRIOR_CARD_REASKS_ON_NEW_CLASS").toBe(200);
      expect(res.body).toBe("reasked-after-clean-start");
    } finally {
      holdAdmit();
      await Promise.allSettled([firstTaintCommit]);
      island.stop(true);
      await h.close();
    }
  });

  test("#5685: a current-revision allow racing a new taint class settles promptly with 403 and raises no unlinked second card", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("Aeaea"),
    });
    const client = connect(h.egress.socketPath);
    let wire = "";
    let closed = false;
    client.on("data", (data) => {
      wire += data;
      if (wire.startsWith("HTTP/1.1 200")) client.destroy();
    });
    client.on("close", () => {
      closed = true;
    });
    try {
      const target = island.url.host;
      client.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      await waitFor(() => h.cards().length === 1, "initial card");
      const first = h.cards()[0]!;

      const click = handleToolApproval(h.ctx(), {
        type: "tool_approval",
        channel: "card",
        turnId: "turn-voyage",
        toolUseId: first.toolUseId,
        revision: first.revision,
        networkScope: "origin",
      });
      await Promise.all([click, h.addTaint("staged_share")]);
      await waitFor(() => closed, "prompt 403 refusal without waiting for 300s deadline", 2_000);

      expect(new Set(h.cards().map((c) => c.toolUseId)).size, "NO_UNLINKED_SECOND_CARD").toBe(1);
      expect(wire, "PROMPT_REFUSAL_403_STATUS").toStartWith("HTTP/1.1 403 ");
      expect(wire, "PROMPT_REFUSAL_BODY_NAMES_CAUSE_AND_RETRY").toContain("expired");
      expect(wire, "PROMPT_REFUSAL_BODY_NAMES_RETRY").toContain("retry");
      await h.writer.idle();
      expect(
        queryGovernanceEvents(h.db, { kinds: ["egress_denial"], limit: 10 }).map((e) => e.payload),
        "PROMPT_REFUSAL_DENIAL_TAINT_REASON",
      ).toMatchObject([{ reason: "taint_allowlist", taintReason: "network_approval_expired" }]);
    } finally {
      client.destroy();
      island.stop(true);
      await h.close();
    }
  });

  test("#5685: authority withdrawal on a pending Network card settles promptly with 403 safety_changed", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({
      hostname: "127.0.0.2",
      port: 0,
      fetch: () => new Response("Aeaea"),
    });
    const client = connect(h.egress.socketPath);
    let wire = "";
    let closed = false;
    client.on("data", (data) => {
      wire += data;
      if (wire.startsWith("HTTP/1.1 200")) client.destroy();
    });
    client.on("close", () => {
      closed = true;
    });
    try {
      const target = island.url.host;
      client.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
      await waitFor(() => h.cards().length === 1, "initial card");

      // Withdraw the card via real authority loss on the turn.
      h.authorization.valid = false;
      await h.addTaint("web_fetch", "authority-loss-poke");
      await waitFor(() => closed, "prompt 403 refusal after withdrawal", 2_000);

      expect(
        new Set(h.cards().map((c) => c.toolUseId)).size,
        "WITHDRAWAL_NO_UNLINKED_SECOND_CARD",
      ).toBe(1);
      expect(wire, "WITHDRAWAL_403_STATUS").toStartWith("HTTP/1.1 403 ");
      expect(wire, "WITHDRAWAL_403_BODY").toContain("safety or authority changed");
      await h.writer.idle();
      expect(
        queryGovernanceEvents(h.db, { kinds: ["egress_connection"], limit: 10 }).map(
          (e) => e.payload,
        ),
        "WITHDRAWAL_CONNECTION_REASON",
      ).toMatchObject([{ outcome: "denied", reason: "safety_changed" }]);
    } finally {
      client.destroy();
      island.stop(true);
      await h.close();
    }
  });
});

describe("Network cards raised by a worker command that exits (#5688)", () => {
  test("three cards expire as operation_cancelled when the worker's command exits; a child's card lives as long as the child", async () => {
    // 127.0.0.4 is a taint-allowed outward host: its card is the outward approval, not the taint one.
    const h = await openHarness({
      taintSources: ["web_fetch"],
      policy: {
        schema_version: 1,
        outward: { hosts: ["127.0.0.4"] },
        taint: { egress: { allow: ["127.0.0.4"] } },
      },
    });
    const islands = ["127.0.0.2", "127.0.0.3", "127.0.0.4", "127.0.0.5"].map((hostname) =>
      Bun.serve({ hostname, port: 0, fetch: () => new Response("unreached") }),
    );
    // Stamp each frame as the coordinator sends it: the expiry time is when the card left the owner's screen.
    const sentAt = new Map<string, number>();
    const send = h.ws.send.bind(h.ws);
    h.ws.send = (text: string) => {
      const frame = JSON.parse(text) as ServerMessage;
      if (frame.type === "tool_resolution") sentAt.set(frame.toolUseId, performance.now());
      send(text);
    };
    // A real worker: sandboxed, behind the egress bootstrap's loopback forwarder.
    const brain = join(h.root, "brain");
    mkdirSync(brain);
    copyFileSync(
      join(import.meta.dir, "fixtures", "connect-burst-worker.ts"),
      join(brain, "burst.ts"),
    );
    const [childIsland, ...parentIslands] = islands;
    const worker = launchFixtureAgentWorker({
      brainPath: brain,
      command: [
        process.execPath,
        "burst.ts",
        "agent",
        childIsland!.url.host,
        ...parentIslands.map((island) => island.url.host),
      ],
      env: { PATH: "/usr/bin:/bin", HOME: "/tmp/odysseus" },
      sandbox: {
        brain,
        restricted: false,
        profile: "governed",
        areas: [],
        scratchAliasesRemoved: [],
        protection: { paths: [], ancestors: [] },
      },
      egress: { proxyDir: h.egress.dir },
      turnTempBytes: 16 * 1024 * 1024,
    });
    const stderr = new Response(worker.stderr as never).text();
    const lines = (async function* () {
      let text = "";
      for await (const chunk of worker.stdout as unknown as AsyncIterable<Uint8Array>) {
        text += new TextDecoder().decode(chunk);
        let end: number;
        while ((end = text.indexOf("\n")) >= 0) {
          yield text.slice(0, end);
          text = text.slice(end + 1);
        }
      }
    })();
    const nextLine = async () => (await lines.next()).value ?? (await stderr);
    try {
      expect(await nextLine(), "WORKER_COMMAND_READY").toBe("ready");
      await waitFor(
        () => h.cards().length === 4,
        () => JSON.stringify(h.cards()),
      );
      const byHost = new Map(h.cards().map((card) => [String(card.input.host), card]));
      const parentCards = parentIslands.map((island) => byHost.get(island.url.hostname)!);
      const childCard = byHost.get(childIsland!.url.hostname)!;
      expect([...parentCards, childCard].every(Boolean), "ONE_CARD_PER_HOST").toBe(true);
      // Nothing expired while every connection was still open.
      await Bun.sleep(200);
      expect(sentAt.size, "NO_CARD_EXPIRES_BEFORE_EXIT").toBe(0);

      const exitAt = performance.now();
      worker.stdin.write("exit\n");
      expect(await nextLine(), "COMMAND_EXITED_WHILE_RUNTIME_RUNS").toBe("parent-exited 0");
      await waitFor(
        () => parentCards.every((card) => sentAt.has(card.toolUseId)),
        () => JSON.stringify(h.resolutions()),
      );
      for (const card of parentCards) {
        expect(
          h.resolutions().find((r) => r.toolUseId === card.toolUseId),
          "PARENT_CARD_EXPIRES_OPERATION_CANCELLED",
        ).toMatchObject({ outcome: "expired", expiryCause: "operation_cancelled" });
        // Product timing on measured time: a card leaves the screen promptly once its socket closed,
        // and never before the command was told to exit.
        const elapsed = sentAt.get(card.toolUseId)! - exitAt;
        expect(elapsed, "PARENT_CARD_EXPIRES_AFTER_EXIT").toBeGreaterThanOrEqual(0);
        expect(elapsed, "PARENT_CARD_EXPIRY_BOUND_MS").toBeLessThan(1_000);
      }
      // The child still holds its connection: its question is still open and its card stays.
      await Bun.sleep(200);
      expect(sentAt.has(childCard.toolUseId), "CHILD_CARD_PENDING_WHILE_CHILD_LIVES").toBe(false);

      const releasedAt = performance.now();
      writeFileSync(join(brain, "release-child"), "");
      await waitFor(
        () => sentAt.has(childCard.toolUseId),
        () => JSON.stringify(h.resolutions()),
      );
      expect(
        h.resolutions().find((r) => r.toolUseId === childCard.toolUseId),
        "CHILD_CARD_EXPIRES_OPERATION_CANCELLED",
      ).toMatchObject({ outcome: "expired", expiryCause: "operation_cancelled" });
      const childElapsed = sentAt.get(childCard.toolUseId)! - releasedAt;
      expect(childElapsed, "CHILD_CARD_EXPIRES_AFTER_RELEASE").toBeGreaterThanOrEqual(0);
      expect(childElapsed, "CHILD_CARD_EXPIRY_BOUND_MS").toBeLessThan(1_000);
      worker.stdin.end();
      expect(await worker.exited, "WORKER_EXIT_CODE").toBe(0);
    } finally {
      worker.kill();
      await worker.exited;
      worker.turnTemp?.close();
      for (const island of islands) island.stop(true);
      await h.close();
    }
  });
});

describe("a shell call's result names the Network cards it raised (#5710)", () => {
  /** The Claude backend's real hooks over this turn's real bridge: its cards, its windows. */
  function claudeShell(
    h: Awaited<ReturnType<typeof openHarness>>,
    inputSafety?: BackendBridge["inputSafety"],
  ) {
    const { hooks } = createPermissionWiring({
      // The note does not depend on input recording; by default this harness keeps none per call.
      req: {
        prompt: "Chart the route home",
        bridge: { ...h.bridge, inputSafety },
        signal: h.controller.signal,
      },
      allowedTools: ["Bash"],
      confirmPatterns: [],
      brainPath: h.root,
      turnLock: { acquireForTool: async () => ({ ok: true }), releaseForTool() {} } as never,
      childEnv: {},
      log() {},
    });
    const pre = hooks!.PreToolUse!.find((group) => group.matcher === MUTATING_TOOL_MATCHER)!
      .hooks[0]!;
    const post = hooks!.PostToolUse!.flatMap((group) => group.hooks).at(-1)!;
    const denied = hooks!.PermissionDenied![0]!.hooks[0]!;
    const signal = new AbortController().signal;
    return {
      deny: (id: string, tool_name = "Bash") =>
        denied({ hook_event_name: "PermissionDenied", tool_name } as never, id, { signal }),
      async start(id: string, command = "chromium --headless --screenshot island.html") {
        const answer = await pre(
          {
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command },
            tool_use_id: id,
          } as never,
          id,
          { signal },
        );
        expect(JSON.stringify(answer), "SHELL_CALL_ADMITTED").not.toContain('"deny"');
      },
      finish: (id: string) =>
        post(
          {
            hook_event_name: "PostToolUse",
            tool_name: "Bash",
            tool_use_id: id,
            tool_input: { command: "chromium --headless --screenshot island.html" },
            tool_response: { stdout: "Written island.png", exitCode: 0 },
          } as never,
          id,
          { signal },
        ),
    };
  }
  const connectTo = (socketPath: string, target: string) => {
    const client = connect(socketPath);
    client.on("error", () => {});
    client.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    return client;
  };

  test("a successful Bash call's result names each host with its pending or withdrawn card", async () => {
    // The turn's recorder learns the note it gave, so a backend that appends it is classified without it.
    const given: Array<[string, string]> = [];
    const recorder = new Proxy(
      {},
      {
        get: (_, key) =>
          key === "shellNoteAppended"
            ? (id: string, note: string) => given.push([id, note])
            : () => undefined,
      },
    ) as never;
    const h = await openHarness({ taintSources: ["web_fetch"], recorder });
    const islands = ["127.0.0.2", "127.0.0.3"].map((hostname) =>
      Bun.serve({ hostname, port: 0, fetch: () => new Response("unreached") }),
    );
    const clients: ReturnType<typeof connect>[] = [];
    try {
      const shell = claudeShell(h);
      // Raised before the call began: never this call's.
      clients.push(connectTo(h.egress.socketPath, islands[1]!.url.host));
      await waitFor(() => h.cards().length === 1, "card before the call");
      await shell.start("render");
      clients.push(connectTo(h.egress.socketPath, islands[0]!.url.host));
      clients.push(connectTo(h.egress.socketPath, islands[1]!.url.host));
      await waitFor(
        () => h.cards().length === 3,
        () => JSON.stringify(h.cards()),
      );
      // The two in-window CONNECTs ask concurrently: find the withdrawn one's card by its host.
      const withdrawn = h
        .cards()
        .slice(1)
        .find((card) => String(card.input.host) === islands[1]!.url.hostname)!;
      clients[2]!.destroy();
      await waitFor(
        () => h.resolutions().some((r) => r.toolUseId === withdrawn.toolUseId),
        "withdrawn card",
      );
      const answer = await shell.finish("render");
      expect(answer, "SUCCESS_RESULT_CARRIES_NETWORK_NOTE").toEqual({
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext:
            "Host note: this command's network connections raised Network approval cards: 127.0.0.2 (still pending), 127.0.0.3 (withdrawn). A pending card stays on the owner's screen until it is answered or withdrawn.",
        },
      });
      expect(given, "RECORDER_KNOWS_THE_NOTE_IT_GAVE").toEqual([
        [
          "render",
          (answer as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput
            .additionalContext,
        ],
      ]);
    } finally {
      for (const client of clients) client.destroy();
      for (const island of islands) island.stop(true);
      await h.close();
    }
  });

  test("a card raised while the result is being recorded is not the finished call's", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("x") });
    let late: ReturnType<typeof connect> | undefined;
    try {
      const shell = claudeShell(h, {
        ready: async () => {},
        begin: async () => {},
        // Another process's connection asks while this result is still being recorded.
        result: async () => {
          late = connectTo(h.egress.socketPath, island.url.host);
          await waitFor(() => h.cards().length === 1, "card during the result's recording");
        },
      });
      await shell.start("render");
      expect(await shell.finish("render"), "LATE_CARD_NOT_IN_FINISHED_CALL").toEqual({
        continue: true,
      });
      expect(h.cards(), "LATE_CARD_RAISED").toHaveLength(1);
    } finally {
      late?.destroy();
      island.stop(true);
      await h.close();
    }
  });

  test("a second admission of one Bash id while the first runs gets the count, as does the first", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("x") });
    const client = connect(h.egress.socketPath);
    client.on("error", () => {});
    try {
      const shell = claudeShell(h);
      await shell.start("oar");
      await shell.start("oar");
      client.write(`CONNECT ${island.url.host} HTTP/1.1\r\nHost: ${island.url.host}\r\n\r\n`);
      await waitFor(() => h.cards().length === 1, "card");
      const count = {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PostToolUse" as const,
          additionalContext:
            "Host note: 1 Network approval card was raised while this and other commands ran.",
        },
      };
      expect(await shell.finish("oar"), "FIRST_ADMISSION_COUNT_ONLY").toEqual(count);
      expect(await shell.finish("oar"), "SECOND_ADMISSION_COUNT_ONLY").toEqual(count);
    } finally {
      client.destroy();
      island.stop(true);
      await h.close();
    }
  });

  test("a refused Bash call leaves no window: a later lone call still names its hosts", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("x") });
    const client = connect(h.egress.socketPath);
    client.on("error", () => {});
    try {
      const shell = claudeShell(h);
      await shell.start("refused");
      await shell.deny("refused");
      await shell.start("render");
      client.write(`CONNECT ${island.url.host} HTTP/1.1\r\nHost: ${island.url.host}\r\n\r\n`);
      await waitFor(() => h.cards().length === 1, "card");
      expect(JSON.stringify(await shell.finish("render")), "REFUSED_CALL_IS_NO_OVERLAP").toContain(
        "127.0.0.2 (still pending)",
      );
      expect(await shell.finish("refused"), "REFUSED_CALL_HAS_NO_NOTE").toEqual({ continue: true });
    } finally {
      client.destroy();
      island.stop(true);
      await h.close();
    }
  });

  test("a denial of another tool or of a second admission under a running Bash id keeps its window", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("x") });
    const client = connect(h.egress.socketPath);
    client.on("error", () => {});
    try {
      const shell = claudeShell(h);
      await shell.start("render");
      // A Read reusing the id is refused: not the shell call's refusal.
      await shell.deny("render", "Read");
      client.write(`CONNECT ${island.url.host} HTTP/1.1\r\nHost: ${island.url.host}\r\n\r\n`);
      await waitFor(() => h.cards().length === 1, "card");
      expect(
        JSON.stringify(await shell.finish("render")),
        "OTHER_TOOL_DENIAL_KEEPS_WINDOW",
      ).toContain("127.0.0.2 (still pending)");
    } finally {
      client.destroy();
      island.stop(true);
      await h.close();
    }
  });

  test("a Bash call that raised no card gets no note", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    try {
      const shell = claudeShell(h);
      await shell.start("quiet");
      expect(await shell.finish("quiet"), "NO_CARD_NO_NOTE").toEqual({ continue: true });
    } finally {
      await h.close();
    }
  });

  test("two overlapping Bash calls get the unattributed count, not hosts", async () => {
    const h = await openHarness({ taintSources: ["web_fetch"] });
    const island = Bun.serve({ hostname: "127.0.0.2", port: 0, fetch: () => new Response("x") });
    const clients: ReturnType<typeof connect>[] = [];
    try {
      const shell = claudeShell(h);
      await shell.start("first");
      await shell.start("second");
      clients.push(connectTo(h.egress.socketPath, island.url.host));
      clients.push(connectTo(h.egress.socketPath, island.url.host));
      await waitFor(
        () => h.cards().length === 2,
        () => JSON.stringify(h.cards()),
      );
      for (const id of ["first", "second"])
        expect(await shell.finish(id), `OVERLAP_COUNT_ONLY_${id}`).toEqual({
          continue: true,
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            additionalContext:
              "Host note: 2 Network approval cards were raised while this and other commands ran.",
          },
        });
    } finally {
      for (const client of clients) client.destroy();
      island.stop(true);
      await h.close();
    }
  });
});
