/**
 * #5612 item 59 (part E2's review F1, F2, F7): an agent launch holds what its
 * view relies on to keep the separate worker identity from a home it lays no
 * mask over, from the moment its sandbox exists until its worker's end is
 * confirmed, and no longer. The real launcher runs with the identity broker at
 * its seam: the broker and its close are real, against a stand-in control
 * socket, and the supervisor's setup, status and (where a case says so)
 * termination are answered in place of a root-owned helper.
 *
 * A live view's hold is observed as the Google home's check observes it
 * (`liveViewBarrierLapsed`), judged with no filesystem credited: then no
 * directory is a barrier, so the answer is true exactly while some live view
 * holds a reliance on the home.
 */
import { createFixtureWorkerStartupView } from "./helpers/worker-startup-view-fixture.js";
import { nativeOutputFixture } from "./helpers/native-output-fixture.js";
import { until } from "../../../tests/helpers/until";
import { IDENTITY_HELPER, identitySeam } from "./helpers/identity-seam.js";
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  launchAgentWorkerAsync,
  type IdentityWorkerStatus,
  type LaunchedWorker,
} from "../src/server/worker-launcher";
import * as launcher from "../src/server/worker-launcher";
import { launchMaintenanceWorkerAsync, maintenanceLaunch } from "../src/server/maintenance-worker";
import { prepareNativeMaintenanceMasks } from "../src/server/worker-native-output";
import { retainWorkerStartupView } from "../src/server/worker-startup-view";
import * as admission from "../src/server/maintenance-temp-budget";
import * as reconcilers from "../src/server/cleanup-reconciler";
import * as identity from "../src/server/worker-identity";
import {
  liveViewBarrierLapsed,
  registerWorkerPrivateHomes,
} from "../src/server/worker-private-homes";
import { runWorkerStepsAsync } from "../src/server/worker-steps";
import { processStateLedger } from "../src/server/worker-state-budget";

const ROOT = resolve(import.meta.dir, "../../..");
/** `NFS_SUPER_MAGIC`: a filesystem the launcher never credits, for every directory. */
const NOTHING_CREDITED = { statfs: () => ({ type: 0x6969 }) };
type Broker = ReturnType<typeof identity.prepareWorkerIdentity>;
const RUNNING: IdentityWorkerStatus = { exited: false, code: null };
const FAILED: IdentityWorkerStatus = {
  exited: true,
  code: 0,
  failure: "the worker could not be confined at Ithaca",
};

/**
 * A brain and a configured home beside it, under the fixture's own directory,
 * which `mkdtemp` leaves owner-only: the separate identity cannot search it,
 * so a launch's root bind lays no mask over the home and relies on it.
 */
function fixture() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/live-view-hold-"));
  const brain = join(root, "brain"),
    home = join(root, "penelope-google-home");
  mkdirSync(join(brain, "notes"), { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  const dispose = registerWorkerPrivateHomes(brain, {
    homes: [{ path: home, name: "the Google home BRAIN_UI_GOOGLE_HOME names" }],
  });
  return {
    root,
    brain,
    /** Whether a live view holds what it relied on to keep the identity from this home. */
    held: () => liveViewBarrierLapsed(home, NOTHING_CREDITED),
    cleanup: () => {
      dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * The launcher's identity seam (`identitySeam`), its worker's roots under the
 * fixture's directory, keeping what the fixture's registry shows just before
 * and just after the launch spawns.
 */
function seam(
  f: ReturnType<typeof fixture>,
  status: () => IdentityWorkerStatus,
  options: Omit<Parameters<typeof identitySeam>[2], "observe"> = {},
) {
  return identitySeam(f.root, status, { ...options, observe: f.held });
}

/** Launch through the seam, with both handles unless `handles` is false. `end()` makes the supervisor answer `answer`. */
async function launch(
  options: {
    handles?: boolean;
    answer?: IdentityWorkerStatus;
    replies?: Record<string, object>;
    terminate?: () => never;
    /** The launch's view refuses its release with an ordinary error. */
    viewRefuses?: boolean;
    /** The launch's view refuses this many releases with an ordinary error, then releases. */
    viewRefusals?: number;
  } = {},
) {
  const f = fixture(),
    view = createFixtureWorkerStartupView(f.brain);
  let ended = false,
    viewReleases = 0;
  const refuses = () => options.viewRefuses === true || viewReleases <= (options.viewRefusals ?? 0);
  const s = seam(f, () => (ended ? (options.answer ?? { exited: true, code: 0 }) : RUNNING), {
    ...(options.replies ? { replies: options.replies } : {}),
    ...(options.terminate ? { terminate: options.terminate } : {}),
  });
  const before = f.held();
  let worker: LaunchedWorker;
  try {
    worker = await launchAgentWorkerAsync({
      brainPath: f.brain,
      // Counts each release the launch asks of its startup view (#5612 item 71).
      startupView: {
        ...view,
        cleanup() {
          viewReleases++;
          const released = view.cleanup();
          if (refuses()) throw new Error("Ithaca's startup view could not be released");
          return released;
        },
      },
      command: ["/bin/true"],
      env: {},
      ...(options.handles === false ? {} : { stateBytes: 1024 * 1024, turnTempBytes: 1024 * 1024 }),
    });
  } catch (error) {
    await s.restore();
    view.cleanup();
    f.cleanup();
    throw error;
  }
  const launched = worker;
  launched.stdin.end();
  launched.stdout.resume();
  launched.stderr.resume();
  return {
    worker: launched,
    seam: s,
    before,
    held: f.held,
    /** How often the launch released its startup view. */
    viewReleases: () => viewReleases,
    end: () => {
      ended = true;
    },
    /** How the worker's exit settled: its code, or its refusal. */
    settled: () =>
      launched.exited.then(
        (code) => ({ code }),
        (error: unknown) => ({ error }),
      ),
    cleanup: async () => {
      try {
        process.kill(launched.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      await s.restore();
      view.cleanup();
      f.cleanup();
    },
  };
}

test("an agent launch holds its view's barrier from its sandbox's start while the worker runs, and a confirmed exit releases it", async () => {
  const run = await launch({ handles: false });
  try {
    expect(run.before, "NO_VIEW_HELD_BEFORE_THE_LAUNCH").toBe(false);
    expect(run.seam.seen.beforeSpawn, "NOT_HELD_BEFORE_THE_SANDBOX_EXISTS").toBe(false);
    // Planned by `workerBootstrap` with the home left unmasked, held before the spawn.
    expect(run.seam.seen.afterSpawn, "HELD_ONCE_THE_SANDBOX_EXISTS").toBe(true);
    expect(run.held(), "HELD_WHILE_THE_WORKER_RUNS").toBe(true);
    run.end();
    expect(await run.settled(), "CONFIRMED_EXIT_CONTROL").toEqual({ code: 0 });
    expect(run.held(), "CONFIRMED_EXIT_RELEASES_THE_HOLD").toBe(false);
    expect(run.viewReleases(), "CONFIRMED_EXIT_RELEASES_THE_LAUNCH_INPUTS_CONTROL").toBe(1);
  } finally {
    await run.cleanup();
  }
});

/**
 * #5612 G1 review T13, beside the native case: a worker whose handles hold
 * the broker ends, and its confirmed exit releases the hold while those
 * handles are still open. The hold goes with the confirmed end, not with the
 * last handle's close.
 */
test("a confirmed exit releases the hold while the worker's handles are still open", async () => {
  const run = await launch();
  try {
    expect(run.held(), "HELD_WHILE_THE_HANDLED_WORKER_RUNS").toBe(true);
    run.end();
    expect(await run.settled(), "HANDLED_CONFIRMED_EXIT_CONTROL").toEqual({ code: 0 });
    expect(run.held(), "CONFIRMED_EXIT_RELEASES_THE_HOLD_WITH_HANDLES_OPEN").toBe(false);
  } finally {
    await run.worker.state!.closeAsync();
    await run.worker.turnTemp!.closeAsync();
    await run.cleanup();
  }
});

test("a termination that cannot confirm the worker's end keeps the hold and the launch's inputs, an unconfirmed retry keeps them too, and the retry that confirms the close releases them", async () => {
  // The supervision fails; the broker's real termination is refused by the
  // supervisor, and its fallback cannot run without the supervisor's identity.
  const run = await launch({ answer: FAILED, replies: { signal: { ok: false } } });
  try {
    expect(run.held(), "HELD_WHILE_THE_WORKER_RUNS").toBe(true);
    run.end();
    const settled = (await run.settled()) as { error?: { close?: unknown } };
    expect(
      identity.workerCleanupUnconfirmed(settled.error),
      "FAILED_TERMINATION_REFUSES_UNCONFIRMED",
    ).toBe(true);
    expect(run.held(), "UNCONFIRMED_TERMINATION_KEEPS_THE_HOLD").toBe(true);
    // #5612 item 71: the startup view stays the launch's while the worker's end is unknown.
    expect(run.viewReleases(), "UNCONFIRMED_TERMINATION_KEEPS_THE_LAUNCH_INPUTS").toBe(0);
    // Its handles hold the broker, and their closes retry it: the refusal brings no close of its own.
    expect(settled.error?.close, "HELD_EXIT_REFUSAL_BRINGS_NO_CLOSE_OF_ITS_OWN").toBeUndefined();
    // The backend's retry: its last handle's close closes the broker. The supervisor refuses it once.
    await run.seam.answer({ close: { ok: false } });
    await run.worker.state!.closeAsync();
    const retry = await run.worker.turnTemp!.closeAsync().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(identity.workerCleanupUnconfirmed(retry), "UNCONFIRMED_RETRY_CONTROL").toBe(true);
    expect(run.held(), "UNCONFIRMED_RETRY_KEEPS_THE_HOLD").toBe(true);
    expect(run.viewReleases(), "UNCONFIRMED_RETRY_KEEPS_THE_LAUNCH_INPUTS").toBe(0);
    await run.seam.answer();
    await run.worker.turnTemp!.closeAsync();
    expect(run.held(), "CONFIRMED_RETRY_RELEASES_THE_HOLD").toBe(false);
    // A bounded wait for the release the confirming close set off; the assertion below names a miss.
    await until(() => run.viewReleases() > 0, "the startup view's release").catch(() => {});
    expect(run.viewReleases(), "CONFIRMED_RETRY_RELEASES_THE_LAUNCH_INPUTS").toBe(1);
  } finally {
    await run.cleanup();
  }
});

test("an ordinary error from the worker's termination keeps the hold: only a confirmed end releases it", async () => {
  const run = await launch({
    answer: FAILED,
    terminate: () => {
      throw new Error("Ithaca's termination receipt could not be read");
    },
  });
  try {
    run.end();
    const settled = (await run.settled()) as { error?: Error };
    expect(
      {
        message: settled.error?.message,
        unconfirmed: identity.workerCleanupUnconfirmed(settled.error),
      },
      "ORDINARY_TERMINATION_ERROR_CONTROL",
    ).toEqual({ message: "Ithaca's termination receipt could not be read", unconfirmed: false });
    expect(run.held(), "ORDINARY_TERMINATION_ERROR_KEEPS_THE_HOLD").toBe(true);
    expect(run.viewReleases(), "ORDINARY_TERMINATION_ERROR_KEEPS_THE_LAUNCH_INPUTS").toBe(0);
    await run.worker.state!.closeAsync();
    await run.worker.turnTemp!.closeAsync();
    expect(run.held(), "CONFIRMED_CLOSE_AFTER_AN_ORDINARY_ERROR_RELEASES_THE_HOLD").toBe(false);
    // A bounded wait for the release the confirming close set off; the assertion below names a miss.
    await until(() => run.viewReleases() > 0, "the startup view's release").catch(() => {});
    expect(
      run.viewReleases(),
      "CONFIRMED_CLOSE_AFTER_AN_ORDINARY_ERROR_RELEASES_THE_LAUNCH_INPUTS",
    ).toBe(1);
  } finally {
    await run.cleanup();
  }
});

test("a failed supervision whose termination and release confirm releases the hold with its refusal, its handles still held", async () => {
  const run = await launch({ answer: FAILED });
  try {
    run.end();
    const settled = (await run.settled()) as { error?: { requirement?: string } };
    expect(
      {
        requirement: settled.error?.requirement,
        unconfirmed: identity.workerCleanupUnconfirmed(settled.error),
      },
      "CONFIRMED_FAILED_SUPERVISION_CONTROL",
    ).toEqual({
      requirement: `worker_identity_supervision_failed: ${FAILED.failure}`,
      unconfirmed: false,
    });
    expect(run.held(), "CONFIRMED_FAILED_SUPERVISION_RELEASES_THE_HOLD").toBe(false);
    expect(
      run.viewReleases(),
      "CONFIRMED_FAILED_SUPERVISION_RELEASES_THE_LAUNCH_INPUTS_CONTROL",
    ).toBe(1);
  } finally {
    await run.worker.state!.closeAsync();
    await run.worker.turnTemp!.closeAsync();
    await run.cleanup();
  }
});

/**
 * #5612 item 70: with no handle to retry it, a refused close at a worker's
 * exit brings its own retryable close, the broker's close as the launcher
 * runs it, which the launch's owner hands to the process's cleanup
 * reconciler. Until a retry confirms that close the hold and the launch's
 * inputs stay (#5612 item 71); the confirming retry releases both.
 */
test("an exit whose close cannot confirm, with no handle to retry it, refuses with its own close: the hold and the launch's inputs stay until a retry of it confirms", async () => {
  const run = await launch({ handles: false, replies: { close: { ok: false } } });
  try {
    run.end();
    const settled = (await run.settled()) as { error?: { close?: () => Promise<void> } };
    expect(
      identity.workerCleanupUnconfirmed(settled.error),
      "UNHELD_UNCONFIRMED_EXIT_CONTROL",
    ).toBe(true);
    expect(typeof settled.error?.close, "UNHELD_EXIT_REFUSAL_BRINGS_ITS_RETRYABLE_CLOSE").toBe(
      "function",
    );
    expect(run.held(), "UNCONFIRMED_EXIT_CLOSE_KEEPS_THE_HOLD").toBe(true);
    expect(run.viewReleases(), "UNCONFIRMED_EXIT_CLOSE_KEEPS_THE_LAUNCH_INPUTS").toBe(0);
    const close = settled.error!.close!;
    // A retry the supervisor still refuses.
    const refused = await close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(identity.workerCleanupUnconfirmed(refused), "UNHELD_UNCONFIRMED_RETRY_CONTROL").toBe(
      true,
    );
    expect(run.held(), "UNHELD_UNCONFIRMED_RETRY_KEEPS_THE_HOLD").toBe(true);
    expect(run.viewReleases(), "UNHELD_UNCONFIRMED_RETRY_KEEPS_THE_LAUNCH_INPUTS").toBe(0);
    await run.seam.answer();
    await close();
    expect(run.held(), "UNHELD_CONFIRMED_RETRY_RELEASES_THE_HOLD").toBe(false);
    expect(run.viewReleases(), "UNHELD_CONFIRMED_RETRY_RELEASES_THE_LAUNCH_INPUTS").toBe(1);
  } finally {
    await run.cleanup();
  }
});

/**
 * #5612 item 82 (part G1's review Q6, T7): once the unheld close has
 * confirmed, it is done. Two retries at once, as a reconciler's and a racing
 * caller's, close the broker once and release the launch's inputs once, and a
 * retry after that closes and releases nothing.
 */
test("an unheld exit's close confirms once: two retries at once close the broker and release the inputs once, and a later retry does neither again", async () => {
  const run = await launch({ handles: false, replies: { close: { ok: false } } });
  try {
    run.end();
    const settled = (await run.settled()) as { error?: { close?: () => Promise<void> } };
    expect(typeof settled.error?.close, "UNHELD_RETRYABLE_CLOSE_CONTROL").toBe("function");
    const close = settled.error!.close!;
    await run.seam.answer();
    const closes = () => run.seam.operations().filter((operation) => operation === "close").length;
    await Promise.all([close(), close()]);
    expect(
      { closes: closes(), releases: run.viewReleases(), held: run.held() },
      "CONCURRENT_RETRIES_CLOSE_AND_RELEASE_ONCE",
    ).toEqual({ closes: 1, releases: 1, held: false });
    await close();
    expect(
      { closes: closes(), releases: run.viewReleases() },
      "RETRY_AFTER_A_CONFIRMED_CLOSE_CLOSES_AND_RELEASES_NOTHING",
    ).toEqual({ closes: 1, releases: 1 });
  } finally {
    await run.cleanup();
  }
});

/**
 * A retry that confirms the broker's close knows the worker's end, so the
 * hold goes, but the close stays refused while the launch's inputs refuse
 * their release: the reconciler keeps it, and with it its owner's
 * reservation, and the next retry repeats the release.
 */
test("an unheld exit's retry whose inputs refuse their release stays refused, its hold released", async () => {
  const run = await launch({
    handles: false,
    replies: { close: { ok: false } },
    viewRefuses: true,
  });
  try {
    run.end();
    const settled = (await run.settled()) as { error?: { close?: () => Promise<void> } };
    expect(
      identity.workerCleanupUnconfirmed(settled.error),
      "UNCONFIRMED_EXIT_STAYS_UNCONFIRMED_WITH_REFUSING_INPUTS",
    ).toBe(true);
    expect(run.viewReleases(), "UNCONFIRMED_EXIT_ASKS_NO_RELEASE_OF_ITS_INPUTS").toBe(0);
    await run.seam.answer();
    const refused = await settled.error!.close!().then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(refused?.message, "REFUSED_INPUTS_RELEASE_KEEPS_THE_RETRY_REFUSED").toBe(
      "Ithaca's startup view could not be released",
    );
    expect(run.held(), "CONFIRMED_BROKER_CLOSE_RELEASES_THE_HOLD_WHATEVER_THE_INPUTS_DO").toBe(
      false,
    );
    const again = await settled.error!.close!().then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(
      { message: again?.message, releases: run.viewReleases() },
      "NEXT_RETRY_REPEATS_THE_INPUTS_RELEASE",
    ).toEqual({ message: "Ithaca's startup view could not be released", releases: 2 });
  } finally {
    await run.cleanup();
  }
});

/**
 * #5612 G1 review F2: with handles holding the broker, the close that
 * confirms the worker's end owns the release of the inputs its refused exit
 * kept. It awaits that release and stays refused while the release refuses,
 * so the handle is not released for good, and each later close of it, as a
 * turn's cleanup reconciler retries one, repeats the release until it lands.
 */
test("a held worker whose inputs refuse their release after its end is confirmed keeps the confirming handle's close refused, and each retry of it repeats the release until it lands", async () => {
  const run = await launch({
    answer: FAILED,
    replies: { signal: { ok: false } },
    viewRefusals: 2,
  });
  try {
    run.end();
    const settled = (await run.settled()) as { error?: unknown };
    expect(
      identity.workerCleanupUnconfirmed(settled.error),
      "HELD_UNCONFIRMED_EXIT_KEEPS_ITS_INPUTS_CONTROL",
    ).toBe(true);
    expect(run.viewReleases(), "HELD_UNCONFIRMED_EXIT_ASKS_NO_RELEASE_CONTROL").toBe(0);
    await run.seam.answer();
    await run.worker.state!.closeAsync();
    const retry = () =>
      run.worker.turnTemp!.closeAsync().then(
        () => ({ refused: undefined, releases: run.viewReleases() }),
        (error: unknown) => ({ refused: (error as Error).message, releases: run.viewReleases() }),
      );
    const refused = "Ithaca's startup view could not be released";
    expect(await retry(), "CONFIRMING_CLOSE_REFUSES_WHILE_ITS_INPUTS_REFUSE").toEqual({
      refused,
      releases: 1,
    });
    expect(run.held(), "CONFIRMED_END_RELEASES_THE_HOLD_WHATEVER_THE_INPUTS_DO").toBe(false);
    expect(await retry(), "SECOND_CLOSE_REPEATS_THE_INPUTS_RELEASE").toEqual({
      refused,
      releases: 2,
    });
    expect(await retry(), "THIRD_CLOSE_RELEASES_THE_INPUTS").toEqual({
      refused: undefined,
      releases: 3,
    });
    expect(await retry(), "RELEASED_INPUTS_STAY_RELEASED_CONTROL").toEqual({
      refused: undefined,
      releases: 3,
    });
  } finally {
    await run.cleanup();
  }
});

/**
 * #5612 G1 review F3 (and the review's T9): the maintenance helper through
 * the real launcher, its supervisor answered at the identity seam. Its exit
 * cannot confirm its close, so the helper's owner hands the refusal's close
 * to the process's cleanup reconciler (#5612 item 70). The retry that
 * confirms the close then frees the admission reservation in the same
 * retried operation: a release the ledger refuses keeps the entry, and the
 * next retry frees it. Each notice reaches the host's recorder (review F4).
 */
test("a maintenance helper whose admission release refuses after its close confirms keeps its reconciler entry, and the next retry frees the admission", async () => {
  const f = fixture(),
    view = createFixtureWorkerStartupView(f.brain),
    state = join(f.root, "maintenance-state");
  mkdirSync(state);
  let ended = false,
    refusals = 1;
  const s = seam(f, () => (ended ? { exited: true, code: 0 } : RUNNING), {
    replies: { close: { ok: false } },
  });
  // The process's reconciler, its retries run by hand.
  const retries: Array<() => void> = [];
  const reconciler = reconcilers.createCleanupReconciler({
    schedule: (run) => {
      retries.push(run);
      return () => {};
    },
    log() {},
  });
  const retry = async () => {
    for (const run of retries.splice(0)) run();
    await until(() => retries.length > 0 || reconciler.held === 0, "the reconciler's retry");
  };
  const owner = spyOn(reconcilers, "processCleanupReconciler").mockReturnValue(reconciler);
  const reserve = admission.reserveMaintenanceTemp;
  const reservations = spyOn(admission, "reserveMaintenanceTemp").mockImplementation(
    (...args: Parameters<typeof reserve>) => {
      const real = reserve(...args);
      return {
        ...real,
        release() {
          if (refusals-- > 0) throw new Error("Ithaca's admission ledger is busy");
          real.release();
        },
      };
    },
  );
  const recorded: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    recorded.push(String(chunk));
    return true;
  });
  let db: Database | undefined, pid: number | undefined;
  try {
    const worker = await launchMaintenanceWorkerAsync({
      brainPath: f.brain,
      startupView: view,
      command: ["/bin/true"],
      env: { PATH: "/usr/bin:/bin" },
      credentials: false,
      tempLimits: { allowanceBytes: 4096, budgetBytes: 4096 },
      tempDomain: { statePath: join(state, "ui.db") },
    });
    pid = worker.pid;
    void new Response(worker.stdout).text();
    void new Response(worker.stderr).text();
    const ledger = readdirSync(state).find((name) => name.endsWith(".db"))!;
    db = new Database(join(state, ledger));
    const rows = () => db!.query("SELECT released FROM reservations").all();
    expect(rows(), "MAINTENANCE_ADMITTED_CONTROL").toEqual([{ released: 0 }]);
    ended = true;
    const refusal = await worker.exited.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(
      identity.workerCleanupUnconfirmed(refusal),
      "MAINTENANCE_EXIT_CLOSE_UNCONFIRMED_CONTROL",
    ).toBe(true);
    expect(reconciler.held, "UNCONFIRMED_MAINTENANCE_EXIT_HANDED_TO_THE_RECONCILER").toBe(1);
    expect(rows(), "UNCONFIRMED_MAINTENANCE_EXIT_KEEPS_ADMISSION").toEqual([{ released: 0 }]);
    // The supervisor confirms the close now; the ledger refuses the first release.
    await s.answer();
    await retry();
    expect(
      { held: reconciler.held, rows: rows(), lapsed: f.held() },
      "REFUSED_ADMISSION_RELEASE_KEEPS_THE_ENTRY",
    ).toEqual({ held: 1, rows: [{ released: 0 }], lapsed: false });
    await retry();
    // Released: the ledger drops the row once the stand-in supervisor it names is gone too.
    expect({ held: reconciler.held, rows: rows() }, "NEXT_RETRY_FREES_THE_ADMISSION").toEqual({
      held: 0,
      rows: [{ released: 1 }],
    });
    const notices = recorded
      .flatMap((line) => line.split("\n"))
      .filter((line) => line.includes('"worker_cleanup"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(
      notices.map(({ site, state: notice, keeps }) => ({ site, notice, keeps })),
      "MAINTENANCE_CLEANUP_NOTICES_REACH_THE_HOST_RECORDER",
    ).toEqual(
      ["retrying", "resolved"].map((notice) => ({
        site: "maintenance_helper",
        notice,
        keeps: ["broker", "live_view_hold", "startup_view", "maintenance_reservation"],
      })),
    );
  } finally {
    stderr.mockRestore();
    try {
      if (pid !== undefined) process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    db?.close();
    reconciler.close();
    owner.mockRestore();
    reservations.mockRestore();
    await s.restore();
    view.cleanup();
    f.cleanup();
  }
});

/**
 * #5612 item 81 (part G1's O1, its review's F6): a prepared native output's
 * cleanup waits for its worker's confirmed end, not for its exit's result.
 * The real launcher runs a worker on a native stage (the fake native manager
 * of `nativeOutputFixture`), and its exit cannot confirm the broker's close.
 * Until a retry confirms it the stage, its checkpoint reference and its
 * capacity stay; the retry that confirms it releases them. The exit's
 * refusal stays the execution's result: nothing is published.
 */
test("a prepared native output's stage, checkpoint and capacity stay while its worker's end is unknown, and the retry that confirms the refused exit's close releases them without publishing", async () => {
  const f = fixture(),
    ledger = processStateLedger(),
    before = { live: ledger.live, staging: ledger.outputStagingHeld };
  const native = await nativeOutputFixture(f.root, f.brain);
  const directory = (name: "stages" | "checkpoints") =>
    readdirSync(join(f.root, ".brain-native", name));
  let ended = false;
  const s = seam(f, () => (ended ? { exited: true, code: 0 } : RUNNING), {
    replies: { close: { ok: false } },
  });
  let pid: number | undefined;
  try {
    const worker = await launchAgentWorkerAsync({
      brainPath: f.brain,
      preparedOutput: native.output,
      command: ["/bin/true"],
      env: {},
    });
    pid = worker.pid;
    worker.stdin.end();
    worker.stdout.resume();
    worker.stderr.resume();
    // The output's own checkpoint reference is the last one left.
    await native.view.cleanup();
    const retained = () => ({
      stages: directory("stages").length,
      checkpoints: directory("checkpoints").length,
      reservations: ledger.live - before.live,
      staging: ledger.outputStagingHeld - before.staging > 0,
    });
    expect(retained(), "NATIVE_OUTPUT_RETAINED_WHILE_ITS_WORKER_RUNS_CONTROL").toEqual({
      stages: 1,
      checkpoints: 1,
      reservations: 1,
      staging: true,
    });
    ended = true;
    const refusal = (await worker.exited.then(
      () => undefined,
      (error: unknown) => error,
    )) as { message?: string; close?: () => Promise<void> } | undefined;
    expect(
      identity.workerCleanupUnconfirmed(refusal),
      "NATIVE_OUTPUT_EXIT_CLOSE_UNCONFIRMED_CONTROL",
    ).toBe(true);
    expect(retained(), "UNCONFIRMED_END_KEEPS_THE_NATIVE_OUTPUT").toEqual({
      stages: 1,
      checkpoints: 1,
      reservations: 1,
      staging: true,
    });
    // Its owner's own cleanup refuses while the worker's end is unknown.
    const early = await native.output.cleanup().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(
      identity.workerCleanupUnconfirmed(early),
      "UNCONFIRMED_END_REFUSES_THE_NATIVE_OUTPUTS_CLEANUP",
    ).toBe(true);
    const close = refusal!.close!;
    // A retry the supervisor still refuses keeps it all.
    const unconfirmed = await close().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(
      identity.workerCleanupUnconfirmed(unconfirmed),
      "UNCONFIRMED_RETRY_OF_THE_NATIVE_OUTPUTS_CLOSE_CONTROL",
    ).toBe(true);
    expect(retained(), "UNCONFIRMED_RETRY_KEEPS_THE_NATIVE_OUTPUT").toEqual({
      stages: 1,
      checkpoints: 1,
      reservations: 1,
      staging: true,
    });
    await s.answer();
    const confirmed = await close().then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
    expect(confirmed, "CONFIRMING_RETRY_COMPLETES_THE_NATIVE_OUTPUTS_CLEANUP").toBeUndefined();
    expect(retained(), "CONFIRMING_RETRY_RELEASES_THE_STAGE_CHECKPOINT_AND_CAPACITY").toEqual({
      stages: 0,
      checkpoints: 0,
      reservations: 0,
      staging: false,
    });
    const publication = await native.output.publish().then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
    expect(publication, "CONFIRMED_END_PUBLISHES_NOTHING").toBe("Native output is closed");
  } finally {
    try {
      if (pid !== undefined) process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    await native.close().catch(() => {});
    await s.restore();
    f.cleanup();
  }
});

/**
 * #5612 item 81: only a confirmed end lets a prepared native output go. A
 * termination that fails with an ordinary error leaves the worker's end
 * unknown as surely as one that cannot confirm its cleanup, so the output's
 * cleanup refuses, with that error, until a handle's close confirms the end;
 * that close then releases the output with the launch's other inputs.
 */
test("a prepared native output stays while an ordinary termination error leaves its worker's end unknown, and the handle's close that confirms the end releases it", async () => {
  const f = fixture(),
    ledger = processStateLedger(),
    before = ledger.live;
  const native = await nativeOutputFixture(f.root, f.brain);
  const stages = () => readdirSync(join(f.root, ".brain-native", "stages")).length;
  let ended = false;
  const s = seam(f, () => (ended ? FAILED : RUNNING), {
    terminate: () => {
      throw new Error("Ithaca's termination receipt could not be read");
    },
  });
  let worker: LaunchedWorker | undefined;
  try {
    worker = await launchAgentWorkerAsync({
      brainPath: f.brain,
      preparedOutput: native.output,
      command: ["/bin/true"],
      env: {},
      stateBytes: 1024 * 1024,
      turnTempBytes: 1024 * 1024,
    });
    worker.stdin.end();
    worker.stdout.resume();
    worker.stderr.resume();
    ended = true;
    const refusal = await worker.exited.then(
      () => undefined,
      (error: unknown) => error as Error,
    );
    expect(
      {
        message: refusal?.message,
        unconfirmed: identity.workerCleanupUnconfirmed(refusal),
      },
      "ORDINARY_TERMINATION_ERROR_ON_A_NATIVE_OUTPUT_CONTROL",
    ).toEqual({ message: "Ithaca's termination receipt could not be read", unconfirmed: false });
    const early = await native.output.cleanup().then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
    expect(
      { refused: early, stages: stages() },
      "ORDINARY_TERMINATION_ERROR_KEEPS_THE_NATIVE_OUTPUT",
    ).toEqual({ refused: "Ithaca's termination receipt could not be read", stages: 1 });
    // The backend's own closes: the last one confirms the end and releases the launch's inputs.
    await worker.state!.closeAsync();
    await worker.turnTemp!.closeAsync();
    expect(
      { stages: stages(), reservations: ledger.live - before },
      "CONFIRMING_CLOSE_RELEASES_THE_NATIVE_OUTPUT",
    ).toEqual({ stages: 0, reservations: 0 });
  } finally {
    try {
      if (worker) process.kill(worker.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    await native.close().catch(() => {});
    await s.restore();
    f.cleanup();
  }
});

/**
 * #5612 item 81, the native maintenance stage: a stage that outlives each
 * command it runs. A command's exit, or its failed setup after the spawn,
 * cannot confirm the broker's close, so the stage's owner can neither publish
 * it nor delete it while the command's end is unknown. Once a retry of that
 * close confirms the end, the owner's cleanup deletes the stage, and its
 * publication still refuses with the command's own refusal: a command that
 * failed supervision is never published. `first` is what the owner tries
 * before the retry, since any cleanup attempt closes the stage to
 * publication for good.
 */
for (const where of ["exit", "setup"] as const)
  for (const first of ["publish", "cleanup"] as const)
    test(`a native maintenance stage whose command's ${where} cannot confirm its close is deleted once a retry confirms it, and never published (owner tries ${first} first)`, async () => {
      const f = fixture();
      const stages = () => readdirSync(join(f.root, ".brain-native", "stages")).length;
      let ended = false;
      const s = seam(f, () => (ended ? { exited: true, code: 0 } : RUNNING), {
        replies: { close: { ok: false } },
        ...(where === "setup" ? { refuseSetup: true } : {}),
      });
      // The qualified identity the stage's own reads name; nothing reads as it here.
      const reader = spyOn(launcher, "verifiedWorkerIdentity").mockReturnValue({
        identity: "separate_uid",
        workerUid: process.getuid!() + 1,
      });
      let native: Awaited<ReturnType<typeof nativeOutputFixture>> | undefined,
        pid: number | undefined;
      try {
        native = await nativeOutputFixture(f.root, f.brain, [], { attested: true });
        const stage = native.output;
        // The command's own execution reference, as the maintenance helper gives it one.
        const launch = maintenanceLaunch(
          {
            brainPath: f.brain,
            startupView: retainWorkerStartupView(stage.view),
            output: { ...stage.output, target: "/tmp/brain-maintenance-output" },
            command: ["/bin/true"],
            env: { PATH: "/usr/bin:/bin" },
            credentials: false,
          },
          "separate",
        );
        await prepareNativeMaintenanceMasks(launch);
        const settle = (settling: Promise<unknown>) =>
          settling.then(
            () => undefined,
            (error: unknown) => error as { message: string; close?: () => Promise<void> },
          );
        let refusal: Awaited<ReturnType<typeof settle>>;
        if (where === "setup") refusal = await settle(launchAgentWorkerAsync(launch));
        else {
          const worker = await launchAgentWorkerAsync(launch);
          pid = worker.pid;
          worker.stdin.end();
          worker.stdout.resume();
          worker.stderr.resume();
          ended = true;
          refusal = await settle(worker.exited);
        }
        expect(
          {
            unconfirmed: identity.workerCleanupUnconfirmed(refusal),
            close: typeof refusal?.close,
          },
          "MAINTENANCE_STAGE_CLOSE_UNCONFIRMED_CONTROL",
        ).toEqual({ unconfirmed: true, close: "function" });
        const attempt = (operation: "publish" | "cleanup") =>
          stage[operation]().then(
            () => undefined,
            (error: unknown) => ({
              message: (error as Error).message,
              unconfirmed: identity.workerCleanupUnconfirmed(error),
            }),
          );
        const original = { message: refusal!.message, unconfirmed: true };
        if (first === "publish")
          expect(
            await attempt("publish"),
            "UNCONFIRMED_COMMAND_END_REFUSES_THE_STAGES_PUBLICATION",
          ).toEqual(original);
        else
          expect(
            await attempt("cleanup"),
            "UNCONFIRMED_COMMAND_END_REFUSES_THE_STAGES_CLEANUP",
          ).toEqual(original);
        expect(stages(), "UNCONFIRMED_COMMAND_END_KEEPS_THE_STAGE").toBe(1);
        await s.answer();
        const confirmed = await refusal!.close!().then(
          () => undefined,
          (error: unknown) => (error as Error).message,
        );
        expect(confirmed, "CONFIRMING_RETRY_OF_THE_COMMANDS_CLOSE_CONTROL").toBeUndefined();
        // The owner asked once, and was refused: the deletion runs again by itself once the end is confirmed.
        if (first === "cleanup") {
          await until(() => stages() === 0, "the refused deletion's own run").catch(() => {});
          expect(stages(), "CONFIRMED_END_RUNS_A_REFUSED_DELETION_AGAIN").toBe(0);
        }
        if (first === "publish") {
          expect(
            await attempt("publish"),
            "CONFIRMED_COMMAND_END_KEEPS_ITS_REFUSAL_FOR_PUBLICATION",
          ).toEqual(original);
          // Nobody asked for its deletion yet: the confirmed end alone deletes nothing.
          expect(stages(), "STAGE_NOBODY_ASKED_TO_DELETE_STAYS").toBe(1);
        }
        expect(await attempt("cleanup"), "CONFIRMED_COMMAND_END_LETS_THE_STAGE_GO").toBeUndefined();
        expect(stages(), "CONFIRMED_COMMAND_END_DELETES_THE_STAGE").toBe(0);
        expect(await attempt("publish"), "DELETED_STAGE_PUBLISHES_NOTHING").toEqual({
          message: "Native output is closed",
          unconfirmed: false,
        });
      } finally {
        try {
          if (pid !== undefined) process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
        await native?.close().catch(() => {});
        reader.mockRestore();
        await s.restore();
        f.cleanup();
      }
    });

/** A real broker whose ready file names `supervisor`, a process of this test's own, as its same-UID supervisor. */
function readyBroker(supervisor: number): Broker {
  const broker = identity.prepareWorkerIdentity(IDENTITY_HELPER, ["/bin/true"], []);
  try {
    const { ready } = JSON.parse(broker.command.at(-1)!) as { ready: string };
    writeFileSync(
      ready,
      JSON.stringify({
        ok: true,
        workerUid: process.getuid!() + 1,
        worker: { pid: 2, start: "1" },
        roots: {},
      }),
    );
    broker.ready(supervisor, Date.now() + 5_000);
    return broker;
  } catch (error) {
    broker.discard();
    throw error;
  }
}

/**
 * The broker's own termination and close, failing before any confirmation,
 * whatever stops them: no control socket answers, so each falls back, and
 * the fallback's receipt cannot be read or parsed, or the supervisor's
 * identity was never read. Each refusal is the cleanup-unconfirmed one every
 * caller asks `workerCleanupUnconfirmed` about (#5612 E2 F1).
 */
test("a broker's termination or close that fails before it can confirm refuses as cleanup unconfirmed, an ordinary failure included", async () => {
  const outcomes: Record<string, unknown> = {};
  for (const receipt of ["malformed", "unreadable"] as const)
    for (const operation of ["terminate", "close"] as const) {
      const supervisor = Bun.spawn(["/bin/sh", "-c", "exec sleep 30"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      let broker: Broker | undefined;
      try {
        broker = readyBroker(supervisor.pid);
        const { ready } = JSON.parse(broker.command.at(-1)!) as { ready: string };
        // A receipt the fallback reads: not JSON, or a path it cannot read as a file.
        if (receipt === "malformed") writeFileSync(`${ready}.cleanup`, "{ Ithaca");
        else mkdirSync(`${ready}.cleanup`);
        const held = broker;
        const refusal = await runWorkerStepsAsync(
          operation === "terminate" ? held.terminateSteps() : held.closeSteps(),
        ).then(
          () => undefined,
          (error: unknown) => error,
        );
        outcomes[`${receipt} ${operation}`] = {
          unconfirmed: identity.workerCleanupUnconfirmed(refusal),
          cause: (refusal as { cause?: Error } | undefined)?.cause?.name,
          retained: existsSync(dirname(ready)),
        };
      } finally {
        supervisor.kill("SIGKILL");
        await supervisor.exited;
        broker?.discard();
      }
    }
  // No supervisor identity was read: no fallback can run at all.
  for (const operation of ["terminate", "close"] as const) {
    const broker = identity.prepareWorkerIdentity(IDENTITY_HELPER, ["/bin/true"], []);
    try {
      const refusal = await runWorkerStepsAsync(
        operation === "terminate" ? broker.terminateSteps() : broker.closeSteps(),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      outcomes[`no supervisor ${operation}`] = {
        unconfirmed: identity.workerCleanupUnconfirmed(refusal),
        cause: (refusal as { cause?: Error } | undefined)?.cause?.name,
        retained: existsSync(
          dirname((JSON.parse(broker.command.at(-1)!) as { ready: string }).ready),
        ),
      };
    } finally {
      broker.discard();
    }
  }
  const refused = (cause: string) => ({ unconfirmed: true, cause, retained: true });
  expect(outcomes, "FAILED_TERMINATION_AND_CLOSE_REFUSE_UNCONFIRMED").toEqual({
    "malformed terminate": refused("SyntaxError"),
    "malformed close": refused("SyntaxError"),
    "unreadable terminate": refused("Error"),
    "unreadable close": refused("Error"),
    "no supervisor terminate": refused("Error"),
    "no supervisor close": refused("Error"),
  });
});
