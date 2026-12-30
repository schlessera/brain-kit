import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveNativeBrainRequests } from "../packages/host-runtime/src/server/native-brain-manager";
import { createNativeBrainManagerClient } from "../packages/host-runtime/src/server/native-brain-manager-client";
import { samplePool } from "../scripts/native-proof/pool-sampling";
import { until } from "./helpers/until";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

/**
 * The real socket server and client over a manager double that, like the real
 * one, runs one operation at a time. Each status takes three sampling intervals.
 */
function pool() {
  const root = mkdtempSync(join(tmpdir(), "pool-sampling-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let lock = Promise.resolve(),
    waiting = 0;
  const seen = { statuses: 0, mostStatusesWaiting: 0, aheadOfWork: [] as number[] };
  const server = serveNativeBrainRequests(join(root, "pool.sock"), {
    async run(request) {
      const status = request.operation === "poolStatus";
      if (status) seen.mostStatusesWaiting = Math.max(seen.mostStatusesWaiting, ++waiting);
      else seen.aheadOfWork.push(waiting);
      const before = lock;
      let release!: () => void;
      lock = new Promise((done) => (release = done));
      await before;
      try {
        if (!status) return Response.json({ records: [], next: null });
        await Bun.sleep(150);
        seen.statuses++;
        waiting--;
        return Response.json({
          accounting: { chargedBytes: seen.statuses, pendingBytes: 10 * seen.statuses },
        });
      } finally {
        release();
      }
    },
  });
  cleanups.push(() => server.stop(true));
  return { seen, client: createNativeBrainManagerClient({ socketPath: join(root, "pool.sock") }) };
}

test("a pool slower than the sampling interval never queues readings ahead of the work", async () => {
  const { seen, client } = pool();
  const { value, peak } = await samplePool(
    () => client.poolStatus(),
    async () => {
      for (let step = 1; step <= 4; step++) {
        await until(() => seen.statuses >= step, `reading ${step}`);
        await client.listPoolRecovery();
      }
      return "Argos waits";
    },
  );
  expect(value).toBe("Argos waits");
  expect(seen.mostStatusesWaiting, "POOL_SAMPLER_READINGS_OVERLAP").toBe(1);
  expect(Math.max(...seen.aheadOfWork), "POOL_SAMPLER_DELAYS_WORK").toBeLessThanOrEqual(1);
  // The last reading is awaited, so the peak covers every one that was answered.
  expect(peak).toEqual({ chargedBytes: seen.statuses, pendingBytes: 10 * seen.statuses });
});

test("a refused reading is skipped, and failing work still ends the sampling", async () => {
  let reads = 0,
    failure: unknown;
  try {
    await samplePool(
      async () => {
        if (reads++ === 0) throw Error("The pool is busy.");
        return { accounting: null };
      },
      async () => {
        await until(() => reads > 1, "a reading after the refused one");
        throw Error("The refresh failed.");
      },
      1,
    );
  } catch (error) {
    failure = error;
  }
  expect(String(failure)).toContain("The refresh failed.");
  const ended = reads;
  await Bun.sleep(20);
  expect(reads, "POOL_SAMPLER_OUTLIVES_WORK").toBe(ended);
});
