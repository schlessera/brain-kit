/**
 * #5612 items 70 and 71: the private index build and a turn data tree's runs
 * launch a worker that no handle holds. Where the launcher cannot confirm
 * that worker's end, at its launch or at its exit, its refusal brings the
 * launcher's own retryable close, and the launch site hands it to the
 * process's cleanup reconciler: nothing else would retry it. Until that
 * close confirms, the launch's view reference and its live view's hold stay;
 * the confirming retry releases both.
 *
 * The launcher is replaced at its seam by one whose refusal brings a close
 * shaped like the launcher's: refused once, then confirmed, and only then
 * releasing the live view's hold and the launch's startup view. The same
 * sites then run the real launcher at its identity seam, so the launcher's
 * own hold and release order is what they observe (#5612 item 82). The
 * reconciler's retries run by hand.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import * as internal from "@schlessera/brain-host-runtime/internal";
import type { WorkerLaunch, WorkerStartupView } from "@schlessera/brain-host-runtime/internal";
import { WorkerIdentityCleanupError } from "../../host-runtime/src/server/worker-identity";
import {
  holdLiveViewBarriers,
  liveViewBarrierLapsed,
  registerWorkerPrivateHomes,
} from "../../host-runtime/src/server/worker-private-homes";
import { identitySeam } from "../../host-runtime/tests/helpers/identity-seam";
import { until } from "../../../tests/helpers/until";
import { buildPrivateIndex } from "../src/brain/private-index";
import { createTurnDataTree } from "../src/brain/turn-data-tree";

const ROOT = resolve(import.meta.dir, "../../..");
const HOME = "/odysseus/ithaca/harbour/google-home";
/** `NFS_SUPER_MAGIC`: no filesystem credited, so a held reliance on `HOME` always reads as lapsed. */
const NOTHING_CREDITED = { statfs: () => ({ type: 0x6969 }) };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A brain whose startup view counts its references, and a reconciler whose retries the test runs. */
function fixture() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = mkdtempSync(join(ROOT, "tmp/unheld-worker-cleanup-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const brain = join(root, "brain");
  mkdirSync(join(brain, "notes"), { recursive: true });
  writeFileSync(join(brain, "notes", "ithaca.md"), "# Ithaca\n\nThe harbour at dawn.\n");
  let references = 1;
  const storage = {
    root: brain,
    retain() {
      references++;
    },
    release() {
      references--;
    },
  };
  const view = { brain, root: brain, storage, cleanup() {} } as unknown as WorkerStartupView;
  const retries: Array<() => void> = [];
  const reconciler = internal.createCleanupReconciler({
    schedule: (run) => {
      retries.push(run);
      return () => {};
    },
    log() {},
  });
  cleanups.push(() => {
    reconciler.close();
  });
  const owner = spyOn(internal, "processCleanupReconciler").mockReturnValue(reconciler);
  cleanups.push(() => owner.mockRestore());
  // The host's recorder writes each of the entry's notices as one diagnostic line (#5612 G1 review F4).
  const lines: string[] = [];
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  });
  cleanups.push(() => stderr.mockRestore());
  return {
    brain,
    view,
    reconciler,
    /** The site's own references to the view, beyond the caller's. */
    references: () => references - 1,
    /** The retained cleanup's notices, as the host's recorder wrote them. */
    notices: () =>
      lines
        .flatMap((line) => line.split("\n"))
        .filter((line) => line.includes('"worker_cleanup"'))
        .map((line) => {
          const { site, label, keeps, state } = JSON.parse(line) as Record<string, unknown>;
          return { site, label, keeps, state };
        }),
    /** Whether a live view still holds what it relied on to keep the identity from `HOME`. */
    held: () => liveViewBarrierLapsed(HOME, NOTHING_CREDITED),
    retry: async () => {
      for (const run of retries.splice(0)) run();
      // A retry has settled once the reconciler schedules the next one or lets its entry go.
      await until(() => retries.length > 0 || reconciler.held === 0, "the reconciler's retry");
    },
  };
}

/**
 * The launcher at its seam: a launch that holds a live view's barrier and the
 * caller's startup view, and whose refusal, at `at`, brings a close refused
 * once and confirmed the next time, releasing both only then.
 */
function unconfirmedLauncher(at: "launch" | "exit") {
  let closes = 0;
  const refusal = (input: WorkerLaunch) => {
    const release = holdLiveViewBarriers([
      { home: HOME, root: "/", below: HOME.slice(1), barrier: "/odysseus", chain: [] },
    ]);
    cleanups.push(release);
    return new WorkerIdentityCleanupError(
      "worker_identity_cleanup_unconfirmed: Ithaca's supervisor did not answer",
      async () => {
        if (++closes === 1)
          throw new WorkerIdentityCleanupError(
            "worker_identity_cleanup_unconfirmed: Ithaca's supervisor still did not answer",
          );
        release();
        await input.startupView!.cleanup();
      },
    );
  };
  const launch = spyOn(internal, "launchAgentWorkerAsync").mockImplementation((async (
    input: WorkerLaunch,
  ) => {
    if (at === "launch") throw refusal(input);
    const stdout = new PassThrough(),
      stderr = new PassThrough();
    stdout.end();
    stderr.end();
    const exited = Promise.reject(refusal(input));
    exited.catch(() => {});
    return {
      stdin: new PassThrough(),
      stdout,
      stderr,
      pid: process.pid,
      exited,
      released: async () => {},
      kill() {},
    };
  }) as unknown as typeof internal.launchAgentWorkerAsync);
  cleanups.push(() => launch.mockRestore());
  return { closes: () => closes };
}

/** What a site keeps through a refused retry, and what the confirming retry releases. */
async function observeRetries(
  f: ReturnType<typeof fixture>,
  launcher: ReturnType<typeof unconfirmedLauncher>,
) {
  const refused = {
    handed: f.reconciler.held,
    held: f.held(),
    references: f.references(),
  };
  await f.retry();
  const retriedOnce = {
    closes: launcher.closes(),
    handed: f.reconciler.held,
    held: f.held(),
    references: f.references(),
  };
  await f.retry();
  const confirmed = {
    closes: launcher.closes(),
    handed: f.reconciler.held,
    held: f.held(),
    references: f.references(),
  };
  return { refused, retriedOnce, confirmed };
}

const KEPT = { handed: 1, held: true, references: 1 };
const RETRIED_ONCE = { closes: 1, ...KEPT };
const RELEASED = { closes: 2, handed: 0, held: false, references: 0 };
/** What the site's entry names to the host's recorder: the retry it began, then the one that confirmed. */
const recorded = (site: string, label: string) =>
  ["retrying", "resolved"].map((state) => ({
    site,
    label,
    keeps: ["broker", "live_view_hold", "startup_view"],
    state,
  }));

for (const at of ["launch", "exit"] as const) {
  test(`a private index build hands an unconfirmed ${at} refusal's close to the reconciler, and keeps its view and hold until that close confirms (#5612 item 70)`, async () => {
    const f = fixture();
    const launcher = unconfirmedLauncher(at);
    const outcome = await buildPrivateIndex({
      brainPath: f.brain,
      startupView: f.view,
      folders: [],
      index: join(f.brain, "..", "index"),
      maskPaths: [],
      signal: new AbortController().signal,
      command: ["/bin/true"],
    }).then(
      (answer) => ({ answer }),
      (error: unknown) => ({ error: (error as Error).message }),
    );
    expect(outcome, "PRIVATE_INDEX_REFUSAL_CONTROL").toEqual(
      at === "launch"
        ? {
            answer: {
              ok: false,
              detail: "worker_identity_cleanup_unconfirmed: Ithaca's supervisor did not answer",
            },
          }
        : { error: "worker_identity_cleanup_unconfirmed: Ithaca's supervisor did not answer" },
    );
    const seen = await observeRetries(f, launcher);
    expect(seen.refused, "PRIVATE_INDEX_HANDS_ITS_UNCONFIRMED_CLEANUP_TO_THE_RECONCILER").toEqual(
      KEPT,
    );
    expect(seen.retriedOnce, "PRIVATE_INDEX_REFUSED_RETRY_KEEPS_VIEW_AND_HOLD").toEqual(
      RETRIED_ONCE,
    );
    expect(seen.confirmed, "PRIVATE_INDEX_CONFIRMED_RETRY_RELEASES_VIEW_AND_HOLD").toEqual(
      RELEASED,
    );
    expect(f.notices(), "PRIVATE_INDEX_CLEANUP_NOTICES_REACH_THE_HOST_RECORDER").toEqual(
      recorded("masked_brain_cli", "brain index"),
    );
  });

  test(`a turn data tree's run hands an unconfirmed ${at} refusal's close to the reconciler, and keeps its view and hold until that close confirms (#5612 item 70)`, async () => {
    const f = fixture();
    const tree = await createTurnDataTree({
      brainPath: f.brain,
      view: f.view,
      maskPaths: [],
      mount: true,
    });
    cleanups.push(() => tree.close());
    const launcher = unconfirmedLauncher(at);
    const outcome = await tree.planAdd({ title: "Ithaca" }, new AbortController().signal).then(
      () => ({ planned: true }),
      (error: unknown) => ({ error: (error as Error).message }),
    );
    expect(outcome, "TURN_TREE_REFUSAL_CONTROL").toEqual({
      error: "worker_identity_cleanup_unconfirmed: Ithaca's supervisor did not answer",
    });
    const seen = await observeRetries(f, launcher);
    expect(seen.refused, "TURN_TREE_HANDS_ITS_UNCONFIRMED_CLEANUP_TO_THE_RECONCILER").toEqual(KEPT);
    expect(seen.retriedOnce, "TURN_TREE_REFUSED_RETRY_KEEPS_VIEW_AND_HOLD").toEqual(RETRIED_ONCE);
    expect(seen.confirmed, "TURN_TREE_CONFIRMED_RETRY_RELEASES_VIEW_AND_HOLD").toEqual(RELEASED);
    expect(f.notices(), "TURN_TREE_CLEANUP_NOTICES_REACH_THE_HOST_RECORDER").toEqual(
      recorded("turn_data_tree", "capture planning on the turn's tree"),
    );
  });
}

/**
 * The real launcher at its identity seam (#5612 item 82, part G1's review
 * Q6, T10), for a launch that relies on a configured home's barrier: the
 * brain's directory keeps the separate identity out of the home beside it,
 * so the launch lays no mask over the home and holds what it relies on. Its
 * supervisor refuses the setup (`launch`) or reports the worker's exit
 * (`exit`), and refuses the broker's close until `confirm()`. What the hold
 * showed just before the launch spawned and just after, while it waited for
 * the setup, is kept (`seen`, #5612 item 85): the hold is taken before the
 * sandbox exists, not only by the time the refusal is observed.
 */
function realLauncher(f: ReturnType<typeof fixture>, at: "launch" | "exit") {
  const root = dirname(f.brain),
    harbour = join(f.brain, ".ithaca-harbour"),
    home = join(harbour, "penelope-google-home");
  mkdirSync(harbour, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  // The private index build's own directories: its index outside the brain, the brain's index inside.
  mkdirSync(join(root, "index"));
  mkdirSync(join(f.brain, ".brain-index"));
  cleanups.push(
    registerWorkerPrivateHomes(f.brain, {
      homes: [{ path: home, name: "the Google home BRAIN_UI_GOOGLE_HOME names" }],
    }),
  );
  /** Whether the launch's live view still holds what it relied on to keep the identity from the home. */
  const held = () => liveViewBarrierLapsed(home, NOTHING_CREDITED);
  const seam = identitySeam(root, () => ({ exited: true, code: 0 }), {
    replies: { close: { ok: false } },
    closeOutput: true,
    observe: held,
    ...(at === "launch" ? { refuseSetup: true } : {}),
  });
  cleanups.push(() => seam.restore());
  return { held, seen: seam.seen, confirm: () => seam.answer() };
}

/** What a site keeps through a refused retry of the real launcher's close, and what the confirming retry releases. */
async function observeRealRetries(
  f: ReturnType<typeof fixture>,
  launcher: ReturnType<typeof realLauncher>,
) {
  const seen = () => ({
    handed: f.reconciler.held,
    held: launcher.held(),
    references: f.references(),
  });
  const refused = seen();
  await f.retry();
  const retriedOnce = seen();
  await launcher.confirm();
  await f.retry();
  return { refused, retriedOnce, confirmed: seen() };
}

const REAL_KEPT = { handed: 1, held: true, references: 1 };
/** Not held before the spawn, held once the sandbox exists, before any refusal. */
const HELD_FROM_THE_SPAWN = { beforeSpawn: false, afterSpawn: true };
const REAL_RELEASED = { handed: 0, held: false, references: 0 };

for (const at of ["launch", "exit"] as const) {
  test(`a private index build through the real launcher keeps its view and its live view's hold through an unconfirmed ${at} until the retry that confirms the close (#5612 item 82)`, async () => {
    const f = fixture();
    const launcher = realLauncher(f, at);
    const outcome = await buildPrivateIndex({
      brainPath: f.brain,
      startupView: f.view,
      folders: [],
      index: join(f.brain, "..", "index"),
      maskPaths: [],
      signal: new AbortController().signal,
      command: ["/bin/true"],
    }).then(
      (answer) => ({ unconfirmed: !answer.ok && answer.detail.includes("cleanup_unconfirmed") }),
      (error: unknown) => ({ unconfirmed: internal.workerCleanupUnconfirmed(error) }),
    );
    expect(outcome, "REAL_PRIVATE_INDEX_REFUSAL_CONTROL").toEqual({ unconfirmed: true });
    expect({ ...launcher.seen }, "REAL_PRIVATE_INDEX_HELD_ONCE_ITS_SANDBOX_EXISTS").toEqual(
      HELD_FROM_THE_SPAWN,
    );
    const seen = await observeRealRetries(f, launcher);
    expect(seen.refused, "REAL_PRIVATE_INDEX_UNCONFIRMED_END_KEEPS_VIEW_AND_HOLD").toEqual(
      REAL_KEPT,
    );
    expect(seen.retriedOnce, "REAL_PRIVATE_INDEX_REFUSED_RETRY_KEEPS_VIEW_AND_HOLD").toEqual(
      REAL_KEPT,
    );
    expect(seen.confirmed, "REAL_PRIVATE_INDEX_CONFIRMED_RETRY_RELEASES_VIEW_AND_HOLD").toEqual(
      REAL_RELEASED,
    );
  });

  test(`a turn data tree's run through the real launcher keeps its view and its live view's hold through an unconfirmed ${at} until the retry that confirms the close (#5612 item 82)`, async () => {
    const f = fixture();
    const tree = await createTurnDataTree({
      brainPath: f.brain,
      view: f.view,
      maskPaths: [],
      mount: true,
    });
    cleanups.push(() => tree.close());
    const launcher = realLauncher(f, at);
    const outcome = await tree.planAdd({ title: "Ithaca" }, new AbortController().signal).then(
      () => ({ unconfirmed: false }),
      (error: unknown) => ({ unconfirmed: internal.workerCleanupUnconfirmed(error) }),
    );
    expect(outcome, "REAL_TURN_TREE_REFUSAL_CONTROL").toEqual({ unconfirmed: true });
    expect({ ...launcher.seen }, "REAL_TURN_TREE_HELD_ONCE_ITS_SANDBOX_EXISTS").toEqual(
      HELD_FROM_THE_SPAWN,
    );
    const seen = await observeRealRetries(f, launcher);
    expect(seen.refused, "REAL_TURN_TREE_UNCONFIRMED_END_KEEPS_VIEW_AND_HOLD").toEqual(REAL_KEPT);
    expect(seen.retriedOnce, "REAL_TURN_TREE_REFUSED_RETRY_KEEPS_VIEW_AND_HOLD").toEqual(REAL_KEPT);
    expect(seen.confirmed, "REAL_TURN_TREE_CONFIRMED_RETRY_RELEASES_VIEW_AND_HOLD").toEqual(
      REAL_RELEASED,
    );
  });
}
