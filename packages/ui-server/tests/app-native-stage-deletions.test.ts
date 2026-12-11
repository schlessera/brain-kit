/**
 * #5612 item 90 (part L1's review F1): a native stage's retried deletion is an
 * entry in the process's cleanup reconciler, retained for the native manager
 * of the app whose stage it is (`retainDeletion`,
 * `packages/host-runtime/src/server/worker-native-output.ts`). Two apps run
 * in one process, as an embedder's would: disposing one stops its own
 * entries, a pending retry and a close in flight alike, and leaves the other
 * app's entry retrying until it confirms. `live-view-barrier-hold.test.ts`
 * proves a real native stage's entry is keyed by its manager and fenced.
 *
 * Its durable-cause half (part P2): the app records that entry's failures and
 * recovery where its owner reads them (`nativeStageDeletionRecorder`,
 * `packages/ui-server/src/brain/host-maintenance-receipts.ts`), through the
 * sink it sets for its native manager.
 */
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import * as internal from "@schlessera/brain-host-runtime/internal";
import { NativeBrainManagerError } from "@schlessera/brain-host-runtime/internal";
import type { ActivityRunDetail } from "@schlessera/brain-ui-sdk/protocol";
import * as reconcilers from "../../host-runtime/src/server/cleanup-reconciler.js";
import * as startupViews from "../../host-runtime/src/server/worker-startup-view.js";
import * as nativeOutputs from "../../host-runtime/src/server/worker-native-output.js";
import { until } from "../../../tests/helpers/until";
import { createApp } from "../src/app.js";
import * as leases from "../src/brain/native-brain-leases.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { createUiDb } from "../src/db/client.js";
import { createActivityStore } from "../src/activity/store.js";
import { nativeStageDeletionRecorder } from "../src/brain/host-maintenance-receipts.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";

function fixture(name: string) {
  const root = mkdtempSync(join(tmpdir(), `odysseus-${name}-stage-deletions-`)),
    brain = join(root, "brain");
  mkdirSync(brain);
  const native = createNativeAppFixture(brain);
  return {
    options: {
      config: {
        ...testServerConfig({ brain, db: join(root, "ui.sqlite") }),
        nativeBrain: native.nativeBrain,
      },
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
      observability: createRecordingObservability(),
    },
    async close() {
      try {
        await native.close();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

/** A stage deletion as its retained owner hands it over: it refuses `refusals` times, then confirms. */
function deletion(refusals: number) {
  let calls = 0,
    released = 0;
  const cleanup: internal.RetainedCleanup = {
    bytes: 0,
    turnTempBytes: 0,
    close: async () => {
      if (++calls <= refusals) throw new Error("Ithaca's stage store is busy");
    },
    release: () => {
      released++;
    },
  };
  return { cleanup, calls: () => calls, released: () => released };
}

test("disposing one of two apps in one process stops its native stages' retried deletions and leaves the other app's going (#5612 item 90)", async () => {
  const retries: Array<() => void> = [];
  const reconciler = internal.createCleanupReconciler({
    schedule: (run) => {
      retries.push(run);
      return () => {};
    },
    log() {},
  });
  const retry = async (done: () => boolean, what: string) => {
    for (const run of retries.splice(0)) run();
    await until(done, what);
  };
  const managers: object[] = [];
  const create = leases.createNativeBrainLeaseManager;
  const spies = [
    spyOn(internal, "processCleanupReconciler").mockReturnValue(reconciler),
    spyOn(leases, "createNativeBrainLeaseManager").mockImplementation(async (...args) => {
      const owner = await create(...args);
      // The app's native manager: every startup view, and so every stage, it acquires names it.
      managers.push(owner.client);
      return owner;
    }),
  ];
  const ithaca = fixture("ithaca"),
    sparta = fixture("sparta");
  let first: Awaited<ReturnType<typeof createApp>> | undefined,
    second: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    first = await createApp(ithaca.options);
    second = await createApp(sparta.options);
    expect(
      { managers: managers.length, distinct: managers[0] !== managers[1] },
      "EACH_APP_HAS_ITS_OWN_NATIVE_MANAGER_CONTROL",
    ).toEqual({ managers: 2, distinct: true });
    const [firstManager, secondManager] = managers as [object, object];
    // The first app's stages: one awaiting its retry, one whose deletion is in flight.
    const firstPending = deletion(Infinity);
    const reply = Promise.withResolvers<void>();
    let inFlight: AbortSignal | undefined,
      inFlightReleased = 0;
    reconciler.retain(firstPending.cleanup, undefined, { owner: firstManager });
    reconciler.retain(
      {
        bytes: 0,
        turnTempBytes: 0,
        close: (stopped) => {
          inFlight = stopped;
          return reply.promise;
        },
        release: () => {
          inFlightReleased++;
        },
      },
      undefined,
      { now: true, owner: firstManager },
    );
    // The second app's stage refuses once, then its deletion confirms.
    const secondPending = deletion(1);
    reconciler.retain(secondPending.cleanup, undefined, { owner: secondManager });
    expect(
      { held: reconciler.held, stopped: inFlight?.aborted },
      "BOTH_APPS_STAGE_DELETIONS_HELD_CONTROL",
    ).toEqual({ held: 3, stopped: false });
    await first.close();
    expect(
      { held: reconciler.held, stopped: inFlight?.aborted },
      "FIRST_APPS_DISPOSAL_STOPS_ITS_OWN_STAGE_DELETIONS",
    ).toEqual({ held: 1, stopped: true });
    reply.resolve();
    await retry(() => secondPending.calls() === 1 && retries.length > 0, "the second app's retry");
    await retry(() => secondPending.released() === 1, "the second app's confirmation");
    expect(
      {
        firstCalls: firstPending.calls(),
        firstReleased: firstPending.released(),
        inFlightReleased,
        secondCalls: secondPending.calls(),
        secondReleased: secondPending.released(),
        held: reconciler.held,
      },
      "DISPOSED_APPS_DELETIONS_STOP_AND_THE_OTHER_APPS_GOES_ON",
    ).toEqual({
      firstCalls: 0,
      firstReleased: 0,
      inFlightReleased: 0,
      secondCalls: 2,
      secondReleased: 1,
      held: 0,
    });
  } finally {
    try {
      await first?.close().catch(() => {});
      await second?.close().catch(() => {});
    } finally {
      for (const spy of spies) spy.mockRestore();
      reconciler.close();
      await ithaca.close();
      await sparta.close();
    }
  }
});

/** Where a manager's failure may name the brain: no record the owner reads may carry it. */
const BRAIN_PLACE = "/srv/ithaca/brain";
// The real acquisitions, taken before an app fixture stands in for them at turn admission.
const { prepareNativeWorkerStartupView } = startupViews;
const { prepareNativeWorkerOutput, bindPreparedWorkerOutputExit } = nativeOutputs;

/**
 * A real native stage on the app's own native manager, as a turn's prepared
 * output is: the copied fixture qualifies no stage, so the manager's
 * checkpoint and stage operations for this stage alone are answered by
 * copies, and its stage deletion fails as `fail` says for each attempt
 * (1-based). Every other call goes to the manager's own operation.
 */
async function stageOnTheAppsManager(
  manager: Record<string, unknown>,
  brainPath: string,
  fail: (attempt: number) => Error | undefined,
) {
  const brain = realpathSync(brainPath),
    root = dirname(brain);
  const own = {
    checkpoint: manager.checkpoint as (id: string, signal?: AbortSignal) => Promise<unknown>,
    release: manager.release as (id: string, signal?: AbortSignal) => Promise<unknown>,
    prepareStage: manager.prepareStage as (...args: unknown[]) => Promise<unknown>,
    releaseStage: manager.releaseStage as (id: string, signal?: AbortSignal) => Promise<unknown>,
  };
  const checkpoints = new Map<string, string>(),
    stages = new Set<string>();
  let deletions = 0;
  const start = readFileSync(`/proc/${process.pid}/stat`, "utf8")
    .replace(/^.*\) /s, "")
    .split(" ")[19]!;
  manager.checkpoint = async (id: string) => {
    const path = join(root, ".brain-native", "checkpoints", id);
    cpSync(brain, path, { recursive: true });
    checkpoints.set(id, path);
    return {
      id,
      path,
      uuid: "a".repeat(32),
      sourceUuid: "b".repeat(32),
      fsid: "11111111-1111-4111-8111-111111111790",
      rootId: "257",
      transaction: "1",
      readOnly: true as const,
    };
  };
  manager.release = async (id: string, signal?: AbortSignal) => {
    const path = checkpoints.get(id);
    if (!path) return own.release.call(manager, id, signal);
    rmSync(path, { recursive: true, force: true });
    return { id, state: "deleted" as const };
  };
  manager.prepareStage = async (id: string, checkpointId: string, allowanceBytes: number) => {
    const path = join(root, ".brain-native", "stages", id);
    cpSync(checkpoints.get(checkpointId)!, join(path, "merged"), { recursive: true });
    stages.add(id);
    const info = statSync(path, { bigint: true });
    return {
      id,
      path,
      checkpointId,
      checkpointUuid: "a".repeat(32),
      sourceUuid: "b".repeat(32),
      allowanceBytes,
      namespacePid: process.pid,
      namespaceStart: start,
      appUid: process.getuid!(),
      appGid: process.getgid!(),
      rootDevice: String(info.dev),
      rootInode: String(info.ino),
    };
  };
  manager.releaseStage = async (id: string, signal?: AbortSignal) => {
    if (!stages.has(id)) return own.releaseStage.call(manager, id, signal);
    const failure = fail(++deletions);
    if (failure) throw failure;
    rmSync(join(root, ".brain-native", "stages", id), { recursive: true, force: true });
    stages.delete(id);
    return { id, state: "deleted" as const };
  };
  const restore = () => Object.assign(manager, own);
  // The copies stand on a filesystem the host takes for the managed Btrfs volume.
  const actualStat = fs.statfsSync,
    stat = spyOn(fs, "statfsSync").mockImplementation(((...args: unknown[]) => {
      const value = Reflect.apply(actualStat, fs, args) as fs.StatsFs;
      return { ...value, type: 0x9123683e };
    }) as typeof fs.statfsSync);
  try {
    const view = await prepareNativeWorkerStartupView(brain, manager as never);
    const output = await prepareNativeWorkerOutput(brain, { startupView: view });
    await view.cleanup();
    return {
      output,
      stageId: [...stages][0]!,
      checkpointId: [...checkpoints.keys()][0]!,
      deletions: () => deletions,
      retained: () => ({
        stages: stages.size,
        checkpoints: readdirSync(join(root, ".brain-native", "checkpoints")).length,
      }),
      restore,
    };
  } catch (error) {
    restore();
    throw error;
  } finally {
    stat.mockRestore();
  }
}

/**
 * #5612 item 90, its durable-cause half (part P2): a native stage's retried
 * deletion reaches the owner as a startup checkpoint release does. Through
 * the app's own wiring, its failure becomes `journal.cleanup.lastFailure`,
 * which authenticated status reads as `journalCleanup.lastFailure`, and a
 * `native_stage_deletion` maintenance receipt in the stage's own Activity
 * run; the deletion that then succeeds is a second receipt, and leaves the
 * historical failure in place. Neither record carries the failure's message
 * or a path. The host's log line stays as well.
 */
test("a native stage's failed retained deletion and its recovery reach authenticated status and the stage's Activity run through the app's wiring (#5612 item 90)", async () => {
  const retries: Array<() => void> = [];
  const reconciler = internal.createCleanupReconciler({
    schedule: (run) => {
      retries.push(run);
      return () => {};
    },
    log() {},
  });
  const managers: Array<Record<string, unknown>> = [];
  const create = leases.createNativeBrainLeaseManager;
  const lines: string[] = [];
  const spies = [
    spyOn(reconcilers, "processCleanupReconciler").mockReturnValue(reconciler),
    spyOn(leases, "createNativeBrainLeaseManager").mockImplementation(async (...args) => {
      const owner = await create(...args);
      managers.push(owner.client as unknown as Record<string, unknown>);
      return owner;
    }),
  ];
  const ithaca = fixture("ithaca");
  let app: Awaited<ReturnType<typeof createApp>> | undefined,
    stage: Awaited<ReturnType<typeof stageOnTheAppsManager>> | undefined,
    stderr: ReturnType<typeof spyOn> | undefined;
  const status = async () =>
    (
      (await (await app!.fetch(new Request("http://localhost/api/status"))).json()) as {
        journalCleanup: { lastFailure: Record<string, unknown> | null };
      }
    ).journalCleanup.lastFailure;
  /** What the write worker has committed, read without waiting on a route. */
  const committed = (sql: string, ...args: string[]) =>
    (app!.db.query(sql).get(...args) as { n: number }).n;
  const receipts = async (run: string) => {
    const response = await app!.fetch(
      new Request(`http://localhost/api/activity/runs/${encodeURIComponent(run)}`),
    );
    if (response.status !== 200) return [];
    const detail = (await response.json()) as ActivityRunDetail;
    return (detail.events ?? [])
      .filter((event) => event.eventType === "native_stage_deletion")
      .map((event) => event.payload as Record<string, unknown>);
  };
  try {
    app = await createApp(ithaca.options);
    // The journal's first idle pass is done before the manager answers for the stage.
    await app.wsHost.journal!.ready;
    await app.wsHost.journal!.idle();
    expect(await status(), "NO_CLEANUP_FAILURE_BEFORE_THE_STAGE_CONTROL").toBeNull();
    stage = await stageOnTheAppsManager(managers[0]!, ithaca.options.config.brainPath, (attempt) =>
      attempt === 1
        ? new NativeBrainManagerError(
            "unavailable",
            `Ithaca's stage store at ${BRAIN_PLACE} is busy`,
          )
        : undefined,
    );
    const { output, stageId, checkpointId } = stage;
    // The worker's end is unknown: the owner's deletion is refused, then handed over once it is confirmed.
    let confirmed = false;
    const end = Promise.withResolvers<void>(),
      exited = Promise.reject(
        Object.assign(new Error("Ithaca's worker end is unknown"), { cleanupUnconfirmed: true }),
      );
    exited.catch(() => {});
    bindPreparedWorkerOutputExit(output, exited, {
      confirmed: () => confirmed,
      whenConfirmed: end.promise,
    });
    expect(
      await output.cleanup().then(
        () => "deleted",
        () => "refused",
      ),
      "UNKNOWN_END_REFUSES_THE_DELETION_CONTROL",
    ).toBe("refused");
    stderr = spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    });
    confirmed = true;
    end.resolve();
    await until(
      () => stage!.deletions() === 1 && retries.length > 0,
      "the stage's first retained deletion",
    );
    await until(
      () =>
        committed(
          "SELECT count(*) AS n FROM settings WHERE key='journal.cleanup.lastFailure' AND value <> 'null'",
        ) > 0,
      "the recorded failure",
    ).catch(() => {});
    const failure = await status();
    expect(failure, "FAILED_STAGE_DELETION_REACHES_JOURNAL_CLEANUP_LAST_FAILURE").toEqual({
      kind: "native_stage_deletion_retry",
      scope: "native_stage",
      checkpointId,
      at: expect.any(Number),
      errorClass: "NativeBrainManagerError",
      cause: "NativeBrainManagerError unavailable",
      retrying: true,
      stage: stageId,
      errorCode: "unavailable",
      keeps: ["native_stage", "output_staging", "checkpoint_reference"],
      outputStagingBytes: expect.any(Number),
    });
    const run = `native-stage:${stageId}`;
    const recorded = () =>
      committed(
        "SELECT count(*) AS n FROM activity_events e JOIN activity_spans s ON s.span_id=e.span_id WHERE s.run_id=? AND e.event_type='native_stage_deletion'",
        run,
      );
    await until(() => recorded() === 1, "the failure's receipt").catch(() => {});
    expect(
      (await receipts(run)).map(({ outcome, stage: named, errorClass, errorCode }) => ({
        outcome,
        named,
        errorClass,
        errorCode,
      })),
      "FAILED_STAGE_DELETION_IS_A_MAINTENANCE_RECEIPT_IN_THE_STAGES_RUN",
    ).toEqual([
      {
        outcome: "retry",
        named: stageId,
        errorClass: "NativeBrainManagerError",
        errorCode: "unavailable",
      },
    ]);
    // The reconciler's retry deletes the stage.
    for (const retry of retries.splice(0)) retry();
    await until(() => reconciler.held === 0, "the retried deletion");
    await until(() => recorded() === 2, "the recovery's receipt").catch(() => {});
    expect(
      {
        ...stage.retained(),
        deletions: stage.deletions(),
        outcomes: (await receipts(run)).map(({ outcome }) => outcome),
      },
      "RECOVERY_IS_A_SECOND_RECEIPT",
    ).toEqual({ stages: 0, checkpoints: 0, deletions: 2, outcomes: ["retry", "deleted"] });
    expect(await status(), "RECOVERY_LEAVES_THE_HISTORICAL_FAILURE").toEqual(failure);
    expect(
      JSON.stringify({ failure, receipts: await receipts(run) }).includes(BRAIN_PLACE),
      "OWNER_RECORDS_NEVER_CARRY_THE_FAILURES_MESSAGE",
    ).toBe(false);
    expect(
      lines
        .join("")
        .split("\n")
        .filter((line) => line.includes('"native_stage"'))
        .map((line) => (JSON.parse(line) as { state: string }).state),
      "THE_HOST_LOG_LINE_STAYS",
    ).toEqual(["retrying", "resolved"]);
  } finally {
    try {
      stderr?.mockRestore();
      stage?.restore();
      await app?.close().catch(() => {});
    } finally {
      for (const spy of spies) spy.mockRestore();
      reconciler.close();
      await ithaca.close();
    }
  }
});

/**
 * #5612 item 90 (part P2): the app's record of a stage's failure is two
 * writes, its receipt and `journal.cleanup.lastFailure`. If either fails, the
 * record rejects, so the host logs the refusal and hands the cause over again
 * at its next failure; the write that did land stays, and that hand-over
 * writes only what did not land (the P2 review's F1), so a settings write
 * that keeps failing never adds a receipt per retry.
 */
test("a native stage's failure record whose settings write fails rejects, keeping the receipt that landed, and its cause handed over again writes only what did not land (#5612 item 90)", async () => {
  const db = createUiDb(":memory:"),
    store = createActivityStore(db);
  const notice = {
    state: "retrying" as const,
    stage: "a7e1c0de-0d15-4e05-9a1e-17ac0ffee000",
    checkpointId: "b7e1c0de-0d15-4e05-9a1e-17ac0ffee000",
    attempt: 1,
    at: Date.UTC(2026, 6, 12),
    durationMs: 3,
    errorClass: "NativeBrainManagerError",
    errorCode: "unavailable",
    keeps: ["native_stage", "output_staging", "checkpoint_reference"] as const,
    outputStagingBytes: 1024,
  };
  const settings: Array<[string, unknown]> = [];
  let settingsFull = true;
  const record = nativeStageDeletionRecorder(store, {
    setSetting: (key, value) => {
      if (settingsFull) return Promise.reject(new Error("Ithaca's ledger is full"));
      settings.push([key, value]);
      return Promise.resolve();
    },
  });
  const outcome = (attempt: number, state: "retrying" | "resolved" = "retrying") =>
    record(
      state === "resolved"
        ? {
            state,
            stage: notice.stage,
            checkpointId: notice.checkpointId,
            attempt,
            at: notice.at + attempt,
            durationMs: notice.durationMs,
            keeps: notice.keeps,
            outputStagingBytes: notice.outputStagingBytes,
          }
        : { ...notice, attempt, at: notice.at + attempt },
    ).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
  const receipts = () =>
    store.snapshotRun(`native-stage:${notice.stage}`)?.events.map(({ eventType, payload }) => ({
      eventType,
      attempt: (payload as { attempt: number }).attempt,
      outcome: (payload as { outcome: string }).outcome,
    }));
  try {
    expect(await outcome(1), "A_FAILED_SETTINGS_WRITE_REJECTS_THE_RECORD").toBe(
      "Ithaca's ledger is full",
    );
    expect(receipts(), "THE_RECEIPT_THAT_LANDED_STAYS").toEqual([
      { eventType: "native_stage_deletion", attempt: 1, outcome: "retry" },
    ]);
    expect(await outcome(2), "A_SETTINGS_WRITE_THAT_KEEPS_FAILING_KEEPS_REJECTING").toBe(
      "Ithaca's ledger is full",
    );
    settingsFull = false;
    expect(await outcome(3), "A_RESENT_CAUSE_WHOSE_WRITES_ALL_LANDED_RESOLVES").toBeUndefined();
    expect(receipts(), "A_RESENT_CAUSE_NEVER_REPEATS_THE_RECEIPT_THAT_LANDED").toEqual([
      { eventType: "native_stage_deletion", attempt: 1, outcome: "retry" },
    ]);
    expect(
      settings.map(([key, value]) => [key, (value as { at: number }).at]),
      "A_RESENT_CAUSE_WRITES_THE_FAILURE_THAT_DID_NOT_LAND",
    ).toEqual([["journal.cleanup.lastFailure", notice.at + 3]]);
    expect(await outcome(4, "resolved"), "THE_RECOVERY_RECORDS").toBeUndefined();
    expect(receipts(), "THE_RECOVERY_IS_ITS_OWN_RECEIPT").toEqual([
      { eventType: "native_stage_deletion", attempt: 1, outcome: "retry" },
      { eventType: "native_stage_deletion", attempt: 4, outcome: "deleted" },
    ]);
    expect(settings.length, "A_RECOVERY_NEVER_WRITES_LAST_FAILURE").toBe(1);
  } finally {
    db.close();
  }
});
