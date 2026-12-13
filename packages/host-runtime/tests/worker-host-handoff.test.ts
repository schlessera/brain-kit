import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as identity from "../src/server/worker-identity.js";
import {
  consumeWorkerHostQualification,
  invalidateWorkerHostOnLaunchFailure,
  invalidateWorkerHostQualification,
  qualifyWorkerHostForTurnAsync,
  recordWorkerHostLaunchProbeFailure,
  WORKER_HOST_QUALIFICATION_TTL_MS,
} from "../src/server/worker-host-handoff.js";
import {
  workerHostBoundary,
  WorkerHostError,
  type WorkerHostProbe,
  type WorkerHostProbeOptions,
} from "../src/server/worker-launcher.js";

const cleanups: Array<() => void> = [];
const dirs: string[] = [];
const originalHelper = process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
const originalLimits = process.env.BRAIN_UI_WORKER_LIMITS;

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
  if (originalHelper === undefined) delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
  else process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = originalHelper;
  if (originalLimits === undefined) delete process.env.BRAIN_UI_WORKER_LIMITS;
  else process.env.BRAIN_UI_WORKER_LIMITS = originalLimits;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "odysseus-handoff-"));
  dirs.push(root);
  const brainA = join(root, "brain-a");
  const brainB = join(root, "brain-b");
  const stateA = join(root, "state-a");
  const stateB = join(root, "state-b");
  mkdirSync(brainA);
  mkdirSync(brainB);
  mkdirSync(stateA);
  mkdirSync(stateB);
  return { root, brainA, brainB, stateA, stateB };
}

function mockProbe(result: WorkerHostProbe = { ok: true }) {
  const spy = spyOn(workerHostBoundary, "probe").mockReturnValue(result);
  cleanups.push(() => spy.mockRestore());
  return spy;
}

function mockIdentityHelper(path = "/fixture/odysseus-identity-helper") {
  const orig = identity.workerIdentityHelper;
  const spy = spyOn(identity, "workerIdentityHelper").mockImplementation(() =>
    process.env.BRAIN_UI_WORKER_IDENTITY_HELPER === path ? path : orig(),
  );
  cleanups.push(() => spy.mockRestore());
  return path;
}

describe("worker-host single-turn qualification handoff (#4398)", () => {
  test("rejects absent, forged plain objects and unscoped boolean flags", () => {
    const f = fixture();
    for (const candidate of [
      undefined,
      { invalidate() {} },
      { ok: true, invalidate() {} } as never,
      true as never,
      {} as never,
    ]) {
      expect(
        consumeWorkerHostQualification(candidate, {
          brainPath: f.brainA,
          turnId: "turn-1",
        }),
        "FORGED_OR_ABSENT_HANDOFF_REJECTED",
      ).toBeUndefined();
    }
  });

  test("single-use, turn-bound, and rejects missing or different turnId", async () => {
    const f = fixture();
    mockProbe({ ok: true });
    const { handoff } = await qualifyWorkerHostForTurnAsync(f.brainA, { turnId: "turn-1" });
    expect(handoff).toBeDefined();

    // Missing or mismatched turnId never consumes the handle.
    expect(
      consumeWorkerHostQualification(handoff, { brainPath: f.brainA, turnId: undefined }),
      "MISSING_TURN_ID_REJECTED",
    ).toBeUndefined();
    expect(
      consumeWorkerHostQualification(handoff, { brainPath: f.brainA, turnId: "" }),
      "EMPTY_TURN_ID_REJECTED",
    ).toBeUndefined();
    expect(
      consumeWorkerHostQualification(handoff, { brainPath: f.brainA, turnId: "turn-2" }),
      "DIFFERENT_TURN_ID_REJECTED",
    ).toBeUndefined();

    // Exact match consumes once.
    expect(
      consumeWorkerHostQualification(handoff, { brainPath: f.brainA, turnId: "turn-1" }),
      "EXACT_MATCH_CONSUMED_ONCE",
    ).toEqual({ ok: true });

    // Second consume on the same turn is rejected (single-use).
    expect(
      consumeWorkerHostQualification(handoff, { brainPath: f.brainA, turnId: "turn-1" }),
      "SECOND_CONSUME_REJECTED",
    ).toBeUndefined();

    // Empty turnId at issue time never mints a handle.
    const emptyTurn = await qualifyWorkerHostForTurnAsync(f.brainA, { turnId: "" });
    expect(emptyTurn.handoff, "EMPTY_ISSUE_TURN_ID_NO_HANDOFF").toBeUndefined();
  });

  test("binds canonical brain identity (realpath + dev/ino) and rejects retargeted symlink or replaced directory", async () => {
    const f = fixture();
    mockProbe({ ok: true });
    const alias = join(f.root, "brain-link");
    symlinkSync(f.brainA, alias);

    // Symlink to the same canonical brain matches.
    const same = await qualifyWorkerHostForTurnAsync(alias, { turnId: "turn-same" });
    expect(
      consumeWorkerHostQualification(same.handoff, { brainPath: f.brainA, turnId: "turn-same" }),
      "CANONICAL_SYMLINK_MATCHES",
    ).toEqual({ ok: true });

    // Different brain directory is rejected.
    const diff = await qualifyWorkerHostForTurnAsync(f.brainA, { turnId: "turn-diff" });
    expect(
      consumeWorkerHostQualification(diff.handoff, { brainPath: f.brainB, turnId: "turn-diff" }),
      "DIFFERENT_BRAIN_REJECTED",
    ).toBeUndefined();

    // Retargeted symlink between issue and consume is rejected.
    const retarget = await qualifyWorkerHostForTurnAsync(alias, { turnId: "turn-retarget" });
    unlinkSync(alias);
    symlinkSync(f.brainB, alias);
    expect(
      consumeWorkerHostQualification(retarget.handoff, {
        brainPath: alias,
        turnId: "turn-retarget",
      }),
      "RETARGETED_SYMLINK_REJECTED",
    ).toBeUndefined();

    // Directory replaced with a new inode at the same path is rejected.
    const replaceable = join(f.root, "brain-replace");
    mkdirSync(replaceable);
    const replaced = await qualifyWorkerHostForTurnAsync(replaceable, { turnId: "turn-replace" });
    renameSync(replaceable, join(f.root, "brain-replace-old"));
    mkdirSync(replaceable);
    expect(
      consumeWorkerHostQualification(replaced.handoff, {
        brainPath: replaceable,
        turnId: "turn-replace",
      }),
      "REPLACED_BRAIN_INODE_REJECTED",
    ).toBeUndefined();

    // Nonexistent brain path at issue time fails closed without minting a handle.
    const missing = await qualifyWorkerHostForTurnAsync(join(f.root, "absent-brain"), {
      turnId: "turn-missing",
    });
    expect(missing.handoff, "ABSENT_BRAIN_NO_HANDOFF").toBeUndefined();
  });

  test("binds mode, profile, allowances and sentinel directory strictly", async () => {
    const f = fixture();
    mockProbe({ ok: true });

    const ordinary = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-mode",
      probeOptions: { restricted: false },
    });
    expect(
      consumeWorkerHostQualification(ordinary.handoff, {
        brainPath: f.brainA,
        turnId: "turn-mode",
        probeOptions: { restricted: true },
      }),
      "RESTRICTED_MODE_MISMATCH_REJECTED",
    ).toBeUndefined();
    expect(
      consumeWorkerHostQualification(ordinary.handoff, {
        brainPath: f.brainA,
        turnId: "turn-mode",
        probeOptions: { profile: "governed" },
      }),
      "PROFILE_MISMATCH_REJECTED",
    ).toBeUndefined();
    expect(
      consumeWorkerHostQualification(ordinary.handoff, {
        brainPath: f.brainA,
        turnId: "turn-mode",
        probeOptions: { stateBytes: 64 * 1024 * 1024 },
      }),
      "STATE_BYTES_MISMATCH_REJECTED",
    ).toBeUndefined();
    expect(
      consumeWorkerHostQualification(ordinary.handoff, {
        brainPath: f.brainA,
        turnId: "turn-mode",
        probeOptions: { turnTempBytes: 256 * 1024 * 1024 },
      }),
      "TURN_TEMP_BYTES_MISMATCH_REJECTED",
    ).toBeUndefined();

    // Boot-like probe with allowances never satisfies default turn-runner check.
    const withAllowances = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-allow",
      probeOptions: { restricted: false, stateBytes: 64 * 1024 * 1024 },
    });
    expect(
      consumeWorkerHostQualification(withAllowances.handoff, {
        brainPath: f.brainA,
        turnId: "turn-allow",
      }),
      "ALLOWANCES_MISMATCH_REJECTED",
    ).toBeUndefined();
  });

  test("binds identity helper, outside sentinel directory, worker limits and uid", async () => {
    const f = fixture();
    const helperPath = mockIdentityHelper();
    process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = helperPath;
    mockProbe({ ok: true, identity: "separate_uid", workerUid: 21002 });

    // Hosted outside-brain sentinel matches when allowOutsideSentinelDirectory is opted in.
    const withSentinel = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-sentinel",
      probeOptions: { restricted: false, identitySentinelDirectory: f.stateA },
    });
    expect(
      consumeWorkerHostQualification(withSentinel.handoff, {
        brainPath: f.brainA,
        turnId: "turn-sentinel",
        allowOutsideSentinelDirectory: false,
      }),
      "STRICT_SENTINEL_MISMATCH_WITHOUT_OPT_IN",
    ).toBeUndefined();
    expect(
      consumeWorkerHostQualification(withSentinel.handoff, {
        brainPath: f.brainA,
        turnId: "turn-sentinel",
        probeOptions: { identitySentinelDirectory: f.stateB },
        allowOutsideSentinelDirectory: true,
      }),
      "DIFFERENT_EXPLICIT_SENTINEL_REJECTED",
    ).toBeUndefined();
    expect(
      consumeWorkerHostQualification(withSentinel.handoff, {
        brainPath: f.brainA,
        turnId: "turn-sentinel",
        allowOutsideSentinelDirectory: true,
      }),
      "HOSTED_OUTSIDE_SENTINEL_MATCHES_DEFAULT_TURN_RUNNER",
    ).toEqual({ ok: true, identity: "separate_uid", workerUid: 21002 });

    // Changing BRAIN_UI_WORKER_IDENTITY_HELPER invalidates matching.
    const helperChanged = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-helper-change",
      probeOptions: { restricted: false, identitySentinelDirectory: f.stateA },
    });
    delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
    expect(
      consumeWorkerHostQualification(helperChanged.handoff, {
        brainPath: f.brainA,
        turnId: "turn-helper-change",
        allowOutsideSentinelDirectory: true,
      }),
      "REMOVED_HELPER_REJECTED",
    ).toBeUndefined();

    // Adding helper after no-helper issue invalidates matching.
    const addedHelper = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-helper-added",
    });
    process.env.BRAIN_UI_WORKER_IDENTITY_HELPER = helperPath;
    expect(
      consumeWorkerHostQualification(addedHelper.handoff, {
        brainPath: f.brainA,
        turnId: "turn-helper-added",
      }),
      "ADDED_HELPER_REJECTED",
    ).toBeUndefined();

    // Changing BRAIN_UI_WORKER_LIMITS invalidates matching.
    delete process.env.BRAIN_UI_WORKER_IDENTITY_HELPER;
    process.env.BRAIN_UI_WORKER_LIMITS = "processes=4096";
    const limitsChanged = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-limits",
    });
    process.env.BRAIN_UI_WORKER_LIMITS = "processes=2048";
    expect(
      consumeWorkerHostQualification(limitsChanged.handoff, {
        brainPath: f.brainA,
        turnId: "turn-limits",
      }),
      "CHANGED_LIMITS_REJECTED",
    ).toBeUndefined();
  });

  test("expires strictly at TTL and fails closed on backwards clock jumps, abort, and explicit invalidation", async () => {
    const f = fixture();
    mockProbe({ ok: true });
    let clock = 10_000;
    const { handoff } = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-ttl",
      ttlMs: 1_000,
      now: () => clock,
    });
    clock = 11_000; // exact expiry boundary
    expect(
      consumeWorkerHostQualification(handoff, { brainPath: f.brainA, turnId: "turn-ttl" }),
      "EXPIRED_HANDOFF_REJECTED",
    ).toBeUndefined();
    // Once expired, moving clock backwards cannot revive it.
    clock = 10_500;
    expect(
      consumeWorkerHostQualification(handoff, { brainPath: f.brainA, turnId: "turn-ttl" }),
      "EXPIRED_HANDOFF_STAYS_INVALIDATED",
    ).toBeUndefined();

    // Backwards clock jump fails closed.
    clock = 20_000;
    const backwards = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-back",
      ttlMs: WORKER_HOST_QUALIFICATION_TTL_MS,
      now: () => clock,
    });
    clock = 19_999;
    expect(
      consumeWorkerHostQualification(backwards.handoff, {
        brainPath: f.brainA,
        turnId: "turn-back",
      }),
      "BACKWARDS_CLOCK_REJECTED",
    ).toBeUndefined();

    // Aborting the issue signal immediately invalidates the handoff.
    const abort = new AbortController();
    const aborted = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-abort",
      signal: abort.signal,
    });
    abort.abort();
    expect(
      consumeWorkerHostQualification(aborted.handoff, {
        brainPath: f.brainA,
        turnId: "turn-abort",
      }),
      "ABORTED_HANDOFF_REJECTED",
    ).toBeUndefined();

    // Explicit invalidation rejects consume.
    const explicit = await qualifyWorkerHostForTurnAsync(f.brainA, { turnId: "turn-explicit" });
    invalidateWorkerHostQualification(explicit.handoff);
    expect(
      consumeWorkerHostQualification(explicit.handoff, {
        brainPath: f.brainA,
        turnId: "turn-explicit",
      }),
      "EXPLICIT_INVALIDATION_REJECTED",
    ).toBeUndefined();
  });

  test("refused probe rejects with original WorkerHostError; launch failure invalidates and runs immediate real re-probe", async () => {
    const f = fixture();
    mockProbe({ ok: false, requirement: "user namespaces disabled" });
    await expect(
      qualifyWorkerHostForTurnAsync(f.brainA, { turnId: "turn-refused" }),
    ).rejects.toThrow(WorkerHostError);

    // Launch failure invalidates handoff synchronously and runs immediate re-probe.
    const reprobeCalls: Array<WorkerHostProbeOptions | undefined> = [];
    const recordedFailures: Array<Extract<WorkerHostProbe, { ok: false }>> = [];
    mockProbe({ ok: true });
    const qualified = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-launch-fail",
      probeOptions: { restricted: false },
      reprobe: async (opts) => {
        reprobeCalls.push(opts);
        return { ok: false, requirement: "reprobe observed host failure" };
      },
      recordFailure: (failure) => recordedFailures.push(failure),
    });

    const reprobeResult = await invalidateWorkerHostOnLaunchFailure(qualified.handoff, {
      restricted: false,
      stateBytes: 64 * 1024 * 1024,
      turnTempBytes: 256 * 1024 * 1024,
      profile: "governed",
    });
    expect(reprobeResult).toEqual({ ok: false, requirement: "reprobe observed host failure" });
    expect(reprobeCalls).toEqual([
      {
        restricted: false,
        stateBytes: 64 * 1024 * 1024,
        turnTempBytes: 256 * 1024 * 1024,
        profile: "governed",
      },
    ]);
    expect(
      consumeWorkerHostQualification(qualified.handoff, {
        brainPath: f.brainA,
        turnId: "turn-launch-fail",
      }),
      "LAUNCH_FAILURE_INVALIDATED_HANDOFF",
    ).toBeUndefined();

    // Launch-probe refusal records failure and invalidates handoff.
    const qualified2 = await qualifyWorkerHostForTurnAsync(f.brainA, {
      turnId: "turn-probe-fail",
      recordFailure: (failure) => recordedFailures.push(failure),
    });
    recordWorkerHostLaunchProbeFailure(
      qualified2.handoff,
      new WorkerHostError("bubblewrap --size unavailable"),
    );
    expect(recordedFailures).toEqual([{ ok: false, requirement: "bubblewrap --size unavailable" }]);
    expect(
      consumeWorkerHostQualification(qualified2.handoff, {
        brainPath: f.brainA,
        turnId: "turn-probe-fail",
      }),
      "LAUNCH_PROBE_FAILURE_INVALIDATED_HANDOFF",
    ).toBeUndefined();
  });
});
