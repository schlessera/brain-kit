/**
 * Startup-checkpoint deletions that keep failing refuse one turn at a time,
 * by name and after a stated bound, and never hold every later admission
 * (#4349). The bound is a product timing, so it is proved on fake timers.
 */
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerStartupView } from "@schlessera/brain-host-runtime/internal";
import * as sandbox from "../../host-runtime/src/server/worker-launcher.js";
import * as startup from "../../host-runtime/src/server/worker-startup-view.js";
import { createGovernedTurns } from "../src/brain/governed-turn.js";
import {
  createNativeStartupReleases,
  setNativeStartupReleases,
  STARTUP_QUALIFICATION_BACKLOG,
  STARTUP_RELEASE_BACKLOG,
  STARTUP_STALL_RETRY_PASSES,
  StartupReleaseStalledError,
  type StartupReleaseResult,
} from "../src/brain/native-startup-releases.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";

const RETRY_MS = 30_000;
const BOUND_MS = RETRY_MS * STARTUP_STALL_RETRY_PASSES;
/** Lets every queued continuation run; fake timers never advance by themselves. */
const flush = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};
/** What a wait has come to so far, without waiting for it. */
const watch = <T>(work: Promise<T>) => {
  const seen: { value?: T; error?: unknown; settled: boolean } = { settled: false };
  void work.then(
    (value) => Object.assign(seen, { value, settled: true }),
    (error) => Object.assign(seen, { error, settled: true }),
  );
  return seen;
};

/** Both release slots, held by deletions that fail until `heal`. */
async function failingReleases(results: StartupReleaseResult[] = []) {
  const queue = createNativeStartupReleases((result) => results.push(result), RETRY_MS);
  const broken = new Set<string>();
  let attempts = 0;
  for (let i = 0; i < STARTUP_RELEASE_BACKLOG; i++) {
    const root = `/odysseus/checkpoints/isle-${i}`;
    broken.add(root);
    (await queue.reserve()).handoff(`voyage-${i}`, {
      root,
      async cleanup() {
        attempts++;
        if (broken.has(root)) throw new TypeError("EBUSY /odysseus/private");
      },
    } as WorkerStartupView);
  }
  await flush();
  return {
    queue,
    attempts: () => attempts,
    heal: (i: number) => broken.delete(`/odysseus/checkpoints/isle-${i}`),
  };
}

describe("on a controlled clock", () => {
  beforeEach(() => void jest.useFakeTimers());
  afterEach(() => void jest.useRealTimers());

  test("a wait for a release slot is refused by name at the bound, after a full retry pass", async () => {
    const results: StartupReleaseResult[] = [];
    const { queue, attempts, heal } = await failingReleases(results);
    const waiting = watch(queue.reserve());
    await flush();
    const before = attempts();
    jest.advanceTimersByTime(RETRY_MS);
    await flush();
    expect(attempts() - before, "BOTH_RELEASES_ARE_RETRIED_WITHIN_THE_BOUND").toBe(2);
    jest.advanceTimersByTime(BOUND_MS - RETRY_MS - 1);
    await flush();
    expect(waiting.settled, "NOT_REFUSED_BEFORE_THE_BOUND").toBe(false);
    jest.advanceTimersByTime(1);
    await flush();
    expect(waiting.error, "REFUSED_BY_NAME_AT_THE_BOUND").toBeInstanceOf(
      StartupReleaseStalledError,
    );
    const error = waiting.error as StartupReleaseStalledError;
    expect(error.errorClass).toBe("startup_release_stalled");
    expect(error.failures.map((item) => item.checkpointId)).toEqual(["isle-0", "isle-1"]);
    expect(error.message, "POINTS_AT_THE_RECORDED_FAILURE").toContain("isle-0: TypeError");
    expect(error.message, "THE_CAUSE_STAYS_WITH_THE_OWNER").not.toContain("/odysseus/private");
    expect(results.some((row) => row.checkpointId === "isle-0" && row.outcome === "retry")).toBe(
      true,
    );

    // One success is enough: the next admission starts with no other action.
    heal(0);
    jest.advanceTimersByTime(RETRY_MS);
    await flush();
    const next = watch(queue.reserve());
    await flush();
    expect(next.value, "RECOVERS_BY_ITSELF_AFTER_ONE_SUCCESS").toBeDefined();
    next.value!.release();
    heal(1);
    await queue.close();
  });

  test("a wait for a qualification permit behind such a waiter has the same bound", async () => {
    const { queue, heal } = await failingReleases();
    const holders = await Promise.all(
      Array.from({ length: STARTUP_QUALIFICATION_BACKLOG }, () => queue.qualify()),
    );
    const waiting = watch(queue.qualify());
    // The holders are still doing their own work: this is an ordinary wait.
    jest.advanceTimersByTime(BOUND_MS * 3);
    await flush();
    expect(waiting.settled, "A_BUSY_HOLDER_IS_NOT_A_STALL").toBe(false);

    const slots = holders.map(() => watch(queue.reserve()));
    await flush();
    jest.advanceTimersByTime(BOUND_MS - 1);
    await flush();
    expect(waiting.settled).toBe(false);
    jest.advanceTimersByTime(1);
    await flush();
    expect(waiting.error, "QUALIFICATION_WAIT_IS_REFUSED_BY_NAME").toBeInstanceOf(
      StartupReleaseStalledError,
    );
    for (const slot of slots) expect(slot.error).toBeInstanceOf(StartupReleaseStalledError);

    for (const holder of holders) holder.release();
    heal(0);
    heal(1);
    jest.advanceTimersByTime(RETRY_MS);
    await flush();
    const next = watch(queue.qualify());
    await flush();
    expect(next.value, "QUALIFICATION_RECOVERS_BY_ITSELF").toBeDefined();
    next.value!.release();
    await queue.close();
  });

  test("both waits of one admission share one bound", async () => {
    const { queue, heal } = await failingReleases();
    const budget = queue.stallBudget();
    const holders = await Promise.all([queue.qualify(), queue.qualify()]);
    const blocker = watch(queue.reserve());
    const permit = watch(queue.qualify(undefined, budget));
    await flush();
    jest.advanceTimersByTime(RETRY_MS);
    await flush();
    holders[0]!.release();
    await flush();
    expect(permit.value, "PERMIT_ACQUIRED_HALF_WAY").toBeDefined();
    const slot = watch(queue.reserve(undefined, false, budget));
    await flush();
    jest.advanceTimersByTime(BOUND_MS - RETRY_MS);
    await flush();
    expect(slot.error, "SECOND_WAIT_GETS_ONLY_WHAT_THE_FIRST_LEFT").toBeInstanceOf(
      StartupReleaseStalledError,
    );
    expect(blocker.error).toBeInstanceOf(StartupReleaseStalledError);
    permit.value!.release();
    holders[1]!.release();
    heal(0);
    heal(1);
    await queue.close();
  });

  test("a slow deletion that has not failed never refuses a turn", async () => {
    const queue = createNativeStartupReleases(() => {}, RETRY_MS);
    const deletion = Promise.withResolvers<void>();
    for (let i = 0; i < STARTUP_RELEASE_BACKLOG; i++)
      (await queue.reserve()).handoff(`voyage-${i}`, {
        root: `/odysseus/checkpoints/isle-${i}`,
        cleanup: () => deletion.promise,
      } as WorkerStartupView);
    const waiting = watch(queue.reserve());
    await flush();
    jest.advanceTimersByTime(BOUND_MS * 5);
    await flush();
    expect(waiting.settled, "SLOW_IS_NOT_FAILED").toBe(false);
    deletion.resolve();
    await flush();
    expect(waiting.value).toBeDefined();
    waiting.value!.release();
    await queue.close();
  });

  test("excluded retries that keep failing never starve the ones behind them (#4359)", async () => {
    const results: StartupReleaseResult[] = [];
    const queue = createNativeStartupReleases((result) => results.push(result), RETRY_MS);
    let running = 0,
      most = 0;
    for (const isle of ["scylla", "charybdis", "ithaca", "scheria", "ogygia"])
      queue.adoptFailed(
        `voyage-${isle}`,
        {
          root: `/odysseus/checkpoints/${isle}`,
          async cleanup() {
            most = Math.max(most, ++running);
            try {
              await Promise.resolve();
              if (["scylla", "charybdis"].includes(isle)) throw new TypeError("EBUSY");
            } finally {
              running--;
            }
          },
        } as WorkerStartupView,
        new TypeError("EBUSY"),
      );
    await flush();
    const released = () =>
      results.filter((item) => item.outcome === "released").map((item) => item.checkpointId);
    // Five entries, two a pass: each has had its turn after three passes.
    const after: string[][] = [];
    for (let pass = 0; pass < 3; pass++) {
      jest.advanceTimersByTime(RETRY_MS);
      await flush();
      after.push(released());
    }
    expect(most, "CONCURRENT_FAILED_RETRIES_STAY_BOUNDED").toBe(STARTUP_RELEASE_BACKLOG);
    expect(after, "EVERY_FAILED_ENTRY_GETS_ITS_TURN").toEqual([
      [],
      ["ithaca", "scheria"],
      ["ithaca", "scheria", "ogygia"],
    ]);
    expect(queue.pending(), "ONLY_THE_FAILING_ONES_REMAIN").toBe(2);
  });

  test("cancellation still ends a stalled wait at once, with its own reason", async () => {
    const { queue, heal } = await failingReleases();
    const abort = new AbortController(),
      reason = new Error("Penelope cancelled");
    const waiting = watch(queue.reserve(abort.signal));
    await flush();
    abort.abort(reason);
    await flush();
    expect(waiting.error).toBe(reason);
    heal(0);
    heal(1);
    await queue.close();
  });
});

test("persistently failing releases refuse governed admissions by name, and later ones start after a success", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-stalled-release-")),
    brain = join(root, "brain");
  mkdirSync(brain);
  const native = createNativeJournalFixture(brain, root);
  const queue = createNativeStartupReleases(() => {}, 25);
  setNativeStartupReleases(native.client, queue);
  let failing = true;
  const acquire = spyOn(startup, "prepareNativeWorkerStartupView").mockImplementation(async () => {
    const checkpoint = await native.client.checkpoint(crypto.randomUUID());
    return {
      brain,
      root: checkpoint.path,
      storage: { root: checkpoint.path, retain() {}, release() {} },
      async cleanup() {
        if (failing) throw new TypeError("EBUSY");
        await native.client.release(checkpoint.id);
      },
    };
  });
  const managed = spyOn(startup, "assertManagedTurnStartupView").mockImplementation(() => {}),
    resolve = spyOn(sandbox, "prepareWorkerSandboxAsync").mockResolvedValue({
      profile: "governed",
      areas: [],
      protection: { paths: [] },
    } as never);
  const turns = createGovernedTurns({
    nativeManager: native.client,
    brainPath: brain,
    profile: "governed",
    maskPaths: [],
    async index() {},
    report() {},
    execution: {
      gate: () => ({ acquire: async () => ({ async release() {} }) }),
      boundary: { prepare: async () => ({ available: true }), maintenance: {} },
      manifests: () => ({ begin: async () => {}, end: async () => null }),
    } as never,
  });
  try {
    for (const id of ["scylla", "charybdis"])
      await (await turns.begin(id, new AbortController().signal)).end();
    // Four at once: two hold both permits at the slot wait, two wait behind them.
    const refused = await Promise.all(
      ["athena", "hermes", "mentor", "telemachus"].map((id) =>
        turns.begin(id, new AbortController().signal).then(
          () => null,
          (error) => error as unknown,
        ),
      ),
    );
    for (const error of refused)
      expect(error, "EVERY_STALLED_ADMISSION_ENDS_BY_NAME").toBeInstanceOf(
        StartupReleaseStalledError,
      );
    failing = false;
    await (await turns.begin("ithaca", new AbortController().signal)).end();
    await queue.drain();
    expect(queue.pending(), "EVERY_CHECKPOINT_IS_DELETED_AFTER_RECOVERY").toBe(0);
    expect((await native.client.listRecovery()).records).toEqual([]);
  } finally {
    failing = false;
    await turns.close();
    acquire.mockRestore();
    managed.mockRestore();
    resolve.mockRestore();
    await native.close();
    rmSync(root, { recursive: true, force: true });
  }
});
