/**
 * An operation is admitted only when its own live checks pass and then its
 * capability is available on fresh evidence (#3135). A newer live check
 * renews what the report says at once, in both directions (#3139).
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { workerHostBoundary } from "@schlessera/brain-host-runtime/internal";
import {
  CAPABILITY_REASONS,
  type CapabilityId,
  type ServerMessage,
  type SystemStatus,
} from "@schlessera/brain-ui-sdk/protocol";

import { createRuntimeStatus } from "../src/activity/runtime-status";
import { createActivityStore } from "../src/activity/store";
import { createStaticBackendRegistry } from "../src/agent/backend";
import { createApp } from "../src/app";
import type { CodeChangeHistory } from "../src/brain/code-change-history";
import * as referenceSource from "../src/brain/reference-source";
import * as referenceWorktrees from "../src/brain/reference-worktrees";
import type { TurnJournal } from "../src/brain/turn-journal";
import type { TurnReverts } from "../src/brain/turn-revert";
import { hostedCapabilityProbes, WORKER_EVIDENCE } from "../src/capabilities/hosted";
import * as resolver from "../src/capabilities/resolver";
import { createUiDb } from "../src/db/client";
import { createPrincipal } from "../src/db/principals";
import { createJournalRoutes } from "../src/routes/journal";
import { createTurnRevertRoutes } from "../src/routes/turn-revert";
import type { ConnectionState } from "../src/ws/dispatch";
import { prepareHandoff } from "../src/ws/handoff";
import { WsHost } from "../src/ws/host";
import { runSession } from "../src/ws/run-session";
import { createSessionCatalog } from "../src/ws/session-catalog";
import { makeFakeBackend } from "./helpers/fake-backend";
import { replaceNativeStartupAcquisitionForFixture } from "./helpers/fixture-native-startup";
import { createAppAttachmentRoot } from "./helpers/native-app-fixture";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture";
import { testAuthorization } from "./helpers/principal";
import { referencePoolDouble } from "./helpers/reference-pool-double";
import { createTestApp } from "./helpers/test-app";
import { testServerConfig } from "./helpers/test-config";

const DOWN = { ok: false, requirement: "unprivileged user namespaces are disabled" } as const;
const restore: (() => unknown)[] = [];
afterEach(async () => {
  for (const undo of restore.splice(0).reverse()) await undo();
});
const refuse = (id: CapabilityId) => {
  throw new resolver.CapabilityUnavailableError(id, "probe_timeout");
};

/** One WebSocket host with the real recorder and resolver, and a live check that answers `host.ok`. */
function hosted(backendId = "claude") {
  const db = createUiDb(":memory:"),
    principal = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3600,
    }),
    runtime = createRuntimeStatus(),
    order: string[] = [],
    frames: ServerMessage[] = [],
    state = { ok: true, starts: 0, refused: undefined as CapabilityId | undefined };
  const probe = spyOn(workerHostBoundary, "probe").mockImplementation(() => {
    order.push("live");
    return state.ok ? { ok: true } : DOWN;
  });
  const capabilities = resolver.createCapabilityResolver({
    mode: () => ({ mode: "hosted", reason: "fixture" }),
    generation: () => ({ brain: "ithaca", configuration: "one" }),
    probes: hostedCapabilityProbes({
      workerHost: () => runtime.snapshot().workerHost,
      nativeReady: async () => {},
      referencePool: null,
      worktrees: false,
      unattended: () => false,
    }),
  });
  runtime.onWorkerEvidence(() => capabilities.renew(WORKER_EVIDENCE));
  const backend = makeFakeBackend({
    id: backendId,
    capabilities: { autonomous: true },
    startTurn: async (request) => {
      state.starts++;
      request.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
    },
  });
  const host = new WsHost({
    brainPath: process.cwd(),
    registry: createStaticBackendRegistry([backend], backend.id),
    catalog: createSessionCatalog(() => db),
    activity: {
      store: createActivityStore(db, { writer: "capability-test" }),
      stream: { pump() {} } as never,
      runtime,
    },
    requireCapability: async (id, signal) => {
      order.push(id);
      if (state.refused === id) refuse(id);
      await capabilities.require(id, signal);
    },
  });
  const socket = { send: (data: string) => void frames.push(JSON.parse(data)) };
  host.clients.add(socket, principal.id);
  restore.push(async () => {
    host.close();
    await capabilities.close();
    db.close();
    probe.mockRestore();
  });
  return {
    state,
    order,
    frames,
    history: spyOn(backend, "getHistory"),
    handoff: async () => {
      createSessionCatalog(() => db).persistSessionStub(
        "source",
        "The voyage",
        backendId,
        backendId,
      );
      await prepareHandoff(
        host,
        socket,
        { type: "handoff_prepare", handoffId: "handoff", sourceSessionId: "source", turns: 1 },
        {
          authorization: testAuthorization(principal.id),
          principal,
          closed: false,
        } as ConnectionState,
      );
    },
    turns: () =>
      capabilities.report().capabilities.find((entry) => entry.id === "agent_turns")!.availability,
    turn: (posture?: "voice") =>
      runSession(host, {
        authorization: testAuthorization(principal.id),
        text: "Who mends the sails?",
        requestId: "voyage",
        attachments: [],
        ...(posture
          ? {
              source: "voice-conversation" as const,
              work: { posture, started() {}, settle() {} } as never,
            }
          : {}),
      }),
  };
}

describe("a hosted turn", () => {
  test.each([
    ["agent_turns", undefined, "claude"],
    ["agent_turns", undefined, "pi"],
    ["voice_tasks", "voice", "claude"],
  ] as const)(
    "asks for %s only after its live check, and is refused before any start",
    async (id, posture, backendId) => {
      const f = hosted(backendId);
      f.state.refused = id;
      await f.turn(posture);
      expect(f.order, "TURN_ASKS_AFTER_ITS_LIVE_CHECK").toEqual(["live", id]);
      expect(f.state.starts).toBe(0);
      // The turn's own fields: a new chat has no session yet.
      expect(
        f.frames.filter((frame) => frame.type === "error"),
        "HOSTED_TURN_REFUSAL_ON_THE_WIRE",
      ).toEqual([
        {
          type: "error",
          code: "CAPABILITY_UNAVAILABLE",
          message: CAPABILITY_REASONS.probe_timeout.message,
          requestId: "voyage",
          turnId: expect.any(String),
        },
      ]);
    },
  );

  test.each(["claude", "pi"])(
    "%s: its handoff summary asks the same, before any history is read",
    async (backendId) => {
      const f = hosted(backendId);
      f.state.refused = "agent_turns";
      await f.handoff();
      expect(f.order, "HANDOFF_ASKS_AFTER_ITS_LIVE_CHECK").toEqual(["live", "agent_turns"]);
      expect(f.history).not.toHaveBeenCalled();
      expect(f.frames, "HOSTED_HANDOFF_REFUSAL_ON_THE_WIRE").toEqual([
        {
          type: "handoff_draft",
          handoffId: "handoff",
          state: "failed",
          message: CAPABILITY_REASONS.probe_timeout.message,
        },
      ]);
    },
  );

  test("a refusal and a recovery each reach the report and the next turn at once", async () => {
    const f = hosted();
    await f.turn();
    expect([f.state.starts, f.turns()]).toEqual([1, "available"]);
    f.state.ok = false;
    await f.turn();
    // The live check's own refusal comes first, and keeps its own code.
    expect(f.frames.filter((frame) => frame.type === "error")).toEqual([
      expect.objectContaining({
        code: "BACKEND_REQUEST_ERROR",
        requestId: "voyage",
        failure: expect.objectContaining({ errorClass: "worker_host_unsupported" }),
      }),
    ]);
    expect([f.state.starts, f.turns()], "REFUSAL_REPLACES_THE_CACHED_PASS").toEqual([
      1,
      "unavailable",
    ]);
    // The capability is still recorded as unavailable when the live check passes again.
    f.state.ok = true;
    await f.turn();
    expect([f.state.starts, f.turns()], "RECOVERY_IS_NOT_BLOCKED_BY_THE_OLD_REFUSAL").toEqual([
      2,
      "available",
    ]);
  });
});

test("the server's report follows each worker record without another check", async () => {
  const t = await createTestApp();
  restore.push(() => t.teardown());
  const report = async () => {
    const { capabilityReport } = (await (await t.fetch("/api/status")).json()) as SystemStatus;
    return Object.fromEntries(
      capabilityReport!.capabilities.map((entry) => [entry.id, entry.availability]),
    );
  };
  const runtime = t.app.wsHost.activity!.runtime!;
  for (const [probe, availability] of [
    [{ ok: true }, "available"],
    [DOWN, "unavailable"],
    [{ ok: true }, "available"],
  ] as const) {
    runtime.recordWorkerHost!("ordinary", probe, "turn");
    expect(await report(), "REPORT_FOLLOWS_THE_LATEST_WORKER_RECORD").toMatchObject({
      agent_turns: availability,
      voice_tasks: availability,
      worker_isolation: availability,
      temporary_storage: availability,
    });
  }
});

describe("undo", () => {
  const OPERATION = "6d1f0c8e-2f51-4a0e-9a64-0f5f1c1a7e10";
  const post = (routes: { request: typeof fetch } | never, path: string, body: unknown) =>
    (routes as { request(path: string, init: RequestInit): Promise<Response> }).request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  async function routes(owned: boolean, available: boolean) {
    const { Hono } = await import("hono");
    const effects: string[] = [],
      asked: CapabilityId[] = [],
      requireCapability = async (id: CapabilityId) => {
        asked.push(id);
        if (!available) refuse(id);
      };
    const app = new Hono<any>();
    app.use("*", async (c, next) => {
      c.set("principal", { id: "odysseus", kind: "owner" });
      await next();
    });
    app.route(
      "/",
      createTurnRevertRoutes(
        {
          start: async () => (effects.push("turn"), { id: OPERATION }),
        } as unknown as TurnReverts,
        () => owned,
        requireCapability,
      ),
    );
    app.route(
      "/",
      createJournalRoutes({
        journal: {} as TurnJournal,
        codeHistory: {
          revert: async () => (effects.push("code"), { id: OPERATION }),
        } as unknown as CodeChangeHistory,
        owns: () => owned,
        requireCapability,
      }),
    );
    return { app: app as never, effects, asked };
  }
  const attempts = [
    ["/sessions/ithaca/turns/return/revert", { id: OPERATION }],
    [
      "/sessions/ithaca/turns/return/journal/code/revert",
      { id: OPERATION, checkout: "ithaca-ship" },
    ],
  ] as const;
  test.each(attempts)("%s changes nothing without native storage", async (path, body) => {
    const down = await routes(true, false);
    const response = await post(down.app, path, body);
    expect([response.status, await response.json()], "UNDO_ASKS_FOR_ITS_CAPABILITY").toEqual([
      503,
      expect.objectContaining({ error: "capability_unavailable", capabilityId: "undo" }),
    ]);
    expect(down.effects).toEqual([]);
    const up = await routes(true, true);
    expect((await post(up.app, path, body)).ok).toBe(true);
    expect([up.asked, up.effects.length]).toEqual([["undo"], 1]);
    // Another account's chat is not told whether this host can undo (#5939).
    const foreign = await routes(false, false);
    expect((await post(foreign.app, path, body)).status).not.toBe(503);
    expect(foreign.asked).toEqual([]);
  });
});

test("the server hands its resolver to each operation, and a local request asks after the live trust check", async () => {
  const create = resolver.createCapabilityResolver,
    asked: string[] = [],
    refused = new Set<CapabilityId>();
  const spy = spyOn(resolver, "createCapabilityResolver").mockImplementation((options) => {
    const real = create(options);
    return {
      ...real,
      async require(id, signal) {
        asked.push(id);
        if (refused.has(id)) refuse(id);
        return real.require(id, signal);
      },
    };
  });
  restore.push(() => spy.mockRestore());

  const t = await createTestApp();
  restore.push(() => t.teardown());
  await expect(
    t.app.wsHost.requireCapability!("managed_worktrees").then(() => "admitted"),
  ).rejects.toBeInstanceOf(resolver.CapabilityUnavailableError);
  asked.length = 0;
  refused.add("undo");
  for (const [path, body] of [
    ["revert", { id: "odysseus_wiring_001" }],
    [
      "journal/code/revert",
      { id: "6d1f0c8e-2f51-4a0e-9a64-0f5f1c1a7e10", checkout: "ithaca-ship" },
    ],
  ] as const)
    expect(
      (
        await t.fetch(`/api/sessions/ithaca/turns/return/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status,
      path,
    ).toBe(503);
  expect(asked, "UNDO_ROUTES_ARE_WIRED").toEqual(["undo", "undo"]);

  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-admission-"))),
    brain = join(root, "ithaca"),
    ran = join(root, "ran");
  restore.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(brain, "node_modules/.bin"), { recursive: true });
  mkdirSync(join(root, "state"));
  writeFileSync(
    join(brain, "node_modules/.bin/brain"),
    `#!/bin/sh\necho "$1" >> '${ran}'\necho '{"results":[]}'\n`,
    { mode: 0o755 },
  );
  const app = await createApp({
    config: testServerConfig(
      { brain, db: join(root, "state", "ui.db") },
      { BRAIN_UI_MODE: "local", BRAIN_UI_LOCAL_TRUST: brain },
    ),
  });
  restore.push(() => app.close());
  const get = (path: string) => app.fetch(new Request(`http://localhost${path}`));
  asked.length = 0;
  refused.add("repository_code");
  const response = await get("/api/brain/search?q=sails");
  expect([response.status, await response.json()], "LOCAL_REQUEST_ASKS_FOR_CODE").toEqual([
    503,
    expect.objectContaining({ capabilityId: "repository_code" }),
  ]);
  expect(asked).toEqual(["repository_code"]);
  // A route that needs none of the repository's code does not ask.
  expect((await get("/api/files/tree")).status).toBe(200);
  expect(asked).toHaveLength(1);
  expect(existsSync(ran) && (await Bun.file(ran).text()).includes("search")).toBe(false);
  refused.clear();
  expect((await get("/api/brain/search?q=sails")).status).toBe(200);
  expect(await Bun.file(ran).text()).toContain("search");
});

test("with a reference pool, the server hands its resolver to managed sources and worktrees", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-pool-"))),
    brain = join(root, "ithaca");
  restore.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(brain);
  const native = createNativeJournalFixture(brain, root),
    pool = referencePoolDouble(join(root, "pool"));
  native.client.poolStatus = () => pool.poolStatus();
  const broker = native.serve();
  restore.push(() => broker.close(), replaceNativeStartupAcquisitionForFixture());
  createAppAttachmentRoot(brain);

  const asked: string[] = [],
    ask: Record<string, resolver.RequireCapability | undefined> = {};
  const createResolver = resolver.createCapabilityResolver,
    createSources = referenceSource.createReferenceSources,
    createWorktrees = referenceWorktrees.createReferenceWorktrees;
  const spies = [
    spyOn(resolver, "createCapabilityResolver").mockImplementation((options) => ({
      ...createResolver(options),
      require: async (id) => refuse((asked.push(id), id)),
    })),
    spyOn(referenceSource, "createReferenceSources").mockImplementation((options) => {
      ask.sources = options.requireCapability;
      return createSources(options);
    }),
    spyOn(referenceWorktrees, "createReferenceWorktrees").mockImplementation((options) => {
      ask.worktrees = options.requireCapability;
      return createWorktrees(options);
    }),
  ];
  restore.push(() => spies.forEach((spy) => spy.mockRestore()));
  const app = await createApp({
    config: testServerConfig(
      { brain, db: join(root, "ui.db") },
      { BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath },
    ),
  });
  restore.push(() => app.close());
  for (const [service, id] of [
    ["sources", "managed_sources"],
    ["worktrees", "managed_worktrees"],
  ] as const) {
    expect(ask[service], `${service.toUpperCase()}_ASK_THE_RESOLVER`).toBeFunction();
    await expect(ask[service]!(id).then(() => "admitted")).rejects.toBeInstanceOf(
      resolver.CapabilityUnavailableError,
    );
  }
  expect(asked).toEqual(["managed_sources", "managed_worktrees"]);
});
