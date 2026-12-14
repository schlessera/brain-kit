import { expect, test } from "bun:test";
import {
  instrumentWorkerHostProbes,
  requireTurnWorkerHostProbeCounts,
  summarizeTurnWorkerHostProbes,
  type WorkerHostProbeBoundary,
  type WorkerHostProbeEvent,
} from "../native-proof/worker-host-probes.js";

test("instrumentWorkerHostProbes preserves async probeAsync without sync fallback and attributes active turns", async () => {
  let syncCalls = 0;
  let asyncCalls = 0;
  let clock = 100;
  const active: string[] = [];
  const recorded: WorkerHostProbeEvent[] = [];

  const realSync: WorkerHostProbeBoundary["probe"] = () => {
    syncCalls++;
    clock += 12;
    return { ok: true };
  };
  const realAsync: WorkerHostProbeBoundary["probeAsync"] = async () => {
    asyncCalls++;
    clock += 25;
    return { ok: true };
  };
  const boundary: WorkerHostProbeBoundary = {
    probe: realSync,
    probeAsync: async (brainPath, options) =>
      boundary.probe === realSync
        ? realAsync(brainPath, options)
        : boundary.probe(brainPath, options),
  };

  const restore = instrumentWorkerHostProbes(
    boundary,
    { probe: realSync, probeAsync: realAsync },
    () => active,
    (ev) => recorded.push(ev),
    () => clock,
  );
  try {
    // Boot probe with no active turns.
    boundary.probe("/brain", { restricted: false });
    // Single active turn: admission + launch probe, both async (must NOT call realSync).
    active.push("turn-1");
    await boundary.probeAsync("/brain", { restricted: false });
    await boundary.probeAsync("/brain", {
      restricted: false,
      stateBytes: 64 * 1024 * 1024,
      turnTempBytes: 256 * 1024 * 1024,
      profile: "governed",
    });
    // Overlapping turns: must stay ambiguous (turnId: null) rather than misattributing.
    active.push("turn-2");
    await boundary.probeAsync("/brain", { restricted: false });
  } finally {
    restore();
  }

  expect(syncCalls, "ASYNC_PROBES_NEVER_DEGRADED_TO_SYNC").toBe(1);
  expect(asyncCalls, "REAL_ASYNC_PROBES_USED").toBe(3);
  expect(boundary.probe).toBe(realSync);
  expect(recorded).toEqual([
    {
      mode: "sync",
      turnId: null,
      activeTurnIds: [],
      elapsedMs: 12,
      restricted: false,
      profile: null,
      stateBytes: null,
      turnTempBytes: null,
      ok: true,
    },
    {
      mode: "async",
      turnId: "turn-1",
      activeTurnIds: ["turn-1"],
      elapsedMs: 25,
      restricted: false,
      profile: null,
      stateBytes: null,
      turnTempBytes: null,
      ok: true,
    },
    {
      mode: "async",
      turnId: "turn-1",
      activeTurnIds: ["turn-1"],
      elapsedMs: 25,
      restricted: false,
      profile: "governed",
      stateBytes: 64 * 1024 * 1024,
      turnTempBytes: 256 * 1024 * 1024,
      ok: true,
    },
    {
      mode: "async",
      turnId: null,
      activeTurnIds: ["turn-1", "turn-2"],
      elapsedMs: 25,
      restricted: false,
      profile: null,
      stateBytes: null,
      turnTempBytes: null,
      ok: true,
    },
  ]);
});

test("summarizeTurnWorkerHostProbes and requireTurnWorkerHostProbeCounts record per-turn counts and reject 3-probe regressions", () => {
  const mkTurnEvents = (turnId: string, count: number, launchHasAllowances = true) => {
    const out: Record<string, unknown>[] = [];
    out.push({
      kind: "worker_host_probe",
      mode: "async",
      turnId,
      activeTurnIds: [turnId],
      elapsedMs: 22,
      restricted: false,
      profile: null,
      stateBytes: null,
      turnTempBytes: null,
      ok: true,
    });
    if (count >= 3) {
      out.push({
        kind: "worker_host_probe",
        mode: "async",
        turnId,
        activeTurnIds: [turnId],
        elapsedMs: 21,
        restricted: false,
        profile: null,
        stateBytes: null,
        turnTempBytes: null,
        ok: true,
      });
    }
    if (count >= 2) {
      out.push({
        kind: "worker_host_probe",
        mode: "async",
        turnId,
        activeTurnIds: [turnId],
        elapsedMs: 28,
        restricted: false,
        profile: launchHasAllowances ? "governed" : null,
        stateBytes: launchHasAllowances ? 64 * 1024 * 1024 : null,
        turnTempBytes: launchHasAllowances ? 256 * 1024 * 1024 : null,
        ok: true,
      });
    }
    return out;
  };

  const warmIds = ["w1", "w2", "w3", "w4", "w5"];
  const rows: Record<string, unknown>[] = [
    { kind: "ready", port: 1234 },
    {
      kind: "worker_host_probe",
      mode: "sync",
      turnId: null,
      activeTurnIds: [],
      elapsedMs: 19,
      restricted: false,
      profile: null,
      stateBytes: null,
      turnTempBytes: null,
      ok: true,
    },
    ...mkTurnEvents("first", 2),
    ...warmIds.flatMap((id) => mkTurnEvents(id, 2)),
    ...mkTurnEvents("idle", 2),
    ...mkTurnEvents("backlog", 2),
  ];

  const summary = summarizeTurnWorkerHostProbes("claude", rows, {
    scenarios: {
      firstAfterStart: "first",
      idleChanges: "idle",
      retentionBacklog: "backlog",
    },
    harbourTurnIds: warmIds,
    warmTurnIds: warmIds,
  });

  expect(summary.warmCounts).toEqual([2, 2, 2, 2, 2]);
  expect(summary.warmMedianCount).toBe(2);
  expect(summary.warmMedianTotalMs).toBe(50);
  expect(summary.nonTurnProbes).toBe(1);
  expect(summary.ambiguousTurnProbes).toBe(0);
  expect(summary.scenarios.firstAfterStart?.count).toBe(2);
  expect(summary.scenarios.idleChanges?.count).toBe(2);
  expect(summary.scenarios.retentionBacklog?.count).toBe(2);
  expect(() => requireTurnWorkerHostProbeCounts(summary)).not.toThrow();

  // Regression: 3 probes on one warm Claude turn must fail the contract check.
  const regressed = summarizeTurnWorkerHostProbes(
    "claude",
    [
      ...mkTurnEvents("first", 2),
      ...warmIds.map((id) => mkTurnEvents(id, id === "w3" ? 3 : 2)).flat(),
    ],
    {
      scenarios: { firstAfterStart: "first", idleChanges: null, retentionBacklog: null },
      harbourTurnIds: warmIds,
      warmTurnIds: warmIds,
    },
  );
  expect(regressed.warmCounts).toEqual([2, 2, 3, 2, 2]);
  expect(() => requireTurnWorkerHostProbeCounts(regressed)).toThrow(
    "OBSERVATION_TIMING_WORKER_HOST_PROBE_COUNT claude warm-2 expected=2 actual=3",
  );

  // Regression: launch probe stripped of worker allowances must fail for Claude.
  const missingLaunchAllowances = summarizeTurnWorkerHostProbes(
    "claude",
    [...mkTurnEvents("first", 2, false), ...warmIds.flatMap((id) => mkTurnEvents(id, 2))],
    {
      scenarios: { firstAfterStart: "first", idleChanges: null, retentionBacklog: null },
      harbourTurnIds: warmIds,
      warmTurnIds: warmIds,
    },
  );
  expect(() => requireTurnWorkerHostProbeCounts(missingLaunchAllowances)).toThrow(
    "OBSERVATION_TIMING_CLAUDE_LAUNCH_PROBE_ALLOWANCES_MISSING firstAfterStart",
  );

  // Pi keeps 2 probes (admission + launch probe without Claude's governed/stateBytes fields).
  const piSummary = summarizeTurnWorkerHostProbes(
    "pi",
    [...mkTurnEvents("first", 2, false), ...warmIds.flatMap((id) => mkTurnEvents(id, 2, false))],
    {
      scenarios: { firstAfterStart: "first", idleChanges: null, retentionBacklog: null },
      harbourTurnIds: warmIds,
      warmTurnIds: warmIds,
    },
  );
  expect(() => requireTurnWorkerHostProbeCounts(piSummary)).not.toThrow();
});
