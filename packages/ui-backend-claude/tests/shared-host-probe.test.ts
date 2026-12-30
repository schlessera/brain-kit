import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { query } from "@anthropic-ai/claude-agent-sdk";
import * as internal from "@schlessera/brain-host-runtime/internal";
import {
  consumeWorkerHostQualification,
  invalidateWorkerHostOnLaunchFailure,
  WorkerHostError,
} from "@schlessera/brain-host-runtime";
import {
  prepareWorkerSandbox,
  qualifyWorkerHostForTurnAsync,
  workerHostBoundary,
  type WorkerHostProbe,
  type WorkerHostProbeOptions,
} from "@schlessera/brain-host-runtime/internal";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createClaudeBackend } from "../src/backend.js";
import { defineProfiles } from "../src/profiles.js";
import { createWorkerSpawn } from "../src/worker-spawn.js";

const ROOT = resolve(import.meta.dir, "../../..");
const native = process.platform === "linux" && Boolean(Bun.which("bwrap"));
const MiB = 1024 * 1024;
const dirs: string[] = [];
const cleanups: Array<() => void> = [];
const originalApiKey = process.env.CLAUDE_SHARED_PROBE_UNIT_KEY;
const originalConfig = process.env.CLAUDE_CONFIG_DIR;
const originalLimits = process.env.BRAIN_UI_WORKER_LIMITS;

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  if (originalApiKey === undefined) delete process.env.CLAUDE_SHARED_PROBE_UNIT_KEY;
  else process.env.CLAUDE_SHARED_PROBE_UNIT_KEY = originalApiKey;
  if (originalConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalConfig;
  if (originalLimits === undefined) delete process.env.BRAIN_UI_WORKER_LIMITS;
  else process.env.BRAIN_UI_WORKER_LIMITS = originalLimits;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/odysseus-claude-handoff-"));
  dirs.push(root);
  const brainA = join(root, "brain-a");
  const brainB = join(root, "brain-b");
  const config = join(root, "config");
  const home = join(root, "home");
  mkdirSync(join(brainA, "notes"), { recursive: true });
  mkdirSync(join(brainB, "notes"), { recursive: true });
  mkdirSync(config);
  mkdirSync(home);
  writeFileSync(join(config, "settings.json"), "{}");
  process.env.CLAUDE_SHARED_PROBE_UNIT_KEY = "sk-ant-api03-odysseus";
  process.env.CLAUDE_CONFIG_DIR = config;
  return { root, brainA, brainB, config, home };
}

const profiles = defineProfiles([
  { id: "api", label: "API", apiKeyEnv: "CLAUDE_SHARED_PROBE_UNIT_KEY", source: "declared" },
]);

function spawningQuery(config: string, home: string, onOutput?: (text: string) => void) {
  return ((params: { options: { spawnClaudeCodeProcess?: Function } }) => {
    return (async function* () {
      const child = params.options.spawnClaudeCodeProcess!({
        command: "/bin/sh",
        args: ["-c", "printf ithaca"],
        env: { CLAUDE_CONFIG_DIR: config, HOME: home },
        signal: new AbortController().signal,
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.stdin.end();
      await new Promise<void>((done, fail) => {
        child.once("exit", () => done());
        child.once("error", fail);
      });
      onOutput?.(out);
      yield {
        type: "result",
        subtype: "success",
        session_id: "22222222-2222-4222-8222-222222222222",
        is_error: false,
        result: "Ithaca",
        duration_ms: 1,
        num_turns: 1,
      };
    })();
  }) as unknown as typeof query;
}

describe("Claude backend single-turn host-qualification handoff (#4398)", () => {
  test.skipIf(!native)(
    "standalone turns without handoff run both turn-runner and launch probes; matching handoff skips only turn-runner while preserving launch probe options",
    async () => {
      const f = fixture();
      const calls: Array<{ brainPath: string; options: WorkerHostProbeOptions | undefined }> = [];
      const origProbeAsync = workerHostBoundary.probeAsync.bind(workerHostBoundary);
      const probeSpy = spyOn(workerHostBoundary, "probeAsync").mockImplementation(
        async (brainPath, options) => {
          calls.push({ brainPath, options: options ? { ...options } : undefined });
          return origProbeAsync(brainPath, options);
        },
      );
      cleanups.push(() => probeSpy.mockRestore());

      const sandbox = prepareWorkerSandbox(f.brainA, { profile: "governed", areas: [] });
      let output = "";
      const backend = createClaudeBackend({
        brainPath: f.brainA,
        profiles,
        queryFn: spawningQuery(f.config, f.home, (t) => {
          output = t;
        }),
        log: () => {},
      });

      // 1. Standalone caller without handoff: runs turn-runner probe + launch probe (2 backend probes).
      await backend.startTurn({
        prompt: "Standalone voyage",
        turnId: "standalone-1",
        signal: new AbortController().signal,
        workerSandbox: sandbox,
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      });
      expect(output).toBe("ithaca");
      expect(calls, "STANDALONE_RUNS_BOTH_BACKEND_PROBES").toHaveLength(2);
      expect(calls[0]?.options).toEqual({});
      expect(calls[1]?.options).toEqual({
        restricted: false,
        stateBytes: 64 * MiB,
        turnTempBytes: 256 * MiB,
        profile: "governed",
      });

      // 2. Hosted turn with matching single-turn handoff: 1 admission probe + 0 turn-runner + 1 launch = 2 total.
      calls.length = 0;
      output = "";
      const steps: string[] = [];
      const qualified = await qualifyWorkerHostForTurnAsync(f.brainA, {
        turnId: "hosted-turn-1",
        probeOptions: { restricted: false },
      });
      expect(calls, "ADMISSION_RAN_ONE_PROBE").toHaveLength(1);
      await backend.startTurn({
        prompt: "Hosted voyage",
        turnId: "hosted-turn-1",
        signal: new AbortController().signal,
        workerSandbox: sandbox,
        workerHostQualification: qualified.handoff,
        startupTiming: {
          start(name) {
            steps.push(`start:${name}`);
            return () => steps.push(`end:${name}`);
          },
          worker() {},
          missing() {},
          received() {},
        },
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      });
      expect(output).toBe("ithaca");
      expect(calls, "MATCHING_HANDOFF_SHARED_ADMISSION_AND_TURN_RUNNER").toHaveLength(2);
      expect(calls[1]?.options, "LAUNCH_PROBE_UNCHANGED").toEqual({
        restricted: false,
        stateBytes: 64 * MiB,
        turnTempBytes: 256 * MiB,
        profile: "governed",
      });
      expect(steps).toContain("start:host_probe");
      expect(steps).toContain("end:host_probe");
      expect(steps).toContain("start:worker_host_probe");
      expect(steps).toContain("end:worker_host_probe");

      // 3. Reusing turn 1's already-consumed handoff on turn 2 qualifies afresh (2 backend probes).
      calls.length = 0;
      await backend.startTurn({
        prompt: "Second voyage",
        turnId: "hosted-turn-2",
        signal: new AbortController().signal,
        workerSandbox: sandbox,
        workerHostQualification: qualified.handoff,
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      });
      expect(calls, "SECOND_TURN_QUALIFIES_AFRESH").toHaveLength(2);
    },
  );

  test("mismatched brain, changed limits, expired handoff and forged flag all qualify afresh and refuse if probe fails", async () => {
    const f = fixture();
    let probeCalls = 0;
    let probeAnswer: WorkerHostProbe = { ok: true };
    const probeSpy = spyOn(workerHostBoundary, "probe").mockImplementation(() => {
      probeCalls++;
      return probeAnswer;
    });
    cleanups.push(() => probeSpy.mockRestore());

    let queryCalls = 0;
    const backend = createClaudeBackend({
      brainPath: f.brainA,
      profiles,
      queryFn: (() => {
        queryCalls++;
        throw new Error("should not reach SDK when probe refuses");
      }) as unknown as typeof query,
      log: () => {},
    });

    // Case 1: Handoff issued for brainB cannot satisfy backend for brainA.
    const wrongBrain = await qualifyWorkerHostForTurnAsync(f.brainB, { turnId: "t-brain" });
    probeCalls = 0;
    probeAnswer = { ok: false, requirement: "fresh probe refused for brainA" };
    await expect(
      backend.startTurn({
        prompt: "wrong brain",
        turnId: "t-brain",
        signal: new AbortController().signal,
        workerHostQualification: wrongBrain.handoff,
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      }),
    ).rejects.toThrow("fresh probe refused for brainA");
    expect(probeCalls).toBe(1);
    expect(queryCalls).toBe(0);

    // Case 2: Limits changed between admission and turn-runner.
    probeAnswer = { ok: true };
    process.env.BRAIN_UI_WORKER_LIMITS = "processes=4096";
    const changedLimits = await qualifyWorkerHostForTurnAsync(f.brainA, { turnId: "t-limits" });
    process.env.BRAIN_UI_WORKER_LIMITS = "processes=1024";
    probeCalls = 0;
    probeAnswer = { ok: false, requirement: "fresh probe refused after limits change" };
    await expect(
      backend.startTurn({
        prompt: "changed limits",
        turnId: "t-limits",
        signal: new AbortController().signal,
        workerHostQualification: changedLimits.handoff,
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      }),
    ).rejects.toThrow("fresh probe refused after limits change");
    expect(probeCalls).toBe(1);
    expect(queryCalls).toBe(0);

    // Case 3: Expired handoff qualifies afresh.
    probeAnswer = { ok: true };
    let now = 5_000;
    const expired = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "t-expired",
      ttlMs: 500,
      now: () => now,
    });
    now = 5_500;
    probeCalls = 0;
    probeAnswer = { ok: false, requirement: "fresh probe refused after expiry" };
    await expect(
      backend.startTurn({
        prompt: "expired",
        turnId: "t-expired",
        signal: new AbortController().signal,
        workerHostQualification: expired.handoff,
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      }),
    ).rejects.toThrow("fresh probe refused after expiry");
    expect(probeCalls).toBe(1);
    expect(queryCalls).toBe(0);

    // Case 4: Forged unscoped boolean/object is rejected and runs fresh probe.
    probeCalls = 0;
    probeAnswer = { ok: false, requirement: "fresh probe refused forged flag" };
    await expect(
      backend.startTurn({
        prompt: "forged",
        turnId: "t-forged",
        signal: new AbortController().signal,
        workerHostQualification: { ok: true, invalidate() {} } as never,
        bridge: { emit: () => {}, requestPermission: async () => ({ behavior: "allow" }) },
      }),
    ).rejects.toThrow("fresh probe refused forged flag");
    expect(probeCalls).toBe(1);
    expect(queryCalls).toBe(0);
  });

  test("pre-payload launch failure invalidates handoff, triggers immediate real re-probe, releases reservation and never retries payload", async () => {
    const f = fixture();
    const probeOptionsSeen: Array<WorkerHostProbeOptions | undefined> = [];
    const probeSpy = spyOn(workerHostBoundary, "probe").mockImplementation((_brain, opts) => {
      probeOptionsSeen.push(opts ? { ...opts } : undefined);
      return probeOptionsSeen.length <= 2
        ? { ok: true }
        : { ok: false, requirement: "reprobe detected broken namespaces" };
    });
    cleanups.push(() => probeSpy.mockRestore());

    let launchAttempts = 0;
    const launchSpy = spyOn(internal, "launchAgentWorkerAsync").mockImplementation(async () => {
      launchAttempts++;
      throw new WorkerHostError("bubblewrap failed before payload");
    });
    cleanups.push(() => launchSpy.mockRestore());

    const reprobes: WorkerHostProbe[] = [];
    const qualified = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "t-launch-fail",
      probeOptions: { restricted: false },
      reprobe: async (opts) => {
        const result = await workerHostBoundary.probeAsync(f.brainA, opts);
        reprobes.push(result);
        return result;
      },
    });
    const ledger = internal.createStateLedger();
    const sandbox = prepareWorkerSandbox(f.brainA, { profile: "governed", areas: [] });
    const spawner = createWorkerSpawn(
      f.brainA,
      {},
      new AbortController().signal,
      undefined,
      sandbox,
      undefined,
      undefined,
      {
        ledger,
        limits: { allowanceBytes: 64 * MiB, budgetBytes: 192 * MiB },
        turnTempLimits: { allowanceBytes: 256 * MiB, budgetBytes: 768 * MiB },
        hostQualification: qualified.handoff,
      },
    );

    const child = spawner.spawn({
      command: "/bin/sh",
      args: ["-c", "printf never"],
      env: { CLAUDE_CONFIG_DIR: f.config, HOME: f.home },
      signal: new AbortController().signal,
    } as never);
    const errorSeen = await new Promise<unknown>((resolveErr) => {
      child.once("error", resolveErr);
    });
    await spawner.finish();

    expect(errorSeen).toBeInstanceOf(WorkerHostError);
    expect(String(errorSeen)).toContain("bubblewrap failed before payload");
    // Original error is preserved on startFailure too.
    expect(spawner.startFailure()).toBeInstanceOf(WorkerHostError);
    // Launch attempted strictly ONCE (no blind payload retry).
    expect(launchAttempts, "NO_BLIND_PAYLOAD_RETRY").toBe(1);
    // Reservation released completely (no resource owner left behind).
    expect(ledger.live, "RESERVATION_RELEASED").toBe(0);
    // Probes: 1 admission + 1 launch probe + 1 immediate real re-probe after launch failure = 3.
    expect(probeOptionsSeen, "ADMISSION_LAUNCH_AND_IMMEDIATE_REPROBE").toHaveLength(3);
    expect(reprobes).toEqual([{ ok: false, requirement: "reprobe detected broken namespaces" }]);
    // Handoff is invalidated and cannot be consumed afterward.
    expect(
      consumeWorkerHostQualification(qualified.handoff, {
        brainPath: f.brainA,
        turnId: "t-launch-fail",
      }),
      "HANDOFF_INVALIDATED_ON_LAUNCH_FAILURE",
    ).toBeUndefined();
  });

  test.skipIf(!native)(
    "launch probe refusal records failure, invalidates handoff before cleanup, starts no payload and recovers on next turn",
    async () => {
      const f = fixture();
      let probeCount = 0;
      const origProbeAsync = workerHostBoundary.probeAsync.bind(workerHostBoundary);
      const probeSpy = spyOn(workerHostBoundary, "probeAsync").mockImplementation(
        async (brainPath, opts) => {
          probeCount++;
          // Probe 1 (turn 1 admission) passes; Probe 2 (turn 1 launch probe) refuses;
          // Probes 3 & 4 (turn 2 admission + launch probe) run real probes and pass.
          if (probeCount === 2) return { ok: false, requirement: "launch probe size unsupported" };
          return origProbeAsync(brainPath, opts);
        },
      );
      cleanups.push(() => probeSpy.mockRestore());

      let launchCalls = 0;
      const origLaunch = internal.launchAgentWorkerAsync;
      const launchSpy = spyOn(internal, "launchAgentWorkerAsync").mockImplementation(
        async (input) => {
          if (input.command.includes("/bin/sh")) launchCalls++;
          return origLaunch(input);
        },
      );
      cleanups.push(() => launchSpy.mockRestore());

      const recordedFailures: Array<Extract<WorkerHostProbe, { ok: false }>> = [];
      const qualified1 = await qualifyWorkerHostForTurnAsync(f.brainA, {
        turnId: "t-launch-probe-refusal-1",
        probeOptions: { restricted: false },
        recordFailure: (failure) => recordedFailures.push(failure),
      });

      let preCleanupObserved = false;
      let preCleanupRecorded: Array<Extract<WorkerHostProbe, { ok: false }>> = [];
      let preCleanupResidualReprobe: unknown = "unset";
      let turn2Output = "";
      const sandbox = prepareWorkerSandbox(f.brainA, { profile: "governed", areas: [] });

      const backend = createClaudeBackend({
        brainPath: f.brainA,
        profiles,
        queryFn: ((params: { options: { spawnClaudeCodeProcess?: Function } }) =>
          (async function* () {
            const child = params.options.spawnClaudeCodeProcess!({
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
            try {
              const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
                child.once("exit", (code: number | null) => resolveExit(code));
                child.once("error", rejectExit);
              });
              expect(exitCode).toBe(0);
            } catch (error) {
              // Strictly AFTER worker-spawn's launch-probe catch and BEFORE turnCleanup:
              // recordWorkerHostLaunchProbeFailure must ALREADY have recorded the refusal and
              // deleted the handoff record from host-runtime's WeakMap.
              preCleanupObserved = true;
              preCleanupRecorded = [...recordedFailures];
              preCleanupResidualReprobe = await invalidateWorkerHostOnLaunchFailure(
                qualified1.handoff,
              );
              throw error;
            }
            turn2Output = out;
            yield {
              type: "result",
              subtype: "success",
              session_id: "44444444-4444-4444-8444-444444444444",
              is_error: false,
              result: "Ithaca recovered",
              duration_ms: 1,
              num_turns: 1,
            };
          })()) as unknown as typeof query,
        log: () => {},
      });

      // Turn 1: admission passes (probe 1), launch probe refuses (probe 2), no payload launches.
      const frames1: ServerMessage[] = [];
      await backend.startTurn({
        prompt: "launch probe fails",
        turnId: "t-launch-probe-refusal-1",
        signal: new AbortController().signal,
        workerSandbox: sandbox,
        workerHostQualification: qualified1.handoff,
        bridge: {
          emit: (frame) => frames1.push(frame),
          requestPermission: async () => ({ behavior: "allow" }),
        },
      });

      expect(preCleanupObserved, "LAUNCH_PROBE_REFUSAL_OBSERVED_BEFORE_CLEANUP").toBe(true);
      expect(preCleanupRecorded, "LAUNCH_PROBE_REFUSAL_RECORDED_BEFORE_CLEANUP").toEqual([
        { ok: false, requirement: "launch probe size unsupported" },
      ]);
      // If worker-spawn had NOT invalidated and removed the handoff record on launch-probe refusal,
      // invalidateWorkerHostOnLaunchFailure would still find it live here and trigger an extra probe.
      expect(preCleanupResidualReprobe, "HANDOFF_INVALIDATED_BEFORE_TURN_CLEANUP").toBeUndefined();
      expect(probeCount, "TURN_1_RAN_ADMISSION_AND_REFUSED_LAUNCH_PROBE_ONLY").toBe(2);
      expect(launchCalls, "NO_PAYLOAD_LAUNCH_AFTER_LAUNCH_PROBE_REFUSAL").toBe(0);
      expect(recordedFailures).toEqual([
        { ok: false, requirement: "launch probe size unsupported" },
      ]);
      expect(frames1).toContainEqual(
        expect.objectContaining({
          type: "error",
          failure: expect.objectContaining({
            errorClass: "worker_host_unsupported",
            message: expect.stringContaining("launch probe size unsupported"),
          }),
        }),
      );
      expect(
        consumeWorkerHostQualification(qualified1.handoff, {
          brainPath: f.brainA,
          turnId: "t-launch-probe-refusal-1",
        }),
      ).toBeUndefined();

      // Turn 2: fresh admission (probe 3) + fresh launch probe (probe 4) both pass and the turn recovers cleanly.
      const qualified2 = await qualifyWorkerHostForTurnAsync(f.brainA, {
        turnId: "t-launch-probe-refusal-2",
        probeOptions: { restricted: false },
        recordFailure: (failure) => recordedFailures.push(failure),
      });
      const frames2: ServerMessage[] = [];
      await backend.startTurn({
        prompt: "recovered turn after launch probe refusal",
        turnId: "t-launch-probe-refusal-2",
        signal: new AbortController().signal,
        workerSandbox: sandbox,
        workerHostQualification: qualified2.handoff,
        bridge: {
          emit: (frame) => frames2.push(frame),
          requestPermission: async () => ({ behavior: "allow" }),
        },
      });

      expect(probeCount, "RECOVERY_TURN_RAN_PROBES_3_AND_4").toBe(4);
      expect(launchCalls, "RECOVERY_TURN_LAUNCHED_REAL_PAYLOAD").toBe(1);
      expect(turn2Output, "RECOVERY_TURN_PAYLOAD_OUTPUT").toBe("ithaca");
      expect(recordedFailures, "NO_NEW_FAILURE_ON_RECOVERY_TURN").toHaveLength(1);
      expect(frames2, "RECOVERY_TURN_SUCCEEDED").toContainEqual(
        expect.objectContaining({
          type: "result",
          outcome: "success",
        }),
      );
    },
  );
});
