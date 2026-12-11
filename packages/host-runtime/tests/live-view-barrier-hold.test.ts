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
import { basename, dirname, join, resolve } from "node:path";
import {
  launchAgentWorkerAsync,
  type IdentityWorkerStatus,
  type LaunchedWorker,
} from "../src/server/worker-launcher";
import * as launcher from "../src/server/worker-launcher";
import { launchMaintenanceWorkerAsync, maintenanceLaunch } from "../src/server/maintenance-worker";
import {
  prepareNativeMaintenanceMasks,
  setNativeStageDeletionSink,
  type NativeStageDeletionNotice,
} from "../src/server/worker-native-output";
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
import { NativeBrainManagerError } from "../src/server/native-brain-manager-error";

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
 * #5612 item 85 (part J1's review Q4, T1): the same close, where the release
 * of the launch's inputs fails once. The confirming close refuses with it;
 * the next two retries at once release the inputs once, and a later retry
 * releases nothing. A refused release is never kept as the answer.
 */
test("an unheld exit's close whose inputs refuse their release once: two retries at once then release them once, and a later retry releases nothing", async () => {
  const run = await launch({
    handles: false,
    replies: { close: { ok: false } },
    viewRefusals: 1,
  });
  try {
    run.end();
    const settled = (await run.settled()) as { error?: { close?: () => Promise<void> } };
    expect(typeof settled.error?.close, "UNHELD_RETRYABLE_CLOSE_CONTROL").toBe("function");
    const close = () =>
      settled.error!.close!().then(
        () => undefined,
        (error: unknown) => (error as Error).message,
      );
    await run.seam.answer();
    expect(
      { refused: await close(), releases: run.viewReleases(), held: run.held() },
      "CONFIRMING_CLOSE_REFUSED_BY_ITS_INPUTS_ONCE_CONTROL",
    ).toEqual({ refused: "Ithaca's startup view could not be released", releases: 1, held: false });
    expect(
      { retries: await Promise.all([close(), close()]), releases: run.viewReleases() },
      "RETRIES_AFTER_A_REFUSED_RELEASE_RELEASE_THE_INPUTS_ONCE",
    ).toEqual({ retries: [undefined, undefined], releases: 2 });
    expect(
      { retry: await close(), releases: run.viewReleases() },
      "RETRY_AFTER_THE_RELEASE_RELEASES_NOTHING",
    ).toEqual({ retry: undefined, releases: 2 });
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
    try {
      stderr.mockRestore();
      try {
        if (pid !== undefined) process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      db?.close();
      reconciler.close();
    } finally {
      // The spies go whatever the cleanup before them does (#5612 item 90).
      owner.mockRestore();
      reservations.mockRestore();
    }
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
    before = { live: ledger.live, staging: ledger.outputStagingHeld };
  const native = await nativeOutputFixture(f.root, f.brain);
  const directory = (name: "stages" | "checkpoints") =>
    readdirSync(join(f.root, ".brain-native", name)).length;
  // #5612 item 85: the stage, its checkpoint reference and its capacity, each.
  const retained = () => ({
    stages: directory("stages"),
    checkpoints: directory("checkpoints"),
    reservations: ledger.live - before.live,
    staging: ledger.outputStagingHeld - before.staging > 0,
  });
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
    // The output's own checkpoint reference is the last one left.
    await native.view.cleanup();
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
      { refused: early, ...retained() },
      "ORDINARY_TERMINATION_ERROR_KEEPS_THE_NATIVE_OUTPUT",
    ).toEqual({
      refused: "Ithaca's termination receipt could not be read",
      stages: 1,
      checkpoints: 1,
      reservations: 1,
      staging: true,
    });
    // The backend's own closes: the last one confirms the end and releases the launch's inputs.
    await worker.state!.closeAsync();
    await worker.turnTemp!.closeAsync();
    expect(retained(), "CONFIRMING_CLOSE_RELEASES_THE_NATIVE_OUTPUT").toEqual({
      stages: 0,
      checkpoints: 0,
      reservations: 0,
      staging: false,
    });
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
      const f = fixture(),
        ledger = processStateLedger(),
        before = { live: ledger.live, staging: ledger.outputStagingHeld };
      const stages = () => readdirSync(join(f.root, ".brain-native", "stages")).length;
      // #5612 item 85: what the deleted stage released besides itself.
      const released = () => ({
        checkpoints: readdirSync(join(f.root, ".brain-native", "checkpoints")).length,
        reservations: ledger.live - before.live,
        staging: ledger.outputStagingHeld - before.staging > 0,
      });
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
      const lines = hostLines();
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
        // The stage's own checkpoint reference, and its command's, are the last ones left.
        await native.view.cleanup();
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
          expect(released(), "REFUSED_DELETIONS_OWN_RUN_RELEASES_CAPACITY_AND_CHECKPOINT").toEqual({
            checkpoints: 0,
            reservations: 0,
            staging: false,
          });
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
        expect(released(), "DELETED_STAGE_RELEASES_CAPACITY_AND_CHECKPOINT").toEqual({
          checkpoints: 0,
          reservations: 0,
          staging: false,
        });
        expect(await attempt("publish"), "DELETED_STAGE_PUBLISHES_NOTHING").toEqual({
          message: "Native output is closed",
          unconfirmed: false,
        });
        // #5612 item 84: a deletion that never failed records nothing.
        expect(lines.stage(), "DELETION_THAT_NEVER_FAILED_RECORDS_NOTHING").toEqual([]);
      } finally {
        lines.restore();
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

/**
 * #5612 item 84: the process's cleanup reconciler, its retries run by hand,
 * in place of the one a native stage's deletion is handed to.
 */
function manualReconciler() {
  const retries: Array<() => void> = [];
  const logged: string[] = [];
  const closes: Promise<void>[] = [];
  const reconciler = reconcilers.createCleanupReconciler({
    schedule: (run) => {
      retries.push(run);
      return () => {};
    },
    log(message, error) {
      logged.push(error === undefined ? message : `${message} ${String(error)}`);
    },
  });
  // Each close the reconciler runs, kept so a case can await one it stopped (#5612 item 90).
  const retain = reconciler.retain.bind(reconciler);
  reconciler.retain = (cleanup, error, options) => {
    const close = cleanup.close.bind(cleanup);
    cleanup.close = (stopped) => {
      const closing = close(stopped);
      closes.push(closing);
      return closing;
    };
    retain(cleanup, error, options);
  };
  const owner = spyOn(reconcilers, "processCleanupReconciler").mockReturnValue(reconciler);
  return {
    reconciler,
    /** What the reconciler logged, each line with the error it logged it with. */
    logged: () => [...logged],
    /** Whether its entry is settled: a retry scheduled after a refusal, or no entry left. */
    settled: () => retries.length > 0 || reconciler.held === 0,
    /** Starts every retry scheduled so far, without waiting for any of them. */
    start: () => {
      for (const run of retries.splice(0)) run();
    },
    /** Settles once every close the reconciler has run so far has settled. */
    closed: () => Promise.allSettled(closes),
    /** Runs every retry scheduled so far, whatever has happened to the reconciler since. */
    retry: async () => {
      for (const run of retries.splice(0)) run();
      await until(
        () => retries.length > 0 || reconciler.held === 0,
        "the reconciler's retry",
      ).catch(() => {});
    },
    restore: () => {
      try {
        reconciler.close();
      } finally {
        owner.mockRestore();
      }
    },
  };
}

/**
 * The host's `native_stage` cleanup lines, as its recorder writes them, until
 * `restore`. With `refuseFirst`, the first such write throws, as a closed or
 * failing stderr does, and is not recorded (#5612 item 90).
 */
function hostLines(options: { refuseFirst?: boolean } = {}) {
  const recorded: string[] = [];
  let refuse = options.refuseFirst === true;
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    if (refuse && String(chunk).includes('"native_stage"')) {
      refuse = false;
      throw Object.assign(new Error("Ithaca's host log is closed"), { code: "EPIPE" });
    }
    recorded.push(String(chunk));
    return true;
  });
  return {
    raw: () => recorded.join(""),
    stage: () =>
      recorded
        .flatMap((line) => line.split("\n"))
        .filter((line) => line.includes('"native_stage"'))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    restore: () => stderr.mockRestore(),
  };
}

/** Where a manager's failure may name the brain: no record of it may carry this. */
const BRAIN_PLACE = "/srv/ithaca/brain";
const unavailable = () =>
  new NativeBrainManagerError("unavailable", `Ithaca's stage store at ${BRAIN_PLACE} is busy`);
const diskFailure = (code: "EIO" | "ENOSPC") =>
  Object.assign(new Error(`${code}: the harbour's disk under ${BRAIN_PLACE} failed`), { code });
/** A failure whose class and code are none the host knows, and name the brain's place themselves. */
const strangeFailure = () =>
  Object.assign(new Error("the harbour master's ledger is lost"), {
    name: `HarbourError at ${BRAIN_PLACE}`,
    code: `E_HARBOUR ${BRAIN_PLACE}`,
  });

/**
 * #5612 item 90 (part P2): the sink an app sets for its native manager's
 * stage deletions, keeping each notice it is handed. `refuse` says, for each
 * call (1-based), whether its write throws at once or rejects, as a failing
 * store does, its message naming the brain's place.
 */
function stageSink(
  manager: object,
  refuse: (call: number) => "throws" | "rejects" | undefined = () => undefined,
) {
  const notices: NativeStageDeletionNotice[] = [];
  setNativeStageDeletionSink(manager, (notice) => {
    notices.push(notice);
    const refusal = refuse(notices.length);
    if (refusal === "throws") throw new Error(`Ithaca's ledger under ${BRAIN_PLACE} is closed`);
    if (refusal === "rejects")
      return Promise.reject(
        Object.assign(new Error(`Ithaca's ledger under ${BRAIN_PLACE} is full`), {
          code: "ENOSPC",
        }),
      );
  });
  return { notices: () => [...notices], states: () => notices.map(({ state }) => state) };
}

/**
 * A native stage's manager whose deletions fail as `fail` says for each
 * attempt (1-based), and which counts them, and its checkpoint releases. A
 * promise `fail` answers is the manager's reply, awaited before it deletes.
 */
function failingDeletions(
  native: Awaited<ReturnType<typeof nativeOutputFixture>>,
  fail: (attempt: number) => Error | undefined | Promise<Error | undefined>,
) {
  const { manager } = native,
    releaseStage = manager.releaseStage.bind(manager),
    release = manager.release.bind(manager);
  let deletions = 0,
    checkpointReleases = 0;
  manager.releaseStage = async (id: string) => {
    const failure = await fail(++deletions);
    if (failure) throw failure;
    return releaseStage(id);
  };
  manager.release = async (id: string) => {
    checkpointReleases++;
    return release(id);
  };
  return { deletions: () => deletions, checkpointReleases: () => checkpointReleases };
}

const settle = <T>(settling: Promise<T>) =>
  settling.then(
    () => undefined,
    (error: unknown) => error as { message: string; name: string; close?: () => Promise<void> },
  );

/**
 * #5612 item 84: a native maintenance stage whose command's `where` (exit or
 * setup) cannot confirm the broker's close, as the item 81 cases run it, its
 * stage's own checkpoint reference and its command's the only ones left.
 */
async function nativeMaintenanceCommand(where: "exit" | "setup") {
  const f = fixture(),
    ledger = processStateLedger(),
    before = { live: ledger.live, staging: ledger.outputStagingHeld };
  const directory = (name: "stages" | "checkpoints") =>
    readdirSync(join(f.root, ".brain-native", name));
  let ended = false;
  const s = seam(f, () => (ended ? { exited: true, code: 0 } : RUNNING), {
    replies: { close: { ok: false } },
    ...(where === "setup" ? { refuseSetup: true } : {}),
  });
  const reader = spyOn(launcher, "verifiedWorkerIdentity").mockReturnValue({
    identity: "separate_uid",
    workerUid: process.getuid!() + 1,
  });
  let native: Awaited<ReturnType<typeof nativeOutputFixture>> | undefined, pid: number | undefined;
  const cleanup = async () => {
    try {
      if (pid !== undefined) process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
    await native?.close().catch(() => {});
    reader.mockRestore();
    await s.restore();
    f.cleanup();
  };
  try {
    native = await nativeOutputFixture(f.root, f.brain, [], { attested: true });
    const stage = native.output;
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
    await native.view.cleanup();
    await prepareNativeMaintenanceMasks(launch);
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
    return {
      native,
      stage,
      seam: s,
      refusal: refusal!,
      stageId: directory("stages")[0]!,
      /** What the stage still keeps, beside the ledger as it stood before the case. */
      retained: () => ({
        stages: directory("stages").length,
        checkpoints: directory("checkpoints").length,
        reservations: ledger.live - before.live,
        staging: ledger.outputStagingHeld - before.staging > 0,
      }),
      stagingBytes: () => ledger.outputStagingHeld - before.staging,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** What an owner's `publish` or `cleanup` of a stage answers. */
const ask = (stage: { publish(): Promise<void>; cleanup(): Promise<void> }, operation: string) =>
  stage[operation as "publish" | "cleanup"]().then(
    () => undefined,
    (error: unknown) => ({
      message: (error as Error).message,
      unconfirmed: identity.workerCleanupUnconfirmed(error),
    }),
  );

const STAGE_KEEPS = ["native_stage", "output_staging", "checkpoint_reference"];

/**
 * #5612 item 84 (part J1's review F1, F2), and item 85 for the publish-first
 * maintenance variants: once the command's end is confirmed, a deletion the
 * unknown end refused has an owner that retries it. Its owner tried to
 * publish and then to delete the stage while the end was unknown, so only
 * that owner can delete it now. The first deletion it runs fails; the stage,
 * its capacity and its checkpoint reference stay, the failure is recorded
 * with what it keeps and never with its message, and the reconciler's retry
 * deletes it, recording the recovery once.
 */
for (const where of ["exit", "setup"] as const)
  test(`a native maintenance stage whose deletion fails once after its command's ${where} end is confirmed is deleted by its retained owner alone, the failure and the recovery recorded once each (#5612 item 84)`, async () => {
    const owner = manualReconciler(),
      lines = hostLines();
    let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
    try {
      run = await nativeMaintenanceCommand(where);
      const { stage } = run,
        original = { message: run.refusal.message, unconfirmed: true };
      expect(
        identity.workerCleanupUnconfirmed(run.refusal),
        "STAGE_COMMAND_END_UNCONFIRMED_CONTROL",
      ).toBe(true);
      expect(await ask(stage, "publish"), "UNKNOWN_END_REFUSES_PUBLICATION_CONTROL").toEqual(
        original,
      );
      expect(await ask(stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual(original);
      const staged = run.stagingBytes();
      const counts = failingDeletions(run.native, (attempt) =>
        attempt === 1 ? unavailable() : undefined,
      );
      await run.seam.answer();
      expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
      await until(owner.settled, "the stage's first deletion").catch(() => {});
      expect(
        { ...run.retained(), owned: owner.reconciler.held, deletions: counts.deletions() },
        "FAILED_DELETION_KEEPS_STAGE_CAPACITY_AND_CHECKPOINT_WITH_ITS_OWNER",
      ).toEqual({
        stages: 1,
        checkpoints: 1,
        reservations: 1,
        staging: true,
        owned: 1,
        deletions: 1,
      });
      expect(
        lines.stage(),
        "FAILED_DELETION_RECORDED_WITH_ITS_STAGE_CLASS_AND_WHAT_IT_KEEPS",
      ).toEqual([
        {
          kind: "worker_cleanup",
          site: "native_stage",
          stage: run.stageId,
          keeps: STAGE_KEEPS,
          outputStagingBytes: staged,
          state: "retrying",
          bytes: 0,
          turnTempBytes: 0,
          errorClass: "NativeBrainManagerError",
          errorCode: "unavailable",
        },
      ]);
      expect(lines.raw().includes(BRAIN_PLACE), "RECORD_NEVER_CARRIES_THE_FAILURES_MESSAGE").toBe(
        false,
      );
      // Nobody else asks again: the owner's own retry deletes it.
      await owner.retry();
      expect(
        { ...run.retained(), owned: owner.reconciler.held, deletions: counts.deletions() },
        "RETRIED_DELETION_RELEASES_STAGE_CAPACITY_AND_CHECKPOINT",
      ).toEqual({
        stages: 0,
        checkpoints: 0,
        reservations: 0,
        staging: false,
        owned: 0,
        deletions: 2,
      });
      expect(
        lines.stage().map(({ state, stage: recorded }) => ({ state, recorded })),
        "RECOVERY_AFTER_A_FAILURE_RECORDED_ONCE",
      ).toEqual([
        { state: "retrying", recorded: run.stageId },
        { state: "resolved", recorded: run.stageId },
      ]);
      // Asked again, the deletion is done: nothing is deleted or released twice.
      expect(await ask(stage, "cleanup"), "DELETED_STAGE_CLEANUP_IS_DONE_CONTROL").toBeUndefined();
      expect(
        { deletions: counts.deletions(), checkpointReleases: counts.checkpointReleases() },
        "ONE_STAGE_ONE_CHECKPOINT_RELEASE_WHATEVER_THE_ATTEMPTS",
      ).toEqual({ deletions: 2, checkpointReleases: 1 });
      expect(await ask(stage, "publish"), "RETRIED_DELETION_PUBLISHES_NOTHING").toEqual({
        message: "Native output is closed",
        unconfirmed: false,
      });
    } finally {
      try {
        lines.restore();
        await run?.cleanup();
      } finally {
        owner.restore();
      }
    }
  });

/**
 * #5612 item 84: a deletion that keeps failing keeps the stage, its capacity
 * and its checkpoint reference, and records each distinct cause once, by
 * the class and code the host knows and never by its message, while its
 * owner retries it; the reconciler's own log of a long refusal names the
 * stage, never the failure's message. Shutdown stops the retries: none runs
 * after it, even once the manager would delete the stage.
 */
test("a native maintenance stage whose deletion keeps failing after its command's end is confirmed keeps what it holds, records each distinct cause once, and its retries stop at shutdown with no deletion after it (#5612 item 84)", async () => {
  const owner = manualReconciler(),
    lines = hostLines();
  let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
  let healed = false;
  try {
    run = await nativeMaintenanceCommand("exit");
    expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
      message: run.refusal.message,
      unconfirmed: true,
    });
    // Two of a class and code, two codes of one class, one again after another, then one unknown.
    const failures = [
      unavailable,
      unavailable,
      () => diskFailure("EIO"),
      () => diskFailure("ENOSPC"),
      () => diskFailure("EIO"),
      strangeFailure,
    ];
    const counts = failingDeletions(run.native, (attempt) =>
      healed ? undefined : failures[Math.min(attempt, failures.length) - 1]!(),
    );
    await run.seam.answer();
    expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
    await until(owner.settled, "the stage's first deletion").catch(() => {});
    // Five retries after the first attempt: the reconciler logs the long refusal at the fifth.
    for (let retry = 0; retry < 5; retry++) await owner.retry();
    const kept = { stages: 1, checkpoints: 1, reservations: 1, staging: true, owned: 1 };
    expect(
      { ...run.retained(), owned: owner.reconciler.held, deletions: counts.deletions() },
      "FAILING_DELETION_KEEPS_STAGE_CAPACITY_AND_CHECKPOINT",
    ).toEqual({ ...kept, deletions: 6 });
    expect(
      lines.stage().map((line) => ({
        state: line.state,
        errorClass: line.errorClass,
        errorCode: line.errorCode,
        message: line.message,
      })),
      "EACH_DISTINCT_CAUSE_RECORDED_ONCE_BY_ITS_KNOWN_CLASS_AND_CODE",
    ).toEqual(
      [
        { state: "retrying", errorClass: "NativeBrainManagerError", errorCode: "unavailable" },
        { state: "retrying", errorClass: "Error", errorCode: "EIO" },
        { state: "retrying", errorClass: "Error", errorCode: "ENOSPC" },
        { state: "retrying", errorClass: "unknown" },
      ].map((line) => ({ errorCode: undefined, message: undefined, ...line })),
    );
    expect(lines.raw().includes(BRAIN_PLACE), "RECORDS_NEVER_CARRY_THE_FAILURES_MESSAGES").toBe(
      false,
    );
    const long = owner.logged().filter((line) => line.includes("still unconfirmed"));
    expect(
      {
        logged: long.length,
        stage: long.every((line) => line.includes(run!.stageId)),
        place: long.some((line) => line.includes(BRAIN_PLACE)),
      },
      "LONG_REFUSAL_LOG_NAMES_THE_STAGE_NEVER_THE_FAILURES_MESSAGE",
    ).toEqual({ logged: 1, stage: true, place: false });
    // Containment: only this stage stays held. Another cleanup the same owner holds confirms
    // and goes on its next retry, while the stage's deletion still fails beside it.
    let otherReleases = 0;
    owner.reconciler.retain({
      bytes: 0,
      turnTempBytes: 0,
      close: async () => {},
      release: () => {
        otherReleases++;
      },
    });
    await owner.retry();
    await until(() => otherReleases > 0, "the other cleanup's release").catch(() => {});
    expect(
      {
        otherReleases,
        ...run.retained(),
        owned: owner.reconciler.held,
        deletions: counts.deletions(),
      },
      "ANOTHER_CLEANUP_GOES_WHILE_THE_STAGES_DELETION_FAILS",
    ).toEqual({ otherReleases: 1, ...kept, deletions: 7 });
    expect(owner.reconciler.close().held, "SHUTDOWN_FINDS_THE_STAGES_DELETION_HELD").toBe(1);
    // The manager would delete it now; a retry scheduled before shutdown runs nothing.
    healed = true;
    await owner.retry();
    expect(
      { ...run.retained(), owned: owner.reconciler.held, deletions: counts.deletions() },
      "SHUTDOWN_STOPS_THE_RETRIES_WITH_NO_LATER_DELETION",
    ).toEqual({ ...kept, deletions: 7 });
    expect(
      lines.stage().map(({ state }) => state),
      "NO_RECOVERY_RECORDED_AFTER_SHUTDOWN",
    ).toEqual(["retrying", "retrying", "retrying", "retrying"]);
  } finally {
    healed = true;
    try {
      lines.restore();
      await run?.cleanup();
    } finally {
      owner.restore();
    }
  }
});

/**
 * #5612 item 84, and item 85 for the prepared output: the owner's cleanup
 * was refused while the worker's end was unknown, and the close that
 * confirms the end shares the deletion that fails. Nothing retries that
 * close here, so only the stage's own retained owner can delete it.
 */
test("a prepared native output whose deletion fails once after the confirming close is deleted by its retained owner alone: the stage, its capacity and its checkpoint reference go (#5612 item 84)", async () => {
  const f = fixture(),
    ledger = processStateLedger(),
    before = { live: ledger.live, staging: ledger.outputStagingHeld };
  const directory = (name: "stages" | "checkpoints") =>
    readdirSync(join(f.root, ".brain-native", name));
  const owner = manualReconciler(),
    lines = hostLines();
  let native: Awaited<ReturnType<typeof nativeOutputFixture>> | undefined,
    pid: number | undefined,
    s: ReturnType<typeof seam> | undefined;
  try {
    native = await nativeOutputFixture(f.root, f.brain);
    let ended = false;
    s = seam(f, () => (ended ? { exited: true, code: 0 } : RUNNING), {
      replies: { close: { ok: false } },
    });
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
    await native.view.cleanup();
    const stageId = directory("stages")[0]!;
    const retained = () => ({
      stages: directory("stages").length,
      checkpoints: directory("checkpoints").length,
      reservations: ledger.live - before.live,
      staging: ledger.outputStagingHeld - before.staging > 0,
      owned: owner.reconciler.held,
    });
    ended = true;
    const refusal = await settle(worker.exited);
    expect(identity.workerCleanupUnconfirmed(refusal), "OUTPUT_EXIT_UNCONFIRMED_CONTROL").toBe(
      true,
    );
    expect(
      identity.workerCleanupUnconfirmed(await settle(native.output.cleanup())),
      "UNKNOWN_END_REFUSES_THE_OUTPUTS_DELETION_CONTROL",
    ).toBe(true);
    const counts = failingDeletions(native, (attempt) =>
      attempt === 1 ? unavailable() : undefined,
    );
    await s.answer();
    expect(
      (await settle(refusal!.close!()))?.name,
      "CONFIRMING_CLOSE_SHARES_THE_FAILED_DELETION_CONTROL",
    ).toBe("NativeBrainManagerError");
    await until(owner.settled, "the output's first deletion").catch(() => {});
    expect(
      { ...retained(), deletions: counts.deletions() },
      "FAILED_DELETION_KEEPS_THE_OUTPUT_WITH_ITS_OWNER",
    ).toEqual({
      stages: 1,
      checkpoints: 1,
      reservations: 1,
      staging: true,
      owned: 1,
      deletions: 1,
    });
    expect(
      lines
        .stage()
        .map(({ site, stage, state, errorClass }) => ({ site, stage, state, errorClass })),
      "OUTPUTS_FAILED_DELETION_RECORDED",
    ).toEqual([
      {
        site: "native_stage",
        stage: stageId,
        state: "retrying",
        errorClass: "NativeBrainManagerError",
      },
    ]);
    // The close is not retried: the stage's owner deletes it.
    await owner.retry();
    expect(
      {
        ...retained(),
        deletions: counts.deletions(),
        checkpointReleases: counts.checkpointReleases(),
      },
      "OUTPUTS_OWNER_RELEASES_STAGE_CAPACITY_AND_CHECKPOINT",
    ).toEqual({
      stages: 0,
      checkpoints: 0,
      reservations: 0,
      staging: false,
      owned: 0,
      deletions: 2,
      checkpointReleases: 1,
    });
    expect(
      lines.stage().map(({ state }) => state),
      "OUTPUTS_RECOVERY_RECORDED_ONCE",
    ).toEqual(["retrying", "resolved"]);
  } finally {
    try {
      lines.restore();
      try {
        if (pid !== undefined) process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      await native?.close().catch(() => {});
      await s?.restore();
    } finally {
      // Whatever the fixture's cleanup does, the next case gets the process's own reconciler.
      owner.restore();
      f.cleanup();
    }
  }
});

/**
 * #5612 item 90 (part L1's review F1): a native stage's retried deletion is
 * fenced where its owner stops, across the asynchronous boundary. The
 * retry's deletion has been asked of the manager and awaits its reply when
 * the reconciler shuts down, or when the app whose native manager the stage
 * belongs to is disposed. The reply then deletes the stage, or fails; either
 * way the attempt records nothing, releases neither the stage's capacity nor
 * its checkpoint reference, and no attempt follows it.
 */
for (const stop of ["shutdown", "disposal"] as const)
  for (const reply of ["deletes", "fails"] as const)
    test(`a native stage's retried deletion awaiting the manager's reply at its owner's ${stop} ${reply === "deletes" ? "deletes the stage" : "fails"}, and records and releases nothing after it (#5612 item 90)`, async () => {
      const owner = manualReconciler(),
        lines = hostLines();
      let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
      try {
        run = await nativeMaintenanceCommand("exit");
        expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
          message: run.refusal.message,
          unconfirmed: true,
        });
        const answer = Promise.withResolvers<Error | undefined>();
        const sink = stageSink(run.native.manager);
        const counts = failingDeletions(run.native, (attempt) =>
          attempt === 1 ? unavailable() : attempt === 2 ? answer.promise : undefined,
        );
        await run.seam.answer();
        expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
        await until(owner.settled, "the stage's first deletion").catch(() => {});
        // The retry's deletion is asked of the manager, which has not answered yet.
        owner.start();
        await until(() => counts.deletions() === 2, "the retry's deletion");
        if (stop === "shutdown") owner.reconciler.close();
        else owner.reconciler.stop(run.native.manager);
        answer.resolve(reply === "deletes" ? undefined : diskFailure("EIO"));
        await owner.closed();
        expect(
          {
            ...run.retained(),
            owned: owner.reconciler.held,
            deletions: counts.deletions(),
            checkpointReleases: counts.checkpointReleases(),
          },
          "STOPPED_ATTEMPT_FINISHES_ITS_DELETION_AND_RELEASES_NOTHING_AFTER_IT",
        ).toEqual({
          stages: reply === "deletes" ? 0 : 1,
          checkpoints: 1,
          reservations: 1,
          staging: true,
          // Shutdown reports what it still holds; a disposed owner's entries are forgotten.
          owned: stop === "shutdown" ? 1 : 0,
          deletions: 2,
          checkpointReleases: 0,
        });
        expect(
          lines.stage().map(({ state }) => state),
          "STOPPED_ATTEMPT_RECORDS_NOTHING_AFTER_IT",
        ).toEqual(["retrying"]);
        expect(sink.states(), "STOPPED_ATTEMPT_HANDS_ITS_SINK_NOTHING_AFTER_IT").toEqual([
          "retrying",
        ]);
        await owner.retry();
        expect(counts.deletions(), "NO_ATTEMPT_AFTER_ITS_OWNER_STOPPED").toBe(2);
      } finally {
        try {
          lines.restore();
          await run?.cleanup();
        } finally {
          owner.restore();
        }
      }
    });

/**
 * #5612 item 90: the same fence at the attempt's other boundaries. Stopped
 * once the retry has started but before its deletion reaches the manager
 * (it awaits the worker's confirmed end), the attempt never asks for the
 * deletion. Stopped while the stage's checkpoint reference is being
 * released, after the stage went and its capacity was released, that
 * release finishes, and no recovery is recorded after it.
 */
for (const stop of ["shutdown", "disposal"] as const)
  for (const phase of ["before the manager is asked", "releasing the checkpoint"] as const)
    test(`a native stage's retried deletion stopped at its owner's ${stop} ${phase} does no more and records nothing after it (#5612 item 90)`, async () => {
      const owner = manualReconciler(),
        lines = hostLines();
      let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
      const released = Promise.withResolvers<void>();
      try {
        run = await nativeMaintenanceCommand("exit");
        expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
          message: run.refusal.message,
          unconfirmed: true,
        });
        const sink = stageSink(run.native.manager);
        const counts = failingDeletions(run.native, (attempt) =>
          attempt === 1 ? unavailable() : undefined,
        );
        // The checkpoint's release waits for the manager's reply.
        const { manager } = run.native,
          release = manager.release.bind(manager);
        let releasing = false;
        manager.release = async (id: string) => {
          releasing = true;
          await released.promise;
          return release(id);
        };
        const stopNow = () => {
          if (stop === "shutdown") owner.reconciler.close();
          else owner.reconciler.stop(run!.native.manager);
        };
        await run.seam.answer();
        expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
        await until(owner.settled, "the stage's first deletion").catch(() => {});
        owner.start();
        if (phase === "before the manager is asked") stopNow();
        else {
          await until(() => releasing, "the checkpoint's release");
          stopNow();
        }
        released.resolve();
        await owner.closed();
        const owned = stop === "shutdown" ? 1 : 0;
        expect(
          {
            ...run.retained(),
            owned: owner.reconciler.held,
            deletions: counts.deletions(),
            checkpointReleases: counts.checkpointReleases(),
          },
          "STOPPED_ATTEMPT_DOES_NOTHING_IT_HAD_NOT_STARTED",
        ).toEqual(
          phase === "before the manager is asked"
            ? {
                stages: 1,
                checkpoints: 1,
                reservations: 1,
                staging: true,
                owned,
                deletions: 1,
                checkpointReleases: 0,
              }
            : {
                stages: 0,
                checkpoints: 0,
                reservations: 0,
                staging: false,
                owned,
                deletions: 2,
                checkpointReleases: 1,
              },
        );
        expect(
          lines.stage().map(({ state }) => state),
          "STOPPED_ATTEMPT_RECORDS_NOTHING_AFTER_IT",
        ).toEqual(["retrying"]);
        expect(sink.states(), "STOPPED_ATTEMPT_HANDS_ITS_SINK_NOTHING_AFTER_IT").toEqual([
          "retrying",
        ]);
        await owner.retry();
        expect(counts.deletions(), "NO_ATTEMPT_AFTER_ITS_OWNER_STOPPED").toBe(
          phase === "before the manager is asked" ? 1 : 2,
        );
      } finally {
        released.resolve();
        try {
          lines.restore();
          await run?.cleanup();
        } finally {
          owner.restore();
        }
      }
    });

/**
 * #5612 item 90 (part L1's review F1): an app's disposal stops its native
 * stages' retried deletions, not only the process's exit, and leaves another
 * app's entries in the same process alone. A deletion handed over after its
 * app was disposed is never attempted.
 */
test("a native stage's retried deletion stops with its app's disposal before its next retry, while another app's entry goes on (#5612 item 90)", async () => {
  const owner = manualReconciler(),
    lines = hostLines();
  let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
  try {
    run = await nativeMaintenanceCommand("exit");
    expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
      message: run.refusal.message,
      unconfirmed: true,
    });
    const counts = failingDeletions(run.native, (attempt) =>
      attempt === 1 ? unavailable() : undefined,
    );
    // Another app's native manager, and its own entry, whose close refuses once.
    const otherApp = {};
    let otherCloses = 0,
      otherReleases = 0;
    owner.reconciler.retain(
      {
        bytes: 0,
        turnTempBytes: 0,
        close: async () => {
          if (++otherCloses === 1) throw unavailable();
        },
        release: () => {
          otherReleases++;
        },
      },
      undefined,
      { owner: otherApp },
    );
    await run.seam.answer();
    expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
    await until(owner.settled, "the stage's first deletion").catch(() => {});
    expect(
      { owned: owner.reconciler.held, deletions: counts.deletions() },
      "BOTH_APPS_ENTRIES_HELD_CONTROL",
    ).toEqual({ owned: 2, deletions: 1 });
    expect(
      owner.reconciler.stop(run.native.manager),
      "DISPOSAL_STOPS_ONLY_ITS_OWN_APPS_ENTRY",
    ).toEqual({ held: 1, bytes: 0, turnTempBytes: 0 });
    // Both retries were scheduled before the disposal: only the other app's runs.
    await owner.retry();
    await owner.retry();
    expect(
      {
        ...run.retained(),
        owned: owner.reconciler.held,
        deletions: counts.deletions(),
        otherCloses,
        otherReleases,
      },
      "DISPOSED_APPS_STAGE_IS_NOT_RETRIED_AND_THE_OTHER_APPS_ENTRY_CONFIRMS",
    ).toEqual({
      stages: 1,
      checkpoints: 1,
      reservations: 1,
      staging: true,
      owned: 0,
      deletions: 1,
      otherCloses: 2,
      otherReleases: 1,
    });
    expect(
      owner.logged().filter((line) => line.includes("owner's disposal")),
      "DISPOSAL_LOGS_WHAT_STAYS_UNCONFIRMED",
    ).toEqual([
      "Worker cleanup reconciliation stopped with its owner's disposal, 1 unconfirmed cleanup still holding 0 MiB of runtime state and 0 MiB of turn temp.",
    ]);
    expect(
      lines.stage().map(({ state }) => state),
      "DISPOSAL_RECORDS_NO_RECOVERY",
    ).toEqual(["retrying"]);
  } finally {
    try {
      lines.restore();
      await run?.cleanup();
    } finally {
      owner.restore();
    }
  }
});

test("a native stage's deletion whose worker's end is confirmed after its app's disposal is never attempted (#5612 item 90)", async () => {
  const owner = manualReconciler(),
    lines = hostLines();
  let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
  try {
    run = await nativeMaintenanceCommand("exit");
    expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
      message: run.refusal.message,
      unconfirmed: true,
    });
    const sink = stageSink(run.native.manager);
    const counts = failingDeletions(run.native, () => undefined);
    owner.reconciler.stop(run.native.manager);
    await run.seam.answer();
    expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
    await until(
      () => owner.logged().some((line) => line.includes("after its owner was disposed")),
      "the handover after disposal",
    );
    await owner.retry();
    expect(
      { ...run.retained(), owned: owner.reconciler.held, deletions: counts.deletions() },
      "DELETION_HANDED_OVER_AFTER_DISPOSAL_IS_NEVER_ATTEMPTED",
    ).toEqual({
      stages: 1,
      checkpoints: 1,
      reservations: 1,
      staging: true,
      owned: 0,
      deletions: 0,
    });
    expect(lines.stage(), "NOTHING_RECORDED_FOR_A_DELETION_NEVER_ATTEMPTED").toEqual([]);
    expect(sink.notices(), "NOTHING_HANDED_TO_THE_SINK_FOR_A_DELETION_NEVER_ATTEMPTED").toEqual([]);
  } finally {
    try {
      lines.restore();
      await run?.cleanup();
    } finally {
      owner.restore();
    }
  }
});

/**
 * #5612 item 90 (part L1's review F2): a cause is recorded once, but only
 * once a record of it was written. A write that fails leaves the cause
 * unrecorded, so its next failure writes it; the recovery follows.
 */
test("a native stage's failed deletion whose record could not be written is recorded at its next failure, not suppressed for good (#5612 item 90)", async () => {
  const owner = manualReconciler(),
    lines = hostLines({ refuseFirst: true });
  let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
  try {
    run = await nativeMaintenanceCommand("exit");
    expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
      message: run.refusal.message,
      unconfirmed: true,
    });
    const counts = failingDeletions(run.native, (attempt) =>
      attempt <= 2 ? unavailable() : undefined,
    );
    await run.seam.answer();
    expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
    await until(owner.settled, "the stage's first deletion").catch(() => {});
    expect(
      { deletions: counts.deletions(), lines: lines.stage() },
      "REFUSED_WRITE_RECORDS_NOTHING_CONTROL",
    ).toEqual({ deletions: 1, lines: [] });
    await owner.retry();
    expect(
      lines.stage().map(({ state, errorClass, errorCode }) => ({ state, errorClass, errorCode })),
      "UNWRITTEN_CAUSE_RECORDED_AT_ITS_NEXT_FAILURE",
    ).toEqual([
      { state: "retrying", errorClass: "NativeBrainManagerError", errorCode: "unavailable" },
    ]);
    await owner.retry();
    expect(
      {
        ...run.retained(),
        deletions: counts.deletions(),
        states: lines.stage().map(({ state }) => state),
      },
      "RECOVERY_RECORDED_AFTER_THE_WRITTEN_CAUSE",
    ).toEqual({
      stages: 0,
      checkpoints: 0,
      reservations: 0,
      staging: false,
      deletions: 3,
      states: ["retrying", "resolved"],
    });
  } finally {
    try {
      lines.restore();
      await run?.cleanup();
    } finally {
      owner.restore();
    }
  }
});

/**
 * #5612 item 90, its durable-cause half (part P2): the app that owns a native
 * stage's manager sets where that stage's retained deletion is recorded for
 * its owner. Each record the host's log line gets, the sink gets too, with
 * the stage's checkpoint: each distinct cause of a failure once, by its class
 * and code only, and the deletion that succeeds after one once. The log line
 * stays. A manager's sink is set once.
 */
test("a native stage's retained deletion hands each distinct cause and its recovery to the sink its manager's app set, with its checkpoint and never the failure's message, and keeps its host log line (#5612 item 90)", async () => {
  const owner = manualReconciler(),
    lines = hostLines();
  let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
  try {
    run = await nativeMaintenanceCommand("exit");
    expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
      message: run.refusal.message,
      unconfirmed: true,
    });
    const sink = stageSink(run.native.manager);
    expect(
      () => setNativeStageDeletionSink(run!.native.manager, () => {}),
      "A_MANAGERS_SINK_IS_SET_ONCE",
    ).toThrow("Native stage deletion sink already initialized");
    const staged = run.stagingBytes(),
      checkpointId = basename(run.native.view.root);
    const counts = failingDeletions(run.native, (attempt) =>
      attempt <= 2 ? unavailable() : attempt === 3 ? strangeFailure() : undefined,
    );
    await run.seam.answer();
    expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
    await until(owner.settled, "the stage's first deletion").catch(() => {});
    expect(sink.notices() as unknown, "FAILED_DELETION_HANDED_TO_ITS_MANAGERS_SINK").toEqual([
      {
        state: "retrying",
        stage: run.stageId,
        checkpointId,
        attempt: 1,
        at: expect.any(Number),
        durationMs: expect.any(Number),
        errorClass: "NativeBrainManagerError",
        errorCode: "unavailable",
        keeps: STAGE_KEEPS,
        outputStagingBytes: staged,
      },
    ]);
    for (const attempt of [2, 3, 4]) {
      await owner.retry();
      expect(counts.deletions(), `RETRY_${attempt}_RAN_CONTROL`).toBe(attempt);
    }
    expect(
      {
        ...run.retained(),
        handed: sink.notices().map(({ state, attempt, errorClass, errorCode }) => ({
          state,
          attempt,
          errorClass,
          errorCode,
        })),
      },
      "EACH_DISTINCT_CAUSE_AND_THE_RECOVERY_HANDED_OVER_ONCE",
    ).toEqual({
      stages: 0,
      checkpoints: 0,
      reservations: 0,
      staging: false,
      handed: [
        {
          state: "retrying",
          attempt: 1,
          errorClass: "NativeBrainManagerError",
          errorCode: "unavailable",
        },
        { state: "retrying", attempt: 3, errorClass: "unknown", errorCode: undefined },
        { state: "resolved", attempt: 4, errorClass: undefined, errorCode: undefined },
      ],
    });
    expect(
      JSON.stringify(sink.notices()).includes(BRAIN_PLACE),
      "SINK_NEVER_GETS_THE_FAILURES_MESSAGE",
    ).toBe(false);
    expect(
      lines.stage().map(({ state }) => state),
      "HOST_LOG_LINE_KEPT_BESIDE_THE_SINK",
    ).toEqual(["retrying", "retrying", "resolved"]);
  } finally {
    try {
      lines.restore();
      await run?.cleanup();
    } finally {
      owner.restore();
    }
  }
});

/**
 * #5612 item 90 (part P2): a sink's write that fails, at once or later,
 * never breaks the retries or the deletion. Each refused write is one host
 * line, by the stage and the refusal's class and code only, and the cause it
 * carried is handed over again at its next failure, as a log line that could
 * not be written is.
 */
test("a sink that refuses a native stage's record never holds up its retries: each refused write is logged once on the host and its cause is handed over again at its next failure (#5612 item 90)", async () => {
  const owner = manualReconciler(),
    lines = hostLines();
  let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
  try {
    run = await nativeMaintenanceCommand("exit");
    expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
      message: run.refusal.message,
      unconfirmed: true,
    });
    const sink = stageSink(run.native.manager, (call) =>
      call === 1 ? "throws" : call === 2 ? "rejects" : undefined,
    );
    const counts = failingDeletions(run.native, (attempt) =>
      attempt <= 3 ? unavailable() : undefined,
    );
    await run.seam.answer();
    expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
    await until(owner.settled, "the stage's first deletion").catch(() => {});
    for (const attempt of [2, 3, 4]) {
      await owner.retry();
      expect(counts.deletions(), `RETRY_${attempt}_RAN_CONTROL`).toBe(attempt);
    }
    const unrecorded = () =>
      lines.stage().filter(({ kind }) => kind === "worker_cleanup_unrecorded");
    await until(() => unrecorded().length >= 2, "the refused writes' host lines").catch(() => {});
    expect(
      {
        ...run.retained(),
        handed: sink.notices().map(({ state, attempt }) => ({ state, attempt })),
      },
      "REFUSED_WRITES_NEITHER_STOP_THE_RETRIES_NOR_SUPPRESS_THE_CAUSE",
    ).toEqual({
      stages: 0,
      checkpoints: 0,
      reservations: 0,
      staging: false,
      handed: [
        { state: "retrying", attempt: 1 },
        { state: "retrying", attempt: 2 },
        { state: "retrying", attempt: 3 },
        { state: "resolved", attempt: 4 },
      ],
    });
    expect(unrecorded(), "EACH_REFUSED_WRITE_LOGGED_ONCE_ON_THE_HOST").toEqual([
      {
        kind: "worker_cleanup_unrecorded",
        site: "native_stage",
        stage: run.stageId,
        state: "retrying",
        errorClass: "Error",
      },
      {
        kind: "worker_cleanup_unrecorded",
        site: "native_stage",
        stage: run.stageId,
        state: "retrying",
        errorClass: "Error",
        errorCode: "ENOSPC",
      },
    ]);
    expect(lines.raw().includes(BRAIN_PLACE), "REFUSAL_LINE_NEVER_CARRIES_ITS_MESSAGE").toBe(false);
    expect(
      lines
        .stage()
        .filter(({ kind }) => kind === "worker_cleanup")
        .map(({ state }) => state),
      "HOST_LOG_LINE_UNAFFECTED_BY_THE_SINK",
    ).toEqual(["retrying", "resolved"]);
  } finally {
    try {
      lines.restore();
      await run?.cleanup();
    } finally {
      owner.restore();
    }
  }
});

/**
 * #5612 item 90 (the P2 review's F2): a failure whose write the sink refused
 * was still handed over, and part of it can have landed (its receipt, say,
 * without `lastFailure`), so the deletion that succeeds after it is handed
 * over too, and that failure's durable record never stands without its
 * recovery.
 */
test("the deletion that succeeds after a failure whose write the sink refused is still handed to the sink (#5612 item 90)", async () => {
  const owner = manualReconciler(),
    lines = hostLines();
  let run: Awaited<ReturnType<typeof nativeMaintenanceCommand>> | undefined;
  try {
    run = await nativeMaintenanceCommand("exit");
    expect(await ask(run.stage, "cleanup"), "UNKNOWN_END_REFUSES_DELETION_CONTROL").toEqual({
      message: run.refusal.message,
      unconfirmed: true,
    });
    const sink = stageSink(run.native.manager, (call) => (call === 1 ? "rejects" : undefined));
    const counts = failingDeletions(run.native, (attempt) =>
      attempt === 1 ? unavailable() : undefined,
    );
    await run.seam.answer();
    expect(await settle(run.refusal.close!()), "CONFIRMING_RETRY_CONTROL").toBeUndefined();
    await until(owner.settled, "the stage's first deletion").catch(() => {});
    await until(
      () => lines.stage().some(({ kind }) => kind === "worker_cleanup_unrecorded"),
      "the refused write's host line",
    ).catch(() => {});
    expect(
      lines.stage().filter(({ kind }) => kind === "worker_cleanup_unrecorded").length,
      "THE_FAILURES_WRITE_WAS_REFUSED_CONTROL",
    ).toBe(1);
    await owner.retry();
    expect(counts.deletions(), "RETRY_RAN_CONTROL").toBe(2);
    expect(
      {
        ...run.retained(),
        handed: sink.notices().map(({ state, attempt }) => ({ state, attempt })),
      },
      "RECOVERY_HANDED_OVER_AFTER_A_REFUSED_FAILURE_WRITE",
    ).toEqual({
      stages: 0,
      checkpoints: 0,
      reservations: 0,
      staging: false,
      handed: [
        { state: "retrying", attempt: 1 },
        { state: "resolved", attempt: 2 },
      ],
    });
  } finally {
    try {
      lines.restore();
      await run?.cleanup();
    } finally {
      owner.restore();
    }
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
