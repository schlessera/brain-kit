import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import * as hostRuntime from "@schlessera/brain-host-runtime/internal";
import {
  consumeWorkerHostQualification,
  invalidateWorkerHostOnLaunchFailure,
} from "@schlessera/brain-host-runtime";
import {
  prepareWorkerSandbox,
  workerHostBoundary,
  WorkerHostError,
  type WorkerHostProbeOptions,
  type WorkerHostQualificationHandoff,
} from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { createClaudeBackend, defineProfiles } from "@schlessera/brain-backend-claude";
import { admitPiWorker } from "../../ui-backend-pi/src/worker-launch.js";
import * as workerHostModule from "../src/agent/worker-host.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createActivityStore } from "../src/activity/store.js";
import { createRuntimeStatus } from "../src/activity/runtime-status.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal, revokePrincipal } from "../src/db/principals.js";
import { createInboxBudget } from "../src/inbox/budget.js";
import { createInboxStore } from "../src/inbox/store.js";
import { runAutonomousTurn } from "../src/inbox/autonomous-turn.js";
import { createSessionCatalog } from "../src/ws/session-catalog.js";
import { prepareHandoff } from "../src/ws/handoff.js";
import { runSession } from "../src/ws/run-session.js";
import { WsHost } from "../src/ws/host.js";
import type { ConnectionState } from "../src/ws/dispatch.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { createFixtureWorkerStartupView } from "../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { testAuthorization } from "./helpers/principal.js";
import { mockQualifiedIdentityHelper } from "./helpers/qualified-identity-helper.js";

const ROOT = resolve(import.meta.dir, "../../..");
const native = process.platform === "linux" && Boolean(Bun.which("bwrap"));
const MiB = 1024 * 1024;
const cleanupDirs: string[] = [];
const cleanups: Array<() => void> = [];

const originalApiKey = process.env.CLAUDE_SHARED_PROBE_TEST_KEY;
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalHelper = process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  if (originalApiKey === undefined) delete process.env.CLAUDE_SHARED_PROBE_TEST_KEY;
  else process.env.CLAUDE_SHARED_PROBE_TEST_KEY = originalApiKey;
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
  if (originalHelper === undefined) delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
  else process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = originalHelper;
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createBrainFixture() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/odysseus-shared-probe-"));
  cleanupDirs.push(root);
  const brain = join(root, "brain");
  const state = join(root, "state");
  const config = join(root, "config");
  const home = join(root, "home");
  mkdirSync(join(brain, "notes"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(config, { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(config, "settings.json"), "{}");
  return { root, brain, state, config, home };
}

function makeSpawningClaudeBackend(
  f: ReturnType<typeof createBrainFixture>,
  opts: {
    sessionId?: string;
    onOutput?: (text: string) => void;
    onRequest?: (req: StartTurnRequest) => StartTurnRequest | void;
    onSpawnError?: (error: unknown) => Promise<void> | void;
    sandbox?: hostRuntime.WorkerSandbox;
  } = {},
) {
  process.env.CLAUDE_SHARED_PROBE_TEST_KEY = "sk-ant-api03-odysseus";
  process.env.CLAUDE_CONFIG_DIR = f.config;
  const profiles = defineProfiles([
    { id: "api", label: "API", apiKeyEnv: "CLAUDE_SHARED_PROBE_TEST_KEY", source: "declared" },
  ]);
  const queryFn = ((params: { options: { spawnClaudeCodeProcess?: Function } }) => {
    return (async function* () {
      const spawn = params.options.spawnClaudeCodeProcess!;
      const child = spawn({
        command: "/bin/sh",
        args: ["-c", "printf ithaca"],
        env: { CLAUDE_CONFIG_DIR: f.config, HOME: f.home },
        signal: new AbortController().signal,
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.stdin.end();
      let code: number | null;
      try {
        code = await new Promise<number | null>((resolveExit, rejectExit) => {
          child.once("exit", (exitCode: number | null) => resolveExit(exitCode));
          child.once("error", rejectExit);
        });
      } catch (error) {
        await opts.onSpawnError?.(error);
        throw error;
      }
      expect(code).toBe(0);
      opts.onOutput?.(out);
      yield {
        type: "result",
        subtype: "success",
        session_id: opts.sessionId ?? "11111111-1111-4111-8111-111111111111",
        is_error: false,
        result: "Ithaca reached",
        duration_ms: 1,
        num_turns: 1,
      };
    })();
  }) as unknown as typeof query;
  const backend = createClaudeBackend({ brainPath: f.brain, profiles, queryFn, log: () => {} });
  const origStartTurn = backend.startTurn.bind(backend);
  backend.startTurn = (req) => {
    const adjusted = opts.onRequest?.(req) ?? req;
    return origStartTurn(
      opts.sandbox && !adjusted.workerSandbox
        ? { ...adjusted, workerSandbox: opts.sandbox }
        : adjusted,
    );
  };
  return backend;
}

describe("hosted Claude single-turn shared worker-host probe (#4398)", () => {
  test.skipIf(!native)(
    "matching hosted Claude turn uses 2 real namespace probes (admission + launch) while preserving exact launch options, and two distinct turns each qualify afresh",
    async () => {
      const f = createBrainFixture();
      const calls: Array<{ brainPath: string; options: WorkerHostProbeOptions | undefined }> = [];
      const origProbeAsync = workerHostBoundary.probeAsync.bind(workerHostBoundary);
      const probeSpy = spyOn(workerHostBoundary, "probeAsync").mockImplementation(
        async (brainPath, options) => {
          calls.push({ brainPath, options: options ? { ...options } : undefined });
          return origProbeAsync(brainPath, options);
        },
      );
      cleanups.push(() => probeSpy.mockRestore());

      const outputs: string[] = [];
      const sandbox = prepareWorkerSandbox(f.brain, { profile: "governed", areas: [] });
      const backend = makeSpawningClaudeBackend(f, {
        sandbox,
        onOutput: (text) => outputs.push(text),
      });

      const db = createUiDb(":memory:");
      const principal = createPrincipal(db, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const authorization = testAuthorization(principal.id);
      const store = createActivityStore(db, { writer: "shared-probe-test" });
      const runtime = createRuntimeStatus();
      const catalog = createSessionCatalog(() => db);
      const host = new WsHost({
        brainPath: f.brain,
        registry: createStaticBackendRegistry([backend], backend.id),
        catalog,
        activity: { store, stream: { pump() {} } as never, runtime },
      });
      cleanups.push(() => {
        host.close();
        db.close();
      });

      // Turn 1: 3 -> 2 probes.
      await runSession(host, {
        authorization,
        text: "Sail for Ithaca",
        attachments: [],
      });
      expect(outputs, "REAL_CLAUDE_WORKER_RAN").toEqual(["ithaca"]);
      expect(calls, "CLAUDE_HOSTED_SHARED_PROBE_COUNT").toHaveLength(2);
      expect(calls[0]?.options, "ADMISSION_PROBE_OPTIONS").toEqual({ restricted: false });
      expect(calls[1]?.options, "LAUNCH_PROBE_EXACT_OPTIONS").toEqual({
        restricted: false,
        stateBytes: 64 * MiB,
        turnTempBytes: 256 * MiB,
        profile: "governed",
      });
      expect(runtime.snapshot().workerHost?.ordinary?.available).toBe(true);

      // Turn 2 (distinct turn): qualifies afresh (2 more probes, never cached across turns).
      await runSession(host, {
        authorization,
        text: "Chart the return",
        attachments: [],
      });
      expect(outputs).toEqual(["ithaca", "ithaca"]);
      expect(calls, "TWO_TURNS_FOUR_PROBES_NO_CROSS_TURN_CACHE").toHaveLength(4);
      expect(calls[2]?.options).toEqual({ restricted: false });
      expect(calls[3]?.options).toEqual({
        restricted: false,
        stateBytes: 64 * MiB,
        turnTempBytes: 256 * MiB,
        profile: "governed",
      });
    },
  );

  test.skipIf(!native)(
    "hosted Claude handoff summary and restricted autonomous turn each share admission + turn-runner (3 -> 2) with unchanged launch probes",
    async () => {
      const f = createBrainFixture();
      const calls: Array<WorkerHostProbeOptions | undefined> = [];
      const origProbeAsync = workerHostBoundary.probeAsync.bind(workerHostBoundary);
      const probeSpy = spyOn(workerHostBoundary, "probeAsync").mockImplementation(
        async (brainPath, options) => {
          calls.push(options ? { ...options } : undefined);
          return origProbeAsync(brainPath, options);
        },
      );
      cleanups.push(() => probeSpy.mockRestore());

      const sandbox = prepareWorkerSandbox(f.brain, { profile: "governed", areas: [] });
      const backend = makeSpawningClaudeBackend(f, {
        onRequest: (req) =>
          req.autonomous?.containment === "restricted" ? req : { ...req, workerSandbox: sandbox },
      });
      backend.getHistory = async () => [{ role: "user", content: "Odysseus notes", toolCalls: [] }];

      const db = createUiDb(":memory:");
      const principal = createPrincipal(db, {
        authMethod: "password",
        label: "Odysseus",
        ttlSeconds: 3600,
      });
      const authorization = testAuthorization(principal.id);
      const store = createActivityStore(db, { writer: "handoff-shared-probe" });
      const runtime = createRuntimeStatus();
      const catalog = createSessionCatalog(() => db);
      catalog.persistSessionStub("source-chat", "Odysseus notes", "api", "claude");
      const frames: ServerMessage[] = [];
      const ws = { send: (data: string) => frames.push(JSON.parse(data)) };
      const host = new WsHost({
        brainPath: f.brain,
        registry: createStaticBackendRegistry([backend], backend.id),
        catalog,
        activity: { store, stream: { pump() {} } as never, runtime },
      });
      host.clients.add(ws, principal.id);
      cleanups.push(() => {
        host.close();
        db.close();
      });

      const connection = {
        authorization,
        principal,
        closed: false,
      } as ConnectionState;
      await prepareHandoff(
        host,
        ws,
        {
          type: "handoff_prepare",
          handoffId: "handoff-1",
          sourceSessionId: "source-chat",
          turns: 1,
        },
        connection,
      );
      expect(calls, "HANDOFF_SUMMARY_SHARED_PROBE_COUNT").toHaveLength(2);
      expect(calls[0]).toEqual({ restricted: false });
      expect(calls[1]).toEqual({
        restricted: false,
        stateBytes: 64 * MiB,
        turnTempBytes: 256 * MiB,
        profile: "governed",
      });

      // Restricted autonomous turn: shares restricted admission + restricted turn-runner, keeps restricted launch probe.
      calls.length = 0;
      const now = Date.now();
      createInboxStore(db).ingest({
        threadId: "odysseus-harbor",
        itemId: "odysseus-harbor",
        dedupKey: "odysseus-harbor",
        stagingId: "odysseus-harbor",
        source: "share",
        stakes: 2,
        expiresAt: now + 86_400_000,
      });
      const budget = createInboxBudget(db, {
        config: {
          spendUsd: 5,
          turns: 100,
          emergencySpendUsd: 0,
          emergencyTurns: 0,
          timeZone: "UTC",
          unpricedUsdPerToken: 0.01,
        },
        pricing: {
          resolve: () => ({
            input: 0.003,
            output: 0.003,
            cacheRead: 0.003,
            cacheWrite: 0.003,
            estimate: false,
            source: "snapshot",
          }),
        },
      });
      const turnId = crypto.randomUUID();
      budget.claim(
        "odysseus-harbor",
        {
          runId: turnId,
          principalId: principal.id,
          model: "fixture",
          billingMode: "subscription",
          purpose: "execute",
        },
        now + 600_000,
      );

      const nativeFixture = createNativeJournalFixture(f.brain, f.root);
      cleanups.push(() => {
        void nativeFixture.close();
      });
      const startupSpy = spyOn(hostRuntime, "prepareNativeWorkerStartupView").mockImplementation(
        async (brainPath) => createFixtureWorkerStartupView(brainPath),
      );
      cleanups.push(() => startupSpy.mockRestore());

      await runAutonomousTurn(
        {
          db,
          brainPath: f.brain,
          nativeManager: nativeFixture.client,
          backend,
          store,
          runtime,
          log: { emit() {} } as never,
          checkpoint() {},
        },
        {
          turnId,
          principalId: principal.id,
          prompt: "Inspect the harbor",
          systemPromptAppend: "Stay contained.",
          allowedTools: ["Read"],
          signal: new AbortController().signal,
        },
      );
      await nativeFixture.close();
      expect(calls, "AUTONOMOUS_RESTRICTED_SHARED_PROBE_COUNT").toHaveLength(2);
      expect(calls[0]).toEqual({ restricted: true });
      expect(calls[1]).toEqual({
        restricted: true,
        stateBytes: 64 * MiB,
        turnTempBytes: 256 * MiB,
      });
    },
  );

  test("separate-UID helper matches with unchanged outside-brain sentinel directory and qualifies afresh when helper changes", async () => {
    const f = createBrainFixture();
    const helper = mockQualifiedIdentityHelper();
    cleanups.push(helper.restore);
    process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = helper.path;

    const calls: Array<WorkerHostProbeOptions | undefined> = [];
    const probeSpy = spyOn(workerHostBoundary, "probe").mockImplementation((_brain, opts) => {
      calls.push(opts ? { ...opts } : undefined);
      return { ok: true, identity: "separate_uid", workerUid: 21002 };
    });
    cleanups.push(() => probeSpy.mockRestore());

    let helperChanged = false;
    const backend = makeSpawningClaudeBackend(f, {
      onRequest: (req) => {
        if (helperChanged) delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
        return req;
      },
    });
    // Stub launchAgentWorkerAsync because helper path is synthetic in unit tests.
    const launchSpy = spyOn(hostRuntime, "launchAgentWorkerAsync").mockImplementation(async () => {
      throw new WorkerHostError("synthetic helper launch stop");
    });
    cleanups.push(() => launchSpy.mockRestore());

    const db = createUiDb(":memory:");
    const principal = createPrincipal(db, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 3600,
    });
    const authorization = testAuthorization(principal.id);
    const store = createActivityStore(db, { writer: "helper-probe-test" });
    const runtime = createRuntimeStatus();
    const catalog = createSessionCatalog(() => db);
    const host = new WsHost({
      brainPath: f.brain,
      identitySentinelDirectory: f.state,
      registry: createStaticBackendRegistry([backend], backend.id),
      catalog,
      activity: { store, stream: { pump() {} } as never, runtime },
    });
    cleanups.push(() => {
      host.close();
      db.close();
    });

    // 1. Stable helper + outside-brain sentinel: admission (1) + launch probe (1) + launch-failure re-probe (1) = 3;
    //    turn-runner shared admission probe (0 turn-runner probes!).
    await runSession(host, { authorization, text: "Stable helper", attachments: [] });
    expect(calls[0], "ADMISSION_OUTSIDE_SENTINEL").toEqual({
      restricted: false,
      identitySentinelDirectory: f.state,
    });
    expect(calls[1], "LAUNCH_PROBE_NO_TURN_RUNNER_DUPLICATE").toEqual({
      restricted: false,
      stateBytes: 64 * MiB,
      turnTempBytes: 256 * MiB,
    });
    expect(calls, "STABLE_HELPER_NO_TURN_RUNNER_PROBE").toHaveLength(3);

    // 2. Helper removed between admission and turn-runner: turn-runner qualifies afresh (+1 probe)!
    calls.length = 0;
    helperChanged = true;
    await runSession(host, { authorization, text: "Changed helper", attachments: [] });
    // Admission (with helper/sentinel) + turn-runner fresh probe ({}) + launch probe (no handoff -> no re-probe) = 3,
    // and specifically call[1] IS the fresh turn-runner probe `{}`!
    expect(calls[0]).toEqual({
      restricted: false,
      identitySentinelDirectory: f.state,
    });
    expect(calls[1], "CHANGED_HELPER_FORCED_FRESH_TURN_RUNNER_PROBE").toEqual({});
    expect(calls[2]).toEqual({
      restricted: false,
      stateBytes: 64 * MiB,
      turnTempBytes: 256 * MiB,
    });
  });

  test("revocation before startTurn invalidates handoff and starts no backend/payload", async () => {
    const f = fixtureWithDb();
    let backendStarts = 0;
    let probeCount = 0;
    let mintedHandoff: WorkerHostQualificationHandoff | undefined;
    let mintedTurnId: string | undefined;

    const probeSpy = spyOn(workerHostBoundary, "probe").mockImplementation(() => {
      probeCount++;
      return { ok: true };
    });
    cleanups.push(() => probeSpy.mockRestore());

    const origRequireForTurn = workerHostModule.requireWorkerHostRecordedForTurn;
    const requireSpy = spyOn(
      workerHostModule,
      "requireWorkerHostRecordedForTurn",
    ).mockImplementation(async (brainPath, mode, runtime, turn) => {
      const result = await origRequireForTurn(brainPath, mode, runtime, turn);
      mintedHandoff = result.handoff;
      mintedTurnId = turn.turnId;
      return result;
    });
    cleanups.push(() => requireSpy.mockRestore());

    const backend = makeSpawningClaudeBackend(f.files);
    backend.startTurn = async () => {
      backendStarts++;
    };

    const host = new WsHost({
      brainPath: f.files.brain,
      registry: createStaticBackendRegistry([backend], backend.id),
      catalog: f.catalog,
      activity: { store: f.store, stream: { pump() {} } as never, runtime: f.runtime },
    });
    cleanups.push(() => host.close());

    // Revoke strictly AFTER admitWorkerHost has run its probe and minted the handoff,
    // inside failureReplay.begin right before the revocation gate in runSlotTurn.
    const origBegin = host.failureReplay.begin.bind(host.failureReplay);
    host.failureReplay.begin = async (...args) => {
      revokePrincipal(f.db, f.principal.id, Date.now());
      f.authorization.valid = false;
      return origBegin(...args);
    };

    await runSession(host, {
      authorization: f.authorization,
      text: "Revoked mid-admission",
      attachments: [],
    });

    expect(backendStarts, "REVOKED_TURN_NEVER_STARTS_BACKEND").toBe(0);
    expect(probeCount, "ADMISSION_PROBE_RAN_BEFORE_REVOCATION").toBe(1);
    expect(mintedHandoff, "ADMISSION_MINTED_HANDOFF_BEFORE_REVOCATION").toBeDefined();
    expect(
      consumeWorkerHostQualification(mintedHandoff, {
        brainPath: f.files.brain,
        turnId: mintedTurnId,
      }),
      "REVOKED_TURN_INVALIDATED_HANDOFF",
    ).toBeUndefined();
  });

  test("throw during announceTurnStart tears down the turn, invalidates the minted handoff and removes its abort listener", async () => {
    const f = fixtureWithDb();
    let backendStarts = 0;
    let mintedHandoff: WorkerHostQualificationHandoff | undefined;
    let mintedTurnId: string | undefined;
    let addedAbortListeners = 0;
    let removedAbortListeners = 0;

    const probeSpy = spyOn(workerHostBoundary, "probe").mockImplementation(() => ({ ok: true }));
    cleanups.push(() => probeSpy.mockRestore());

    const origRequireForTurn = workerHostModule.requireWorkerHostRecordedForTurn;
    const requireSpy = spyOn(
      workerHostModule,
      "requireWorkerHostRecordedForTurn",
    ).mockImplementation(async (brainPath, mode, runtime, turn) => {
      if (turn.signal) {
        const origAdd = turn.signal.addEventListener.bind(turn.signal);
        const origRemove = turn.signal.removeEventListener.bind(turn.signal);
        turn.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
          if (args[0] === "abort") addedAbortListeners++;
          return origAdd(...args);
        }) as AbortSignal["addEventListener"];
        turn.signal.removeEventListener = ((
          ...args: Parameters<AbortSignal["removeEventListener"]>
        ) => {
          if (args[0] === "abort") removedAbortListeners++;
          return origRemove(...args);
        }) as AbortSignal["removeEventListener"];
      }
      const result = await origRequireForTurn(brainPath, mode, runtime, turn);
      mintedHandoff = result.handoff;
      mintedTurnId = turn.turnId;
      return result;
    });
    cleanups.push(() => requireSpy.mockRestore());

    const backend = makeSpawningClaudeBackend(f.files);
    backend.startTurn = async () => {
      backendStarts++;
    };

    const host = new WsHost({
      brainPath: f.files.brain,
      registry: createStaticBackendRegistry([backend], backend.id),
      catalog: f.catalog,
      activity: { store: f.store, stream: { pump() {} } as never, runtime: f.runtime },
    });
    cleanups.push(() => host.close());

    const settled: Array<{ outcome: string; reason: string | undefined }> = [];
    await expect(
      runSession(host, {
        authorization: f.authorization,
        text: "announceTurnStart throws",
        attachments: [],
        work: {
          posture: "interactive",
          started: () => {
            throw new Error("work.started exploded in announceTurnStart");
          },
          observe: () => {},
          settle: (outcome, detail) => {
            settled.push({ outcome, reason: detail?.reason });
          },
        },
      }),
    ).rejects.toThrow("work.started exploded in announceTurnStart");

    expect(backendStarts, "ANNOUNCE_THROW_NEVER_STARTS_BACKEND").toBe(0);
    expect(mintedHandoff, "ADMISSION_MINTED_HANDOFF_BEFORE_ANNOUNCE_THROW").toBeDefined();
    expect(
      consumeWorkerHostQualification(mintedHandoff, {
        brainPath: f.files.brain,
        turnId: mintedTurnId,
      }),
      "ANNOUNCE_THROW_INVALIDATED_HANDOFF",
    ).toBeUndefined();
    expect(addedAbortListeners, "HANDOFF_REGISTERED_ABORT_LISTENER").toBeGreaterThan(0);
    expect(removedAbortListeners, "ANNOUNCE_THROW_REMOVED_ABORT_LISTENER").toBe(
      addedAbortListeners,
    );
    expect(settled[0], "ANNOUNCE_THROW_SETTLED_WORK_WITH_ERROR_REASON").toEqual({
      outcome: "error",
      reason: "work.started exploded in announceTurnStart",
    });
    const lifecycleRow = f.db
      .query("SELECT record FROM activity_turn_lifecycles WHERE turn_id = ?")
      .get(mintedTurnId!) as { record: string } | null;
    expect(
      lifecycleRow ? JSON.parse(lifecycleRow.record) : null,
      "ANNOUNCE_THROW_RECORDS_ERROR_REASON_ON_LIFECYCLE",
    ).toMatchObject({
      outcome: "error",
      reason: "work.started exploded in announceTurnStart",
    });
    expect(host.coordinator.running.size, "ANNOUNCE_THROW_RELEASED_SLOT").toBe(0);
  });

  test.skipIf(!native)(
    "refused admission probe retains original worker_host_unsupported status/cause and recovers automatically on the next turn without latching",
    async () => {
      const f = fixtureWithDb();
      let failAdmission = true;
      const origProbeAsync = workerHostBoundary.probeAsync.bind(workerHostBoundary);
      const calls: Array<WorkerHostProbeOptions | undefined> = [];
      const probeSpy = spyOn(workerHostBoundary, "probeAsync").mockImplementation(
        async (brainPath, opts) => {
          calls.push(opts ? { ...opts } : undefined);
          if (failAdmission) {
            return { ok: false, requirement: "unprivileged user namespaces unavailable" };
          }
          return origProbeAsync(brainPath, opts);
        },
      );
      cleanups.push(() => probeSpy.mockRestore());

      const frames: ServerMessage[] = [];
      const ws = { send: (data: string) => frames.push(JSON.parse(data)) };
      let backendStarts = 0;
      const sandbox = prepareWorkerSandbox(f.files.brain, { profile: "governed", areas: [] });
      const backend = makeSpawningClaudeBackend(f.files, {
        sandbox,
        onRequest: (req) => {
          backendStarts++;
          return req;
        },
      });
      const host = new WsHost({
        brainPath: f.files.brain,
        registry: createStaticBackendRegistry([backend], backend.id),
        catalog: f.catalog,
        activity: { store: f.store, stream: { pump() {} } as never, runtime: f.runtime },
      });
      host.clients.add(ws, f.principal.id);
      cleanups.push(() => host.close());

      // Turn 1: admission refuses with exact requirement and worker_host_unsupported class.
      await runSession(host, {
        authorization: f.authorization,
        text: "Refused turn",
        attachments: [],
      });
      expect(backendStarts, "REFUSED_ADMISSION_NEVER_STARTS_BACKEND").toBe(0);
      expect(calls).toHaveLength(1);
      expect(f.runtime.snapshot().workerHost?.ordinary).toMatchObject({
        available: false,
        trigger: "turn",
        requirement: "unprivileged user namespaces unavailable",
      });
      expect(frames).toContainEqual(
        expect.objectContaining({
          type: "error",
          failure: expect.objectContaining({
            errorClass: "worker_host_unsupported",
            message: expect.stringContaining("unprivileged user namespaces unavailable"),
          }),
        }),
      );

      // Turn 2: host recovers; next turn qualifies afresh (2 probes) and succeeds automatically.
      failAdmission = false;
      calls.length = 0;
      await runSession(host, {
        authorization: f.authorization,
        text: "Recovered turn",
        attachments: [],
      });
      expect(backendStarts, "RECOVERED_TURN_STARTS_BACKEND").toBe(1);
      expect(calls, "RECOVERED_HOSTED_CLAUDE_TURN_USES_TWO_PROBES").toHaveLength(2);
      expect(f.runtime.snapshot().workerHost?.ordinary).toMatchObject({
        available: true,
        trigger: "turn",
      });
    },
  );

  test("hosted pre-payload launch failure invalidates handoff, runs immediate real re-probe updating runtime status, never retries payload, and does not latch unrelated sessions", async () => {
    const f = fixtureWithDb();
    let payloadLaunchCalls = 0;
    let failLaunch = true;
    let probePhase: "pass" | "fail-reprobe" = "pass";
    const probeCalls: Array<WorkerHostProbeOptions | undefined> = [];

    const probeSpy = spyOn(workerHostBoundary, "probe").mockImplementation((_brain, opts) => {
      probeCalls.push(opts ? { ...opts } : undefined);
      if (probePhase === "fail-reprobe" && probeCalls.length === 3) {
        return { ok: false, requirement: "reprobe observed host degradation" };
      }
      return { ok: true };
    });
    cleanups.push(() => probeSpy.mockRestore());

    let handoffSeen: WorkerHostQualificationHandoff | undefined;
    let mintedTurnId: string | undefined;
    let preTeardownObserved = false;
    let preTeardownProbeCount = 0;
    let preTeardownStatus: ReturnType<typeof f.runtime.snapshot>["workerHost"];
    let preTeardownResidualReprobe: unknown = "unset";
    const origLaunch = hostRuntime.launchAgentWorkerAsync;
    const launchSpy = spyOn(hostRuntime, "launchAgentWorkerAsync").mockImplementation(
      async (input) => {
        if (input.command.includes("/bin/sh")) {
          payloadLaunchCalls++;
          if (failLaunch) throw new WorkerHostError("pre-payload launch failure");
        }
        return origLaunch(input);
      },
    );
    cleanups.push(() => launchSpy.mockRestore());

    const frames: ServerMessage[] = [];
    const ws = { send: (data: string) => frames.push(JSON.parse(data)) };
    const sandbox = prepareWorkerSandbox(f.files.brain, { profile: "governed", areas: [] });
    const backend = makeSpawningClaudeBackend(f.files, {
      sandbox,
      onRequest: (req) => {
        handoffSeen = req.workerHostQualification;
        mintedTurnId = req.turnId;
        return req;
      },
      onSpawnError: async () => {
        // Strictly AFTER worker-spawn's catch ran and BEFORE turnCleanup/teardownTurn run:
        // handoff invalidation + immediate re-probe must ALREADY have completed and deleted
        // the live record from host-runtime's WeakMap.
        preTeardownObserved = true;
        preTeardownProbeCount = probeCalls.length;
        preTeardownStatus = f.runtime.snapshot().workerHost;
        preTeardownResidualReprobe = await invalidateWorkerHostOnLaunchFailure(handoffSeen);
      },
    });
    const host = new WsHost({
      brainPath: f.files.brain,
      registry: createStaticBackendRegistry([backend], backend.id),
      catalog: f.catalog,
      activity: { store: f.store, stream: { pump() {} } as never, runtime: f.runtime },
    });
    host.clients.add(ws, f.principal.id);
    cleanups.push(() => host.close());

    // Session 1: admission passes (probe 1), launch probe passes (probe 2), launch fails -> immediate re-probe (probe 3) fails.
    probePhase = "fail-reprobe";
    await runSession(host, {
      authorization: f.authorization,
      text: "First session launch fails",
      attachments: [],
    });

    expect(preTeardownObserved, "SPAWN_ERROR_HOOK_RAN_BEFORE_TEARDOWN").toBe(true);
    expect(preTeardownProbeCount, "IMMEDIATE_REPROBE_RAN_BEFORE_TEARDOWN").toBe(3);
    expect(preTeardownStatus?.ordinary, "RUNTIME_STATUS_UPDATED_BEFORE_TEARDOWN").toMatchObject({
      available: false,
      trigger: "turn",
      requirement: "reprobe observed host degradation",
    });
    // If worker-spawn had NOT invalidated and removed the handoff record before rethrowing,
    // invalidateWorkerHostOnLaunchFailure would still find it live here and return a probe result.
    expect(
      preTeardownResidualReprobe,
      "HANDOFF_INVALIDATED_BEFORE_TEARDOWN_ON_HOSTED_LAUNCH_FAILURE",
    ).toBeUndefined();
    expect(payloadLaunchCalls, "NO_BLIND_PAYLOAD_RETRY_ON_HOSTED_TURN").toBe(1);
    expect(probeCalls, "ADMISSION_LAUNCH_AND_REPROBE_RUN").toHaveLength(3);
    expect(
      f.runtime.snapshot().workerHost?.ordinary,
      "RUNTIME_STATUS_UPDATED_BY_REPROBE",
    ).toMatchObject({
      available: false,
      trigger: "turn",
      requirement: "reprobe observed host degradation",
    });
    expect(frames).toContainEqual(
      expect.objectContaining({
        type: "error",
        message: expect.stringContaining("pre-payload launch failure"),
      }),
    );
    expect(mintedTurnId, "CAPTURED_REAL_MINTED_TURN_ID").toBeTruthy();
    expect(
      consumeWorkerHostQualification(handoffSeen, {
        brainPath: f.files.brain,
        turnId: mintedTurnId,
      }),
      "HANDOFF_UNCONSUMABLE_WITH_MINTED_TURN_ID",
    ).toBeUndefined();

    // Unrelated Session 2 on recovered host: automatically recovers through next real probe (no latching!).
    if (native) {
      failLaunch = false;
      probePhase = "pass";
      probeCalls.length = 0;
      payloadLaunchCalls = 0;
      const principal2 = createPrincipal(f.db, {
        authMethod: "password",
        label: "Telemachus",
        ttlSeconds: 3600,
      });
      const auth2 = testAuthorization(principal2.id);
      await runSession(host, {
        authorization: auth2,
        text: "Unrelated session succeeds",
        attachments: [],
      });
      expect(payloadLaunchCalls).toBe(1);
      expect(probeCalls, "RECOVERED_TURN_USES_TWO_PROBES").toHaveLength(2);
      expect(f.runtime.snapshot().workerHost?.ordinary, "AUTO_RECOVERED_STATUS").toMatchObject({
        available: true,
        trigger: "turn",
      });
    }
  });

  test("Pi backend stays completely unchanged: receives no handoff and retains both server admission and Pi launch probe", async () => {
    const f = fixtureWithDb();
    const probeCalls: Array<WorkerHostProbeOptions | undefined> = [];
    const probeSpy = spyOn(workerHostBoundary, "probe").mockImplementation((_brain, opts) => {
      probeCalls.push(opts ? { ...opts } : undefined);
      return { ok: true };
    });
    cleanups.push(() => probeSpy.mockRestore());

    let receivedHandoff: unknown = "unset";
    const piBackend = {
      id: "pi",
      bridgeToolPrefix: "",
      capabilities: {
        autonomous: true,
        restrictedAutonomous: true,
        resume: true,
        permissions: true,
        thinking: true,
        attachments: true,
        askUser: true,
        costReporting: true,
        concurrentSessions: true,
        followUp: false,
      },
      listProfiles: () => [],
      listSessions: async () => [],
      getHistory: async () => [],
      startTurn: async (req: StartTurnRequest) => {
        receivedHandoff = req.workerHostQualification;
        // Exercise Pi's real admission path (`admitPiWorker`) so its backend probe runs unchanged.
        const admission = await admitPiWorker({
          backend: { brainPath: f.files.brain },
          env: {
            turnBudgetMs: 10_000,
            caps: {
              askUser: false,
              askUserList: false,
              askUserRank: false,
              location: false,
              activity: false,
              mask: false,
            },
            workerSignal: req.signal,
          },
          declared: undefined,
          restricted: false,
          entries: undefined,
          resumeId: undefined,
          sessionId: "33333333-3333-4333-8333-333333333333",
          profileId: undefined,
          promptContext: undefined,
          exec: {},
        });
        admission.reservation.release();
        req.bridge.emit({
          type: "result",
          sessionId: "33333333-3333-4333-8333-333333333333",
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
      },
    };

    const host = new WsHost({
      brainPath: f.files.brain,
      registry: createStaticBackendRegistry([piBackend], piBackend.id),
      catalog: f.catalog,
      activity: { store: f.store, stream: { pump() {} } as never, runtime: f.runtime },
    });
    cleanups.push(() => host.close());

    await runSession(host, {
      authorization: f.authorization,
      text: "Pi voyage",
      attachments: [],
    });

    expect(receivedHandoff, "PI_RECEIVES_NO_HANDOFF").toBeUndefined();
    // Pi keeps BOTH server admission probe ({ restricted: false }) AND Pi launch probe ({ restricted: false, turnTempBytes: 256 MiB }).
    expect(probeCalls, "PI_RETAINS_BOTH_PROBES").toEqual([
      { restricted: false },
      { restricted: false, turnTempBytes: 256 * MiB },
    ]);
  });
});

function fixtureWithDb() {
  const files = createBrainFixture();
  const db = createUiDb(":memory:");
  const principal = createPrincipal(db, {
    authMethod: "password",
    label: "Odysseus",
    ttlSeconds: 3600,
  });
  const authorization = testAuthorization(principal.id);
  const store = createActivityStore(db, { writer: "shared-probe-suite" });
  const runtime = createRuntimeStatus();
  const catalog = createSessionCatalog(() => db);
  cleanups.push(() => db.close());
  return { files, db, principal, authorization, store, runtime, catalog };
}
