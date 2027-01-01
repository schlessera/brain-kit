import { createTestUiDb as createUiDb } from "./helpers/seed-ui-db.js";
import packageInfo from "@schlessera/brain-ui-server/package.json" with { type: "json" };
import * as perfHooks from "node:perf_hooks";
import { expect, spyOn, test } from "bun:test";

import { createActivityStore } from "../src/activity/store.js";
import { turnTimingSummary } from "../src/activity/turn-timing-summary.js";
import { createTurnLifecycle } from "../src/activity/turn-lifecycle.js";
import { createTurnRecorder } from "../src/activity/recorder.js";
import { createActivityRoutes } from "../src/routes/activity.js";
import { asOwner, hostOwnerRule } from "./helpers/activity-viewer.js";
import { hostBrain } from "./helpers/host-brain.js";

test("enclosing milestones retain admission and preserve backend duration and one usage rollup", async () => {
  const db = createUiDb(":memory:");
  try {
    const store = createActivityStore(db);
    let now = 1000;
    const lifecycle = createTurnLifecycle(
      store,
      "turn-ithaca",
      "ithaca",
      now,
      () => {},
      () => now,
    );
    now = 1100;
    lifecycle.mark("dequeuedAt");
    lifecycle.mark("governedStartedAt");
    now = 1300;
    lifecycle.mark("governedAcquiredAt");
    lifecycle.mark("budgetStartedAt");
    now = 1400;
    lifecycle.mark("budgetAdmittedAt");
    lifecycle.mark("journalStartedAt");
    now = 1700;
    lifecycle.mark("journalBeganAt");
    lifecycle.mark("backendInvokedAt");
    now = 2100;
    lifecycle.firstFrame(null);
    store.startSpan({
      spanId: "backend",
      runId: "turn-ithaca",
      name: "invoke_agent",
      kind: "turn",
      origin: "session",
      startedAt: 2100,
    });
    lifecycle.linkBackend("turn-ithaca");
    store.endSpan("backend", {
      outcome: "success",
      endedAt: 2600,
      usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.02 },
    });
    store.rollupRun("turn-ithaca");
    now = 2700;
    lifecycle.finish("success");
    const record = store.lifecycle("turn-ithaca")!;
    expect(record).toMatchObject({
      acceptedAt: 1000,
      endedAt: 2700,
      firstFrameAt: 2100,
      totalElapsedMs: 1700,
      timeToFirstFrameMs: 1100,
      queueWaitMs: 100,
      governedAdmissionMs: 200,
      budgetAdmissionMs: 100,
      journalBeginMs: 300,
      backendStartupMs: 400,
      backendRunId: "turn-ithaca",
    });
    expect(store.runRollup!("turn-ithaca")!.durationMs).toBe(500);
    expect(db.query("SELECT COUNT(*) AS n FROM activity_run_rollups").get()).toEqual({ n: 1 });
    const response = await asOwner(
      db,
      createActivityRoutes({ db, store, hostOwner: hostOwnerRule(db) }),
    ).request("/activity/runs/turn-ithaca");
    expect((await response.json()).lifecycle).toEqual(record);
    expect(store.lifecycleChangesSince(0).at(-1)).toMatchObject({ lifecycle: record });
  } finally {
    db.close();
  }
});

for (const outcome of ["denied", "cancelled", "error"] as const)
  test(`${outcome} before backend frame keeps actual incomplete admission and no backend run`, async () => {
    const db = createUiDb(":memory:");
    try {
      const store = createActivityStore(db);
      let now = 1000;
      const lifecycle = createTurnLifecycle(
        store,
        "turn-loom",
        "ithaca",
        now,
        () => {},
        () => now,
      );
      lifecycle.mark("governedStartedAt");
      now = 1300;
      lifecycle.mark("failureObservedAt");
      now = 1350;
      lifecycle.finish(outcome, "Stopped during admission");
      const recorder = createTurnRecorder(
        { store },
        { turnId: "turn-loom", sessionId: "ithaca", lifecycle },
      );
      recorder.finish(outcome === "denied" ? "error" : outcome);
      expect(store.lifecycle("turn-loom")).toMatchObject({
        outcome,
        totalElapsedMs: 350,
        governedAdmissionMs: 300,
        governedAcquiredAt: null,
        backendRunId: null,
        firstFrameAt: null,
        budgetAdmissionMs: null,
        backendStartupMs: null,
      });
      expect(store.snapshotRun("turn-loom")).toBeNull();
      expect(store.runRollup!("turn-loom")).toBeNull();
      const response = await asOwner(
        db,
        createActivityRoutes({ db, store, hostOwner: hostOwnerRule(db) }),
      ).request("/activity/runs/turn-loom");
      expect(response.status).toBe(200);
      lifecycle.mark("firstFrameAt", 1600);
      lifecycle.finish("success");
      expect(store.lifecycle("turn-loom")!.outcome).toBe(outcome);
    } finally {
      db.close();
    }
  });

test("restart recovers admission-only records, historical runs stay unknown, late observations cannot reopen", () => {
  const db = createUiDb(":memory:");
  try {
    const store = createActivityStore(db);
    const live = createTurnLifecycle(store, "turn-loom", "ithaca", Date.now() - 200, () => {});
    live.mark("governedStartedAt");
    expect(store.sweepOwnOrphans()).toBe(1);
    expect(store.lifecycle("turn-loom")).toMatchObject({
      outcome: "interrupted",
      backendRunId: null,
      firstFrameAt: null,
    });
    live.firstFrame("turn-loom");
    live.finish("success");
    expect(store.lifecycle("turn-loom")!.outcome).toBe("interrupted");
    expect(store.lifecycle("historical")).toBeNull();
  } finally {
    db.close();
  }
});

test("restart closes an interrupted turn at its last hold when nothing was observed after it", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  try {
    let now = 1000;
    const at = {
      requested: { requestedAt: 1130, stoppedAt: null, resumedAt: null },
      stopped: { requestedAt: 1110, stoppedAt: 1130, resumedAt: null },
      resumed: { requestedAt: 1110, stoppedAt: 1120, resumedAt: 1130 },
    };
    for (const [turnId, times] of Object.entries(at)) {
      now = 1000;
      const lifecycle = createTurnLifecycle(
        store,
        turnId,
        null,
        now,
        () => {},
        () => now,
      );
      lifecycle.hold({
        holdId: "loom",
        cause: "tool",
        causeTurnId: turnId,
        ...times,
        changedPaths: null,
        otherTurnsStopped: 0,
        inferenceInFlight: false,
      });
      now = 1010;
      lifecycle.mark("governedStartedAt");
      lifecycle.flush();
    }
    expect(store.sweepOwnOrphans()).toBe(3);
    expect(
      Object.keys(at).map((turnId) => [turnId, store.lifecycle(turnId)!.endedAt]),
      "THE_LAST_HOLD_MARK_CLOSES_THE_TURN",
    ).toEqual(Object.keys(at).map((turnId) => [turnId, 1130]));
  } finally {
    db.close();
  }
});

test("restart preserves missing hold evidence and a measured empty hold list", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  try {
    for (const turnId of ["ithaca-legacy", "ithaca-current"]) {
      createTurnLifecycle(store, turnId, null, 100, () => {});
    }
    db.query(
      "UPDATE activity_turn_lifecycles SET record = json_remove(record, '$.holds') WHERE turn_id = ?",
    ).run("ithaca-legacy");
    expect(store.sweepOwnOrphans()).toBe(2);
    expect(store.lifecycle("ithaca-legacy")!.stoppedTime).toBeUndefined();
    expect(store.lifecycle("ithaca-current")!.stoppedTime?.totalMs).toBe(0);
    const summary = turnTimingSummary(db, 2, 0, 200);
    expect(summary.groups[0]!.measurements["stoppedTime.totalMs"]).toMatchObject({
      count: 1,
      median: 0,
      absent: 1,
    });
  } finally {
    db.close();
  }
});

test("recording and stream failures never break the observed turn", () => {
  const db = createUiDb(":memory:");
  const store = createActivityStore(db);
  db.close();
  const record = createTurnLifecycle(
    store,
    "turn-loom",
    null,
    1000,
    () => {
      throw Error("stream unavailable");
    },
    () => 1200,
  );
  expect(() => {
    record.mark("governedStartedAt");
    record.firstFrame(null);
    record.finish("error");
  }).not.toThrow();
});

test("real dispatch records delayed governed admission and first frame, and links only actual backend execution", async () => {
  const { WsHost } = await import("../src/ws/host.js");
  const { runSession } = await import("../src/ws/run-session.js");
  const { createSessionCatalog } = await import("../src/ws/session-catalog.js");
  const { createStaticBackendRegistry } = await import("../src/agent/backend.js");
  const { createActivityStream } = await import("../src/activity/stream.js");
  const { createGovernancePolicyReader } = await import("../src/brain/governance-policy.js");
  const { makeFakeBackend } = await import("./helpers/fake-backend.js");
  const { testAuthorization } = await import("./helpers/principal.js");
  const { spyOn } = await import("bun:test");
  const db = createUiDb(":memory:"),
    store = createActivityStore(db),
    stream = createActivityStream(store);
  let now = 1000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const monotonic = spyOn(performance, "now").mockImplementation(() => now);
  const policy = createGovernancePolicyReader("/nonexistent-odysseus-fixture").load();
  const backend = makeFakeBackend({
    id: "pi",
    async startTurn(request) {
      const end = request.startupTiming?.start("host_probe");
      now = 1500;
      end?.();
      request.startupTiming?.worker("resources", 37);
      request.startupTiming?.missing("mcp_connect:brain");
      now = 1600;
      request.startupTiming?.received();
      now = 1650;
      request.startupTiming?.worker("cli_time_to_request", 18);
      now = 1700;
      request.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
      now = 1900;
      request.bridge.emit({
        type: "result",
        sessionId: "ithaca",
        durationMs: 200,
        numTurns: 1,
        isError: false,
        costUsd: 0,
      });
    },
  });
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], "pi"),
    catalog: createSessionCatalog(() => db),
    activity: { store, stream },
    governedTurns: {
      async begin(...args: unknown[]) {
        const timing = args[5] as ((name: string) => () => void) | undefined;
        const end = timing?.("gate_acquire");
        now = 1400;
        end?.();
        return {
          sandbox: { profile: "strict", areas: [], noteFacts: {} },
          policy,
          async end() {
            now = 2000;
            return null;
          },
        };
      },
      refresh() {},
      async close() {},
      async bindSession() {},
      async exposures() {
        return [];
      },
      facts() {
        return { policyProfile: "strict", policy };
      },
    } as unknown as import("../src/brain/governed-turn.js").GovernedTurns,
  });
  try {
    await runSession(host, {
      authorization: testAuthorization("odysseus"),
      text: "Plan Ithaca",
      attachments: [],
    });
    const record = store.lifecycles()[0]!;
    expect(
      record.subPhases?.filter((step) => step.phase === "governed"),
      "DISPATCH_PASSES_THE_GOVERNED_STEP_TIMER",
    ).toEqual([
      { phase: "governed", name: "gate_acquire", startedAt: 1000, endedAt: 1400, elapsedMs: 400 },
    ]);
    expect(
      record.openSubPhases?.filter((step) => step.phase === "backend"),
      "DISPATCH_PERSISTS_BACKEND_STEPS",
    ).toEqual([
      { phase: "backend", name: "host_probe", startedAt: 1400, endedAt: 1500, elapsedMs: 100 },
      {
        phase: "backend",
        name: "first_relay_request",
        startedAt: 1400,
        endedAt: 1600,
        elapsedMs: 200,
      },
      {
        phase: "backend",
        name: "resources",
        startedAt: 1500,
        endedAt: 1500,
        elapsedMs: 37,
        timeBase: "worker",
        workerElapsedMs: 37,
      },
      {
        phase: "backend",
        name: "cli_time_to_request",
        startedAt: 1650,
        endedAt: 1650,
        elapsedMs: 18,
        timeBase: "worker",
        workerElapsedMs: 18,
      },
    ]);
    expect(record.backendMissingEvidence).toEqual(["mcp_connect:brain"]);
    expect(record.firstRelayRequestAt).toBe(1600);
    expect(record).toMatchObject({
      acceptedAt: 1000,
      governedStartedAt: 1000,
      governedAcquiredAt: 1400,
      backendInvokedAt: 1400,
      firstFrameAt: 1700,
      endedAt: 2000,
      sessionId: "ithaca",
      totalElapsedMs: 1000,
      timeToFirstFrameMs: 700,
      backendStartupMs: 300,
      outcome: "success",
    });
    expect(record.admissionLoad?.atBackendStart?.cpuCount).toBeGreaterThan(0);
    expect(record.queueWaitMs).toBeNull();
    expect(record.backendRunId).toBe(record.turnId);
    expect(store.runRollup!(record.turnId)!.durationMs).toBe(200);
  } finally {
    monotonic.mockRestore();
    clock.mockRestore();
    host.close();
    stream.close();
    db.close();
  }
});

for (const mode of ["governed refusal", "backend failure", "revoked", "budget refusal"] as const)
  test(`actual dispatch retains ${mode} before first frame`, async () => {
    const { WsHost } = await import("../src/ws/host.js");
    const { runSession } = await import("../src/ws/run-session.js");
    const { createSessionCatalog } = await import("../src/ws/session-catalog.js");
    const { createStaticBackendRegistry } = await import("../src/agent/backend.js");
    const { createActivityStream } = await import("../src/activity/stream.js");
    const { createGovernancePolicyReader } = await import("../src/brain/governance-policy.js");
    const { BudgetExceeded, createTurnBudgets } = await import("../src/brain/turn-budgets.js");
    const { makeFakeBackend } = await import("./helpers/fake-backend.js");
    const { testAuthorization } = await import("./helpers/principal.js");
    const { spyOn } = await import("bun:test");
    const db = createUiDb(":memory:"),
      store = createActivityStore(db),
      stream = createActivityStream(store);
    let now = 1000,
      entered = false;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const monotonic = spyOn(performance, "now").mockImplementation(() => now);
    const authorization = testAuthorization("odysseus"),
      policy = createGovernancePolicyReader("/nonexistent-odysseus-fixture").load();
    const backend = makeFakeBackend({
      id: "pi",
      async startTurn() {
        entered = true;
        now = 1600;
        throw Error("Backend startup failed");
      },
    });
    const observation: import("@schlessera/brain-ui-sdk/protocol").BudgetObservation = {
      scope: "turn",
      costUsd: 200,
      blockUsd: 200,
      warnUsd: 100,
      tokens: null,
      blockTokens: 512000000,
      unknownRuns: 0,
      warning: true,
      blocked: true,
    };
    const host = new WsHost({
      brainPath: hostBrain(),
      registry: createStaticBackendRegistry([backend], "pi"),
      catalog: createSessionCatalog(() => db),
      activity: { store, stream },
      ...(mode === "budget refusal"
        ? {
            budgets: {
              ...createTurnBudgets(db, { resolve: () => null }),
              begin() {
                now = 1500;
                throw new BudgetExceeded(observation, "admission");
              },
            },
          }
        : {}),
      governedTurns: {
        async begin() {
          now = 1400;
          if (mode === "governed refusal") throw Error("Governed admission refused");
          if (mode === "revoked") authorization.valid = false;
          return {
            sandbox: { profile: "strict", areas: [], noteFacts: {} },
            policy,
            async end() {
              return null;
            },
          };
        },
        refresh() {},
        async close() {},
        async bindSession() {},
        async exposures() {
          return [];
        },
        facts() {
          return { policyProfile: "strict", policy };
        },
      } as unknown as import("../src/brain/governed-turn.js").GovernedTurns,
    });
    try {
      await runSession(host, { authorization, text: "Plan Ithaca", attachments: [] });
      const record = store.lifecycles()[0]!;
      expect(record.backendRunId).toBeNull();
      expect(record.firstFrameAt).toBeNull();
      expect(store.snapshotRun(record.turnId)).toBeNull();
      expect(record.totalElapsedMs).toBe(
        mode === "backend failure" ? 600 : mode === "budget refusal" ? 500 : 400,
      );
      expect(record.outcome).toBe(
        mode === "revoked" ? "cancelled" : mode === "budget refusal" ? "denied" : "error",
      );
      expect(entered).toBe(mode === "backend failure");
      if (mode === "backend failure")
        expect(record.openSubPhases?.find((step) => step.name === "backend_exit")).toMatchObject({
          phase: "closing",
          startedAt: 1600,
          endedAt: 1600,
          elapsedMs: 0,
        });
    } finally {
      monotonic.mockRestore();
      clock.mockRestore();
      host.close();
      stream.close();
      db.close();
    }
  });

test("REST lifecycle detail cannot pair an older row with a newer floor", async () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  const life = createTurnLifecycle(
    store,
    "ithaca-rest-race",
    "ithaca",
    1000,
    () => {},
    () => 1200,
  );
  const view = {
    ...store,
    lifecycle(id: string) {
      const row = store.lifecycle(id);
      life.finish("success");
      return row;
    },
    lifecycleSnapshot(id: string) {
      life.finish("success");
      return store.lifecycleSnapshot!(id);
    },
  };
  try {
    const response = await asOwner(
      db,
      createActivityRoutes({ db, store: view, hostOwner: hostOwnerRule(db) }),
    ).request("/activity/runs/ithaca-rest-race");
    const detail = await response.json();
    expect(detail.lifecycle, "REST_LIFECYCLE_ROW_AND_FLOOR_ARE_CONSISTENT").toEqual(
      store.lifecycle("ithaca-rest-race"),
    );
    expect(detail.lifecycleSeq).toBe(store.runHighWaterSeq("lifecycle:ithaca-rest-race"));
  } finally {
    db.close();
  }
});

test("restart lifecycle close uses persisted observations after a backward wall-clock correction", async () => {
  const { spyOn } = await import("bun:test");
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  let now = 1000;
  const life = createTurnLifecycle(
    store,
    "ithaca-restart-clock",
    "ithaca",
    now,
    () => {},
    () => now,
  );
  life.mark("backendInvokedAt");
  now = 1200;
  life.startupTiming.start("host_probe")();
  now = 1300;
  life.firstFrame(null);
  const clock = spyOn(Date, "now").mockReturnValue(900);
  try {
    store.sweepOwnOrphans();
    expect(
      store.lifecycle("ithaca-restart-clock"),
      "RECOVERY_CLOSE_USES_PERSISTED_CLOCK_BASIS",
    ).toMatchObject({ endedAt: 1300, totalElapsedMs: 300, outcome: "interrupted" });
  } finally {
    clock.mockRestore();
    db.close();
  }
});

test("build identity validates revision and retains runtime evidence with terminal milestones", () => {
  const db = createUiDb(":memory:");
  try {
    const store = createActivityStore(db);
    let now = 1000;
    const live = createTurnLifecycle(
      store,
      "turn-build",
      "ithaca",
      now,
      () => {},
      () => now,
      "odysseus",
      { buildRevision: "ithaca+4278" },
    );
    expect(store.lifecycle("turn-build"), "BUILD_IDENTITY_STAMPED_AT_ACCEPT").toMatchObject({
      packageVersion: packageInfo.version,
      buildRevision: "ithaca+4278",
    });
    live.runtimeVersion("2.1.343");
    const end = live.timer("closing")("journal_finish");
    now = 1400;
    end();
    live.finish("success");
    const clientTiming = { sendToFirstHostFrameMs: 10 };
    expect(
      store.writeClientReceipt?.("turn-build", "odysseus", clientTiming),
      "BUILD_IDENTITY_KEEPS_RECEIPT_OWNERSHIP",
    ).toBe(true);
    now = 1500;
    live.mark("recorderSettledAt");
    now = 1600;
    live.mark("idleEmittedAt");
    expect(
      store.lifecycle("turn-build")?.clientTiming,
      "OWNER_RECEIPT_SURVIVES_TRAILING_HOST_CLOCK_WRITES",
    ).toEqual(clientTiming);
    const raw = db
      .query("SELECT record FROM activity_turn_lifecycles WHERE turn_id=?")
      .get("turn-build") as { record: string };
    expect(
      JSON.parse(raw.record),
      "CLIENT_RECEIPT_STAYS_OUTSIDE_HOST_CLOCK_RECORD",
    ).not.toHaveProperty("clientTiming");
    expect(store.lifecycle("turn-build")).toMatchObject({
      runtimeVersion: "2.1.343",
      endedAt: 1400,
      recorderSettledAt: 1500,
      idleEmittedAt: 1600,
      openSubPhases: [
        {
          phase: "closing",
          name: "journal_finish",
          startedAt: 1000,
          endedAt: 1400,
          elapsedMs: 400,
        },
      ],
    });
    for (const [i, revision] of [
      undefined,
      "",
      "contains spaces",
      "x".repeat(65),
      "ithaca\n",
      "ithaca/secret",
    ].entries()) {
      createTurnLifecycle(
        store,
        `turn-invalid-${i}`,
        null,
        now,
        () => {},
        () => now,
        undefined,
        { buildRevision: revision },
      );
      expect(store.lifecycle(`turn-invalid-${i}`)!.buildRevision).toBeUndefined();
    }
  } finally {
    db.close();
  }
});

test.each(["empty", "receipt", "joined", "failed", "legacy"] as const)(
  "real dispatch attributes index settlement and final observation to their closing steps (%s)",
  async (mode) => {
    const { WsHost } = await import("../src/ws/host.js");
    const { runSession } = await import("../src/ws/run-session.js");
    const { createSessionCatalog } = await import("../src/ws/session-catalog.js");
    const { createStaticBackendRegistry } = await import("../src/agent/backend.js");
    const { createActivityStream } = await import("../src/activity/stream.js");
    const { createGovernancePolicyReader } = await import("../src/brain/governance-policy.js");
    const { makeFakeBackend } = await import("./helpers/fake-backend.js");
    const { testAuthorization } = await import("./helpers/principal.js");
    const { spyOn } = await import("bun:test");
    const bridges = await import("../src/ws/bridge.js");
    const db = createUiDb(":memory:"),
      store = createActivityStore(db),
      stream = createActivityStream(store);
    let now = 1000,
      pending = true,
      finished = false;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const monotonic = spyOn(performance, "now").mockImplementation(() => now);
    const makeBridge = bridges.makeBridge;
    const setup = spyOn(bridges, "makeBridge").mockImplementation(async (...args) => {
      const bridge = await makeBridge(...args);
      const { createIndexBatch } = await import("../src/brain/index-batch.js");
      const batch = createIndexBatch({
        index: async () => {
          now += 500;
          if (mode === "failed") throw Error("Ithaca index unavailable");
        },
      });
      if (mode !== "empty") batch.queue(["notes/ithaca.md"], undefined, args[1].turnId);
      const barrier = batch.barrier;
      if (mode === "joined")
        batch.barrier = async (signal, observation) => {
          // A second caller arrives while the first is still awaiting the receipt.
          await Promise.all([barrier(), barrier(signal, observation)]);
        };
      const legacy = {
        pending: () => pending,
        async barrier() {
          now += 500;
          pending = false;
        },
      } as import("../src/brain/index-batch.js").IndexBatch;
      bridges.applyIndexReads(
        { host: args[0], signal: new AbortController().signal },
        bridge,
        mode === "legacy" ? legacy : batch,
        undefined,
      );
      return bridge;
    });
    const policy = createGovernancePolicyReader("/nonexistent-odysseus-fixture").load();
    const backend = makeFakeBackend({
      id: "pi",
      async startTurn(req) {
        req.bridge.emit({ type: "session_info", sessionId: "ithaca", isNew: true });
        now = 1100;
        req.bridge.emit({
          type: "result",
          sessionId: "ithaca",
          durationMs: 100,
          numTurns: 1,
          isError: false,
          costUsd: 0,
        });
      },
    });
    const host = new WsHost({
      brainPath: hostBrain(),
      registry: createStaticBackendRegistry([backend], "pi"),
      catalog: createSessionCatalog(() => db),
      activity: { store, stream },
      governedTurns: {
        async begin() {
          return {
            sandbox: { profile: "strict", noteFacts: {}, areas: [] },
            policy,
            async end() {
              return null;
            },
          };
        },
        refresh() {},
        async close() {},
        async bindSession() {},
        async exposures() {
          return [];
        },
        facts() {
          return { policyProfile: "strict", policy };
        },
      } as unknown as import("../src/brain/governed-turn.js").GovernedTurns,
      journal: {
        async begin() {},
        restrictedCheckouts() {
          return [];
        },
        async finish(_id: string, timing?: import("../src/activity/turn-lifecycle.js").PhaseTimer) {
          if (finished) return;
          finished = true;
          const end = timing?.("final_observation");
          now += 300;
          end?.();
        },
        async bindSession() {},
        summary() {
          return { state: "unknown" };
        },
      } as unknown as import("../src/brain/turn-journal.js").TurnJournal,
    });
    try {
      await runSession(host, {
        authorization: testAuthorization("odysseus"),
        text: "Plan Ithaca",
        attachments: [],
      });
      const record = store.lifecycles()[0]!;
      const delay = mode === "empty" ? 0 : 500;
      const settledAt = 1100 + delay,
        terminal = settledAt + 300;
      const expected =
        mode === "empty"
          ? {
              queuedPaths: 0,
              updates: 0,
              updateMs: 0,
              firstAlreadyRunning: false,
              lastOutcome: null,
            }
          : ({
              queuedPaths: 1,
              updates: 1,
              updateMs: 500,
              firstAlreadyRunning: mode === "joined",
              lastOutcome: mode === "failed" ? "failed" : "complete",
            } as const);
      const indexStep = record.openSubPhases?.find(
        (s) => s.phase === "closing" && s.name === "index_settle",
      );
      expect(indexStep?.indexSettle, "STORED_INDEX_SETTLEMENT_EVIDENCE").toEqual(
        mode === "legacy" ? undefined : expected,
      );
      expect(indexStep).toMatchObject({
        pending: mode !== "empty",
        startedAt: 1100,
        endedAt: mode === "failed" ? null : settledAt,
        elapsedMs: mode === "failed" ? terminal - 1100 : delay,
      });
      expect(
        record.openSubPhases?.find((s) => s.phase === "closing" && s.name === "final_observation"),
      ).toMatchObject({ startedAt: settledAt, endedAt: terminal, elapsedMs: 300 });
      expect(
        record.openSubPhases?.filter((s) => s.name === "journal_finish").map((s) => s.elapsedMs),
      ).toEqual([300]);
      expect(record).toMatchObject({
        endedAt: terminal,
        recorderSettledAt: terminal,
        idleEmittedAt: terminal,
      });
    } finally {
      setup.mockRestore();
      monotonic.mockRestore();
      clock.mockRestore();
      host.close();
      stream.close();
      db.close();
    }
  },
);

test("identical terminal replay emits no new change while a new trailing receipt does", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  try {
    const life = createTurnLifecycle(
      store,
      "turn-replay",
      "ithaca",
      1000,
      () => {},
      () => 1100,
    );
    life.finish("success");
    const terminal = store.lifecycle("turn-replay")!;
    const count = () =>
      (db.query("SELECT count(*) AS count FROM activity_changes").get() as { count: number }).count;
    const before = count();
    store.writeLifecycle(terminal);
    expect(count(), "IDENTICAL_TERMINAL_REPLAY_IS_SILENT").toBe(before);
    store.writeLifecycle({ ...terminal, recorderSettledAt: 1200 });
    expect(count()).toBe(before + 1);
    store.writeLifecycle({ ...terminal, recorderSettledAt: 1200 });
    expect(count(), "IDENTICAL_TRAILING_RECEIPT_IS_SILENT").toBe(before + 1);
    store.writeLifecycle({ ...terminal, recorderSettledAt: 9999, idleEmittedAt: 1300 });
    expect(store.lifecycle("turn-replay")).toMatchObject({
      recorderSettledAt: 1200,
      idleEmittedAt: 1300,
    });
  } finally {
    db.close();
  }
});

test("admission load records a blocked loop and freezes at backend invocation", async () => {
  const db = createUiDb(":memory:");
  const monitor = spyOn(perfHooks, "monitorEventLoopDelay");
  try {
    const store = createActivityStore(db);
    const lifecycle = createTurnLifecycle(store, "ithaca-load", null, Date.now(), () => {});
    lifecycle.mark("dequeuedAt");
    await Bun.sleep(35);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 70);
    lifecycle.mark("backendInvokedAt");
    const load = store.lifecycle("ithaca-load")!.admissionLoad;
    expect(load?.eventLoopMaxMs, "ADMISSION_BLOCKED_LOOP_MAXIMUM").toBeGreaterThanOrEqual(70);
    expect(load?.eventLoopP99Ms).toBeGreaterThan(0);
    expect(load?.atDequeue?.cpuCount).toBeGreaterThan(0);
    expect(load?.atBackendStart?.load1).toBeGreaterThanOrEqual(0);
    const histogram = monitor.mock.results[0]!.value as ReturnType<
      typeof perfHooks.monitorEventLoopDelay
    >;
    expect(histogram.enable(), "MONITOR_DISABLED_AT_BACKEND_START").toBe(true);
    histogram.disable();
    lifecycle.finish("success");
    expect(store.lifecycle("ithaca-load")!.admissionLoad).toEqual(load);
  } finally {
    monitor.mockRestore();
    db.close();
  }
});

test("a single admission delay has its observed maximum as its 99th percentile", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  let now = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    const turn = createTurnLifecycle(
      store,
      "ithaca-one-delay",
      null,
      0,
      () => {},
      () => now,
    );
    turn.startAdmission();
    now = 80;
    turn.mark("backendInvokedAt");
    expect(store.lifecycle("ithaca-one-delay")!.admissionLoad).toMatchObject({
      eventLoopMaxMs: 80,
      eventLoopP99Ms: 80,
    });
  } finally {
    clock.mockRestore();
    db.close();
  }
});

test("admission records a stall before the first tick and ends at refusal before cleanup", async () => {
  const db = createUiDb(":memory:");
  try {
    const store = createActivityStore(db);
    const life = createTurnLifecycle(store, "ithaca-refusal", null, Date.now(), () => {});
    life.startAdmission();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    await Bun.sleep(55);
    life.mark("failureObservedAt");
    const load = store.lifecycle("ithaca-refusal")!.admissionLoad;
    expect(load?.eventLoopMaxMs, "REFUSED_ADMISSION_INCLUDES_INITIAL_STALL").toBeGreaterThanOrEqual(
      80,
    );
    expect(load?.eventLoopP99Ms).toBeGreaterThanOrEqual(80);
    expect(load?.atBackendStart).toBeUndefined();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    life.finish("error");
    expect(store.lifecycle("ithaca-refusal")!.admissionLoad).toEqual(load);
  } finally {
    db.close();
  }
});

test("terminal hold accounting counts shared stops once and partitions overlapping evidence", () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  try {
    const lifecycle = createTurnLifecycle(
      store,
      "ithaca-stops",
      null,
      0,
      () => {},
      () => 200,
    );
    const hold = (
      stoppedAt: number | null,
      resumedAt: number | null,
      inferenceInFlight: boolean | null,
    ) =>
      lifecycle.hold({
        holdId: "loom",
        cause: "periodic",
        causeTurnId: null,
        requestedAt: 12,
        stoppedAt,
        resumedAt,
        inferenceInFlight,
        changedPaths: null,
        otherTurnsStopped: 0,
      });
    hold(10, 30, false);
    hold(10, 30, false);
    hold(50, 65, true);
    hold(60, 70, null);
    hold(85, null, false);
    lifecycle.finish("success");
    expect(store.lifecycle("ithaca-stops")!.stoppedTime).toEqual({
      totalMs: 40,
      intervals: 3,
      sharedHolds: 1,
      openHolds: 1,
      inferenceMs: 15,
      noInferenceMs: 20,
      unknownMs: 5,
    });
    const empty = createTurnLifecycle(
      store,
      "ithaca-empty",
      null,
      0,
      () => {},
      () => 200,
    );
    for (const cause of ["begin", "finish"] as const)
      empty.hold({
        holdId: cause,
        cause,
        causeTurnId: "ithaca-empty",
        requestedAt: 0,
        stoppedAt: null,
        resumedAt: null,
        changedPaths: null,
        otherTurnsStopped: 0,
        inferenceInFlight: null,
      });
    empty.finish("success");
    expect(store.lifecycle("ithaca-empty")!.stoppedTime).toEqual({
      totalMs: 0,
      intervals: 0,
      sharedHolds: 0,
      openHolds: 0,
      inferenceMs: 0,
      noInferenceMs: 0,
      unknownMs: 0,
    });
  } finally {
    db.close();
  }
});

test("inventory duration persists as an internal startup span", async () => {
  const db = createUiDb(":memory:");
  try {
    const store = createActivityStore(db);
    let now = 1000;
    const lifecycle = createTurnLifecycle(
      store,
      "turn-ithaca-inventory",
      null,
      now,
      () => {},
      () => now,
    );
    lifecycle.mark("backendInvokedAt");
    const finish = lifecycle.startupTiming.start("brain_tool_inventory");
    now = 1001;
    finish();
    lifecycle.startupTiming.received();
    lifecycle.finish("success");
    await lifecycle.settled();
    expect(
      store
        .lifecycle("turn-ithaca-inventory")!
        .openSubPhases!.find((span) => span.name === "brain_tool_inventory"),
    ).toEqual({
      phase: "backend",
      name: "brain_tool_inventory",
      startedAt: 1000,
      endedAt: 1001,
      elapsedMs: 1,
    });
  } finally {
    db.close();
  }
});

test("off-loop writeLifecycle coalesces in-flight non-terminal milestones while keeping acceptedAt and terminal durability", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openSqliteWriter } = await import("../src/db/write-worker.js");
  const { createOffloopActivityStore } = await import("../src/activity/store-writes.js");
  const root = mkdtempSync(join(tmpdir(), "odysseus-lifecycle-coalesce-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const rawStore = createOffloopActivityStore(db, writer, { writer: "odysseus-server" });
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let writeCount = 0;
  let onWriteCount = 0;
  const store = Object.create(rawStore) as typeof rawStore;
  Object.defineProperty(store, "writeLifecycle", {
    enumerable: true,
    value: async (
      record: import("@schlessera/brain-ui-sdk/protocol").ActivityTurnLifecycle,
      principalId?: string,
    ) => {
      const index = ++writeCount;
      if (index === 1) await firstBlocked;
      return rawStore.writeLifecycle(record, principalId);
    },
  });
  try {
    let now = 1000;
    const lifecycle = createTurnLifecycle(
      store,
      "turn-coalesce",
      null,
      now,
      () => {
        onWriteCount++;
      },
      () => now,
      "odysseus",
    );
    // acceptedAt is submitted immediately for orphan recovery.
    expect(writeCount, "LIFECYCLE_ACCEPTED_AT_IMMEDIATE").toBe(1);
    now = 1050;
    lifecycle.mark("dequeuedAt");
    now = 1100;
    lifecycle.mark("governedStartedAt");
    now = 1200;
    lifecycle.mark("governedAcquiredAt");
    now = 1250;
    lifecycle.mark("budgetStartedAt");
    now = 1300;
    lifecycle.mark("budgetAdmittedAt");
    now = 1350;
    lifecycle.mark("journalStartedAt");
    now = 1400;
    lifecycle.mark("journalBeganAt");
    now = 1450;
    lifecycle.mark("backendInvokedAt");
    now = 1500;
    lifecycle.firstFrame(null);
    lifecycle.bindSession("ithaca");
    lifecycle.linkBackend("turn-coalesce");
    now = 1550;
    lifecycle.startupTiming.received();
    // All 12 intermediate milestones arrived while write #1 was in flight: still only 1 submitted write.
    expect(writeCount, "LIFECYCLE_INFLIGHT_MILESTONES_COALESCED").toBe(1);
    releaseFirst();
    await lifecycle.settled();
    // Exactly 1 trailing write committed all 12 intermediate milestones.
    expect(writeCount, "LIFECYCLE_TRAILING_WRITE_COUNT").toBe(2);
    expect(onWriteCount, "LIFECYCLE_ONWRITE_PER_COMMIT").toBe(2);
    expect(store.lifecycle("turn-coalesce")).toMatchObject({
      acceptedAt: 1000,
      dequeuedAt: 1050,
      governedStartedAt: 1100,
      governedAcquiredAt: 1200,
      budgetStartedAt: 1250,
      budgetAdmittedAt: 1300,
      journalStartedAt: 1350,
      journalBeganAt: 1400,
      backendInvokedAt: 1450,
      firstFrameAt: 1500,
      firstRelayRequestAt: 1550,
      sessionId: "ithaca",
      backendRunId: "turn-coalesce",
      endedAt: null,
    });
    // Terminal + trailing host receipts persist cleanly and durably.
    now = 1800;
    lifecycle.finish("success");
    now = 1850;
    lifecycle.mark("recorderSettledAt");
    now = 1860;
    lifecycle.mark("idleEmittedAt");
    await lifecycle.settled();
    expect(writeCount, "LIFECYCLE_TERMINAL_COALESCED_COUNT").toBeLessThanOrEqual(4);
    expect(store.lifecycle("turn-coalesce")).toMatchObject({
      outcome: "success",
      endedAt: 1800,
      recorderSettledAt: 1850,
      idleEmittedAt: 1860,
      totalElapsedMs: 800,
      timeToFirstFrameMs: 500,
    });
  } finally {
    releaseFirst();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("off-loop settled() flushes trailing recorderSettledAt that arrives while finish() is in flight", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openSqliteWriter } = await import("../src/db/write-worker.js");
  const { createOffloopActivityStore } = await import("../src/activity/store-writes.js");
  const root = mkdtempSync(join(tmpdir(), "odysseus-lifecycle-settled-trailing-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const rawStore = createOffloopActivityStore(db, writer, { writer: "odysseus-server" });
  let releaseFinish!: () => void;
  const finishBlocked = new Promise<void>((resolve) => {
    releaseFinish = resolve;
  });
  let writeCount = 0;
  const store = Object.create(rawStore) as typeof rawStore;
  Object.defineProperty(store, "writeLifecycle", {
    enumerable: true,
    value: async (
      record: import("@schlessera/brain-ui-sdk/protocol").ActivityTurnLifecycle,
      principalId?: string,
    ) => {
      const index = ++writeCount;
      if (index === 2) await finishBlocked;
      return rawStore.writeLifecycle(record, principalId);
    },
  });
  try {
    let now = 1000;
    const lifecycle = createTurnLifecycle(
      store,
      "turn-settled-trailing",
      "ithaca",
      now,
      () => {},
      () => now,
      "odysseus",
    );
    await lifecycle.settled();
    expect(writeCount).toBe(1);
    now = 1800;
    lifecycle.finish("success");
    expect(writeCount).toBe(2);
    // Start awaiting settled() while finish() is in flight and pendingDirty is false.
    const settling = lifecycle.settled();
    // Trailing recorderSettledAt arrives before finish() completes.
    now = 1850;
    lifecycle.mark("recorderSettledAt");
    releaseFinish();
    await settling;
    expect(writeCount, "LIFECYCLE_SETTLED_FLUSHED_TRAILING_WRITE").toBe(3);
    expect(
      store.lifecycle("turn-settled-trailing")?.recorderSettledAt,
      "LIFECYCLE_SETTLED_DURABLE_RECORDER_SETTLED_AT",
    ).toBe(1850);
  } finally {
    releaseFinish();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("off-loop runSession flushes recorderSettledAt even when idleEmittedAt is skipped", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openSqliteWriter } = await import("../src/db/write-worker.js");
  const { createOffloopActivityStore } = await import("../src/activity/store-writes.js");
  const { createActivityStream } = await import("../src/activity/stream.js");
  const { WsHost } = await import("../src/ws/host.js");
  const { runSession } = await import("../src/ws/run-session.js");
  const { createSessionCatalog } = await import("../src/ws/session-catalog.js");
  const { createStaticBackendRegistry } = await import("../src/agent/backend.js");
  const { makeFakeBackend } = await import("./helpers/fake-backend.js");
  const { testAuthorization } = await import("./helpers/principal.js");
  const root = mkdtempSync(join(tmpdir(), "odysseus-lifecycle-no-idle-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const store = createOffloopActivityStore(db, writer, { writer: "odysseus-server" });
  const stream = createActivityStream(store);
  try {
    // (a) Failure before session_info: turn.sessionId is null so idleEmittedAt is skipped.
    const failingBackend = makeFakeBackend({
      id: "pi",
      async startTurn() {
        throw new Error("odysseus backend refused before session_info");
      },
    });
    const hostA = new WsHost({
      brainPath: hostBrain(),
      registry: createStaticBackendRegistry([failingBackend], "pi"),
      catalog: createSessionCatalog(() => db),
      activity: { store, stream },
    });
    try {
      await runSession(hostA, {
        authorization: testAuthorization("odysseus"),
        text: "Sail before session_info",
        attachments: [],
      });
      await writer.idle();
      const record = store.lifecycles()[0]!;
      expect(record.endedAt).not.toBeNull();
      expect(record.idleEmittedAt).toBeNull();
      expect(
        record.recorderSettledAt,
        "OFFLOOP_RECORDER_SETTLED_FLUSHED_WITHOUT_SESSION",
      ).not.toBeNull();
    } finally {
      hostA.close();
    }

    // (b) Cancelled before backend entry: cancelledBeforeStart is true so idleEmittedAt is skipped.
    const idleBackend = makeFakeBackend({
      id: "pi",
      async startTurn() {
        throw new Error("must not enter backend");
      },
    });
    db.query(
      `INSERT INTO sessions (id, title, created_at, last_active_at, provider_id, backend_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run("ithaca-cancel", "Ithaca", 1, 2, "pi", "pi");
    const hostB = new WsHost({
      brainPath: hostBrain(),
      registry: createStaticBackendRegistry([idleBackend], "pi"),
      catalog: createSessionCatalog(() => db),
      activity: { store, stream },
      governedTurns: {
        async begin(_turnId: string, _opts: { signal?: AbortSignal }) {
          const running = hostB.coordinator.bySession.get("ithaca-cancel");
          if (running) hostB.coordinator.cancelTurn(running, "cancelled during admission");
          throw new Error("cancelled during admission");
        },
        refresh() {},
      } as never,
    });
    try {
      await runSession(hostB, {
        authorization: testAuthorization("odysseus"),
        sessionId: "ithaca-cancel",
        text: "Cancel before start",
        attachments: [],
      });
      await writer.idle();
      const cancelled = store.lifecycles().find((row) => row.sessionId === "ithaca-cancel")!;
      expect(cancelled.outcome).toBe("cancelled");
      expect(cancelled.idleEmittedAt).toBeNull();
      expect(
        cancelled.recorderSettledAt,
        "OFFLOOP_RECORDER_SETTLED_FLUSHED_ON_CANCELLED_BEFORE_START",
      ).not.toBeNull();
    } finally {
      hostB.close();
    }
  } finally {
    stream.close();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("off-loop runSession settles queued follow-up lifecycles cancelled while acceptedAt is in flight", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { openSqliteWriter } = await import("../src/db/write-worker.js");
  const { createOffloopActivityStore } = await import("../src/activity/store-writes.js");
  const { createActivityStream } = await import("../src/activity/stream.js");
  const { WsHost } = await import("../src/ws/host.js");
  const { handleChatMessage, runSession } = await import("../src/ws/run-session.js");
  const { createSessionCatalog } = await import("../src/ws/session-catalog.js");
  const { createStaticBackendRegistry } = await import("../src/agent/backend.js");
  const { makeFakeBackend } = await import("./helpers/fake-backend.js");
  const { testAuthorization } = await import("./helpers/principal.js");
  const root = mkdtempSync(join(tmpdir(), "odysseus-lifecycle-cancelled-queued-"));
  const db = createUiDb(join(root, "ui.db"));
  const writer = openSqliteWriter(db);
  const rawStore = createOffloopActivityStore(db, writer, { writer: "odysseus-server" });
  const stream = createActivityStream(rawStore);
  let releaseQueuedAccept!: () => void;
  const queuedAcceptBlocked = new Promise<void>((resolve) => {
    releaseQueuedAccept = resolve;
  });
  let markQueuedCancelled!: () => void;
  const queuedCancelled = new Promise<void>((resolve) => {
    markQueuedCancelled = resolve;
  });
  let queuedTurnId: string | undefined;
  let queuedWriteCount = 0;
  const store = Object.create(rawStore) as typeof rawStore;
  Object.defineProperty(store, "writeLifecycle", {
    enumerable: true,
    value: async (
      record: import("@schlessera/brain-ui-sdk/protocol").ActivityTurnLifecycle,
      principalId?: string,
    ) => {
      if (record.queuedAt !== undefined) {
        queuedTurnId = record.turnId;
        const count = ++queuedWriteCount;
        if (count === 1) await queuedAcceptBlocked;
      }
      return rawStore.writeLifecycle(record, principalId);
    },
  });
  db.query(
    `INSERT INTO sessions (id, title, created_at, last_active_at, provider_id, backend_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("ithaca-queued-cancel", "Ithaca", 1, 2, "pi", "pi");
  const ws = { send() {}, close() {} } as unknown as import("hono/ws").WSContext;
  const backend = makeFakeBackend({
    id: "pi",
    async startTurn(req) {
      req.bridge.emit({ type: "session_info", sessionId: "ithaca-queued-cancel", isNew: false });
      const running = host.coordinator.bySession.get("ithaca-queued-cancel")!;
      // Enqueue a follow-up while turn 1 runs; its acceptedAt write blocks in-flight.
      await handleChatMessage(host, ws, {
        authorization: testAuthorization("odysseus"),
        sessionId: "ithaca-queued-cancel",
        text: "Queued follow-up cancelled mid-flight",
        attachments: [],
        requestId: "req-queued-cancel",
      });
      // Cancel splices the queued entry out of turn.queue and calls finish("cancelled")
      // while acceptedAt is still inFlight on the off-loop store.
      host.coordinator.cancelTurn(running, "cancelled while queued acceptedAt in flight");
      markQueuedCancelled();
    },
  });
  const host = new WsHost({
    brainPath: hostBrain(),
    registry: createStaticBackendRegistry([backend], "pi"),
    catalog: createSessionCatalog(() => db),
    activity: { store, stream },
  });
  try {
    let runSessionSettled = false;
    const sessionPromise = runSession(host, {
      authorization: testAuthorization("odysseus"),
      sessionId: "ithaca-queued-cancel",
      text: "First turn",
      attachments: [],
    }).then(() => {
      runSessionSettled = true;
    });
    await queuedCancelled;
    await writer.idle();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(runSessionSettled, "RUN_SESSION_WAITS_FOR_CANCELLED_QUEUED_LIFECYCLE").toBe(false);
    releaseQueuedAccept();
    await sessionPromise;
    expect(queuedTurnId, "QUEUED_FOLLOWUP_CREATED_LIFECYCLE").toBeDefined();
    expect(queuedWriteCount, "CANCELLED_QUEUED_LIFECYCLE_FINISH_SUBMITTED").toBe(2);
    expect(
      store.lifecycle(queuedTurnId!)?.outcome,
      "CANCELLED_QUEUED_LIFECYCLE_DURABLE_BEFORE_RUN_SESSION_RESOLVES",
    ).toBe("cancelled");
  } finally {
    releaseQueuedAccept();
    host.close();
    stream.close();
    await writer.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
