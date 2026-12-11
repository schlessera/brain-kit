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
 * releasing the live view's hold and the launch's startup view. The
 * reconciler's retries run by hand.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import * as internal from "@schlessera/brain-host-runtime/internal";
import type { WorkerLaunch, WorkerStartupView } from "@schlessera/brain-host-runtime/internal";
import { WorkerIdentityCleanupError } from "../../host-runtime/src/server/worker-identity";
import {
  holdLiveViewBarriers,
  liveViewBarrierLapsed,
} from "../../host-runtime/src/server/worker-private-homes";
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
      await Bun.sleep(0);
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
