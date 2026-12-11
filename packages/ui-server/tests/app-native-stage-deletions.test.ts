/**
 * #5612 item 90 (part L1's review F1): a native stage's retried deletion is an
 * entry in the process's cleanup reconciler, retained for the native manager
 * of the app whose stage it is (`retainDeletion`,
 * `packages/host-runtime/src/server/worker-native-output.ts`). Two apps run
 * in one process, as an embedder's would: disposing one stops its own
 * entries, a pending retry and a close in flight alike, and leaves the other
 * app's entry retrying until it confirms. `live-view-barrier-hold.test.ts`
 * proves a real native stage's entry is keyed by its manager and fenced.
 */
import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as internal from "@schlessera/brain-host-runtime/internal";
import { until } from "../../../tests/helpers/until";
import { createApp } from "../src/app.js";
import * as leases from "../src/brain/native-brain-leases.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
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
