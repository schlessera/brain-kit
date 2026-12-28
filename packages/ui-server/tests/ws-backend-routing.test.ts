import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { resolveTurnTarget } from "../src/ws/routing";
import type { WSContext } from "../src/ws/clients";
import { makeFakeBackend } from "./helpers/fake-backend";
import { createSessionCatalog } from "../src/ws/session-catalog";
import {
  closeDb,
  getDb,
  handleClientMessage,
  removeDbFile,
  resetForTests,
  setBackendsForTests,
  testRegistry,
  useTestDb,
} from "./helpers/test-host";
import { until as waitFor } from "../../../tests/helpers/until";
import { hostBrain } from "./helpers/host-brain";

const catalog = createSessionCatalog(() => getDb());

const TEST_DB = `/tmp/brain-ui-ws-routing-${process.pid}.db`;

beforeEach(() => {
  closeDb();
  removeDbFile(TEST_DB);
  useTestDb(TEST_DB);
  resetForTests();
});

afterEach(() => {
  resetForTests();
  closeDb();
  removeDbFile(TEST_DB);
});

function insertSession(id: string, providerId: string | null, backendId: string | null) {
  getDb()
    .prepare(
      `INSERT INTO sessions
       (id, title, created_at, last_active_at, provider_id, backend_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, id, 1, 2, providerId, backendId);
}

describe("resolveTurnTarget", () => {
  test("new sessions route to the requested profile owner", async () => {
    const claude = makeFakeBackend({ id: "claude" });
    const gemini = makeFakeBackend({ id: "gemini" });
    setBackendsForTests([claude, gemini], "claude");

    const target = await resolveTurnTarget(testRegistry(), catalog, undefined, "gemini");

    expect(target.backend).toBe(gemini);
    expect(target.profileId).toBe("gemini");
  });

  test("resumed sessions route by stored backend_id and keep stored profile", async () => {
    const claude = makeFakeBackend({ id: "claude" });
    const gemini = makeFakeBackend({ id: "gemini" });
    setBackendsForTests([claude, gemini], "claude");
    insertSession("resume-gemini", "gemini", "gemini");

    const target = await resolveTurnTarget(testRegistry(), catalog, "resume-gemini", "claude");

    expect(target.backend).toBe(gemini);
    expect(target.profileId).toBe("gemini");
  });

  test("legacy NULL backend_id resumes on the default backend", async () => {
    const claude = makeFakeBackend({ id: "claude" });
    const gemini = makeFakeBackend({ id: "gemini" });
    setBackendsForTests([claude, gemini], "claude");
    insertSession("legacy", "claude", null);

    const target = await resolveTurnTarget(testRegistry(), catalog, "legacy", "gemini");

    expect(target.backend).toBe(claude);
    expect(target.profileId).toBe("claude");
  });

  test("a stored profile no longer offered by its backend is omitted", async () => {
    const claude = makeFakeBackend({ id: "claude" });
    const gemini = makeFakeBackend({ id: "gemini" });
    setBackendsForTests([claude, gemini], "claude");
    insertSession("stale-profile", "removed", "gemini");

    const target = await resolveTurnTarget(testRegistry(), catalog, "stale-profile", "claude");

    expect(target.backend).toBe(gemini);
    expect(target.profileId).toBeUndefined();
  });
});

describe("websocket backend routing", () => {
  test("a new Gemini turn starts on Gemini and persists its backend id", async () => {
    const starts: Array<{ profileId?: string }> = [];
    const claude = makeFakeBackend({ id: "claude" });
    const gemini = makeFakeBackend({
      id: "gemini",
      async startTurn(request) {
        starts.push({ profileId: request.profileId });
        request.bridge.emit({
          type: "session_info",
          sessionId: "new-gemini",
          isNew: true,
          providerId: "gemini",
        });
        request.bridge.emit({
          type: "result",
          sessionId: "new-gemini",
          costUsd: 0,
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
      },
    });
    setBackendsForTests([claude, gemini], "claude");
    const ws: WSContext = { send() {} };

    await handleClientMessage(ws, {
      type: "chat_message",
      text: "Use Gemini",
      providerId: "gemini",
    });
    await waitFor(() => starts.length === 1);
    await waitFor(
      () =>
        getDb().query("SELECT backend_id FROM sessions WHERE id = ?").get("new-gemini") !== null,
    );

    const row = getDb()
      .query("SELECT provider_id AS providerId, backend_id AS backendId FROM sessions WHERE id = ?")
      .get("new-gemini") as { providerId: string; backendId: string };
    expect(starts).toEqual([{ profileId: "gemini" }]);
    expect(row).toEqual({ providerId: "gemini", backendId: "gemini" });
  });

  test("session_resume loads history from the stored backend owner", async () => {
    const claudeCalls: string[] = [];
    const geminiCalls: string[] = [];
    const claude = makeFakeBackend({
      id: "claude",
      historyCalls: claudeCalls,
    });
    const gemini = makeFakeBackend({
      id: "gemini",
      histories: {
        "resume-history": [{ role: "assistant", content: "Gemini history", toolCalls: [] }],
      },
      historyCalls: geminiCalls,
    });
    setBackendsForTests([claude, gemini], "claude");
    insertSession("resume-history", "gemini", "gemini");
    const sent: ServerMessage[] = [];
    const ws: WSContext = {
      send(data) {
        sent.push(JSON.parse(data) as ServerMessage);
      },
    };

    await handleClientMessage(ws, {
      type: "session_resume",
      sessionId: "resume-history",
    });

    expect(geminiCalls).toEqual(["resume-history"]);
    expect(claudeCalls).toEqual([]);
    const history = sent.find((message) => message.type === "session_history");
    expect(history?.type === "session_history" && history.messages[0].content).toBe(
      "Gemini history",
    );
  });

  test("follow-up capabilities and calls come from the running turn backend", async () => {
    let geminiStarted = false;
    const followUps: string[] = [];
    const claude = makeFakeBackend({
      id: "claude",
      capabilities: { followUp: false },
    });
    const gemini = makeFakeBackend({
      id: "gemini",
      capabilities: { followUp: true },
      async startTurn(request) {
        request.bridge.emit({
          type: "session_info",
          sessionId: "running-gemini",
          isNew: true,
          providerId: "gemini",
        });
        geminiStarted = true;
        await new Promise<void>((resolve) => {
          request.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
      async followUp(request) {
        followUps.push(request.prompt);
      },
    });
    setBackendsForTests([claude, gemini], "claude");
    const ws: WSContext = { send() {} };

    await handleClientMessage(ws, {
      type: "chat_message",
      text: "Start",
      providerId: "gemini",
    });
    await waitFor(() => geminiStarted);
    await handleClientMessage(ws, {
      type: "chat_message",
      text: "Live follow-up",
      sessionId: "running-gemini",
    });
    await waitFor(() => followUps.length === 1);

    expect(followUps).toEqual(["Live follow-up"]);
  });

  test("resolveRunBilling reuses provider resolved by resolveTurnTarget without repeating listAllProviders (#6083)", async () => {
    const { resolveRunBilling } = await import("../src/ws/session-run/billing.js");
    const claude = makeFakeBackend({
      id: "claude",
      profiles: [{ id: "claude-sonnet", label: "Sonnet", model: "claude-sonnet-4" }],
    });
    setBackendsForTests([claude], "claude");
    const registry = testRegistry();
    let listCalls = 0;
    const origList = registry.listAllProviders.bind(registry);
    registry.listAllProviders = async (opts) => {
      listCalls++;
      return origList(opts);
    };
    const target = await resolveTurnTarget(registry, catalog, undefined, "claude-sonnet");
    expect(listCalls, "ROUTING_LISTS_PROVIDERS_ONCE").toBe(1);
    expect(target.provider?.id).toBe("claude-sonnet");

    const billing = await resolveRunBilling(
      registry,
      target.backend.id,
      target.profileId,
      target.provider,
    );
    expect(listCalls, "BILLING_REUSES_ROUTED_PROVIDER_WITHOUT_RELIST").toBe(1);
    expect(billing).toMatchObject({ profileId: "claude-sonnet", model: "claude-sonnet-4" });
  });

  test("resolveRunBilling returns undefined when profileBilling returns undefined even with resolvedProvider", async () => {
    const { resolveRunBilling } = await import("../src/ws/session-run/billing.js");
    const claude = makeFakeBackend({
      id: "claude",
      profiles: [{ id: "odysseus-sonnet", label: "Sonnet", model: "claude-sonnet-4" }],
    });
    setBackendsForTests([claude], "claude");
    const registry = testRegistry();
    const resolvedProvider = {
      id: "odysseus-sonnet",
      label: "Sonnet",
      backendId: "claude",
      model: "claude-sonnet-4",
      billingMode: "api" as const,
      pricingRoute: "direct" as const,
    };
    registry.profileBilling = async () => undefined;
    expect(
      await resolveRunBilling(registry, "claude", "odysseus-sonnet", resolvedProvider),
      "PROFILE_BILLING_UNDEFINED_NOT_MASKED",
    ).toBeUndefined();

    // Existing profile with no billing classification returns {} (not undefined) and keeps provider metadata.
    registry.profileBilling = async () => ({});
    expect(
      await resolveRunBilling(registry, "claude", "odysseus-sonnet", resolvedProvider),
      "PROFILE_BILLING_EMPTY_OBJECT_KEEPS_PROVIDER",
    ).toEqual({
      profileId: "odysseus-sonnet",
      model: "claude-sonnet-4",
      pricingRoute: "direct",
    });
  });

  test("queued follow-up turn refreshes provider metadata instead of reusing stale slot.resolvedProvider", async () => {
    const { spyOn } = await import("bun:test");
    const billingModule = await import("../src/ws/session-run/billing.js");
    const { WsHost } = await import("../src/ws/host.js");
    const { handleChatMessage } = await import("../src/ws/run-session.js");
    const { createActivityStore } = await import("../src/activity/store.js");
    const { createActivityStream } = await import("../src/activity/stream.js");
    const { testAuthorization } = await import("./helpers/principal.js");
    const observedBilling: Array<Awaited<ReturnType<typeof billingModule.resolveRunBilling>>> = [];
    const origResolveRunBilling = billingModule.resolveRunBilling;
    const billingSpy = spyOn(billingModule, "resolveRunBilling").mockImplementation(
      async (...args) => {
        const result = await origResolveRunBilling(...args);
        observedBilling.push(result);
        return result;
      },
    );
    let currentModel = "claude-sonnet-4-5";
    let currentRoute: "direct" | "openrouter" = "direct";
    let currentBilling: "api" | "subscription" = "api";
    let turn1Entered!: () => void;
    const turn1Started = new Promise<void>((resolve) => {
      turn1Entered = resolve;
    });
    let releaseTurn1!: () => void;
    const turn1Gate = new Promise<void>((resolve) => {
      releaseTurn1 = resolve;
    });
    let turns = 0;
    const backend = makeFakeBackend({
      id: "claude",
      capabilities: { followUp: false },
      profiles: [{ id: "odysseus-sonnet", label: "Sonnet", model: currentModel }],
      async startTurn(req) {
        turns++;
        req.bridge.emit({
          type: "session_info",
          sessionId: "ithaca-queued",
          isNew: turns === 1,
          providerId: "odysseus-sonnet",
        });
        if (turns === 1) {
          turn1Entered();
          await turn1Gate;
        }
        req.bridge.emit({
          type: "result",
          sessionId: "ithaca-queued",
          outcome: "success",
          costUsd: 0,
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
      },
    });
    setBackendsForTests([backend], "claude");
    const baseRegistry = testRegistry();
    let listCalls = 0;
    const dynamicRegistry = {
      ...baseRegistry,
      async listAllProviders() {
        listCalls++;
        return [
          {
            id: "odysseus-sonnet",
            label: "Sonnet",
            backendId: "claude",
            model: currentModel,
            billingMode: currentBilling,
            pricingRoute: currentRoute,
          },
        ];
      },
      async profileBilling() {
        return { billingMode: currentBilling };
      },
    };
    const store = createActivityStore(getDb());
    const stream = createActivityStream(store);
    const host = new WsHost({
      brainPath: hostBrain(),
      registry: dynamicRegistry,
      catalog,
      activity: { store, stream },
    });
    const ws: WSContext = { send() {} };
    const authorization = testAuthorization("odysseus");
    try {
      await handleChatMessage(host, ws, {
        authorization,
        text: "First voyage",
        attachments: [],
        providerId: "odysseus-sonnet",
      });
      await turn1Started;
      // Queue follow-up on the same session & profile while turn 1 is running.
      await handleChatMessage(host, ws, {
        authorization,
        sessionId: "ithaca-queued",
        text: "Second voyage",
        attachments: [],
      });
      // Simulate profile refresh (after PROFILE_MEMO_MS or invalidateProfiles) before turn 2 starts.
      currentModel = "claude-sonnet-4-6";
      currentRoute = "openrouter";
      currentBilling = "subscription";
      releaseTurn1();
      await waitFor(() => turns === 2 && host.turnTasks.size === 0);
      const rows = getDb()
        .query(
          "SELECT attrs FROM activity_spans WHERE parent_span_id IS NULL AND session_id = ? ORDER BY started_at ASC, rowid ASC",
        )
        .all("ithaca-queued") as Array<{ attrs: string | null }>;
      const rootAttrs = rows.map((row) => {
        const attrs = row.attrs ? (JSON.parse(row.attrs) as Record<string, unknown>) : {};
        return {
          route: attrs["brain.pricing_route"],
          billing: attrs["brain.billing_mode"],
        };
      });
      // Turn 1 reused routing's listAllProviders result; turn 2 refreshed via listAllProviders.
      expect(listCalls, "QUEUED_FOLLOWUP_RELISTS_PROVIDERS").toBe(2);
      expect(observedBilling, "QUEUED_FOLLOWUP_REFRESHES_RESOLVED_BILLING").toEqual([
        {
          profileId: "odysseus-sonnet",
          model: "claude-sonnet-4-5",
          billingMode: "api",
          pricingRoute: "direct",
        },
        {
          profileId: "odysseus-sonnet",
          model: "claude-sonnet-4-6",
          billingMode: "subscription",
          pricingRoute: "openrouter",
        },
      ]);
      expect(rootAttrs, "QUEUED_FOLLOWUP_REFRESHES_PROVIDER_METADATA").toEqual([
        { route: "direct", billing: "api" },
        { route: "openrouter", billing: "subscription" },
      ]);
    } finally {
      billingSpy.mockRestore();
      releaseTurn1();
      host.close();
      stream.close();
    }
  });
});
