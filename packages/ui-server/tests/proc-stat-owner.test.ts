/**
 * The three ui-server readers of `/proc/<pid>/stat` read it through the host
 * runtime's one owner (`readProcStat`, `packages/host-runtime/src/server/proc-identity.ts`,
 * #5068): the writer gate's `processStart`, shared scans' `alive`, and the
 * storage reader child's parent guard. Each test fails when its site parses
 * the line itself again.
 */
import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { storageProcess, storageReaderSource } from "../src/storage/process.js";
import { processStart } from "../src/brain/process-identity.js";

const OWNER = "@schlessera/brain-host-runtime/internal/proc-identity";

/**
 * Runs `body` in a child whose owner answers every read with the child's own
 * real stat changed by `change`, so a site that reads the owner sees the
 * change and one that parses `/proc` itself does not. `real` in `body` is the
 * child's unchanged stat. The module mock stays in the child.
 */
function withOwnerAnswering(change: Record<string, string>, body: string) {
  const program = `
    import { mock } from "bun:test";
    import * as owner from ${JSON.stringify(OWNER)};
    const calls = [];
    const real = owner.readProcStat(process.pid);
    mock.module(${JSON.stringify(OWNER)}, () => ({
      ...owner,
      readProcStat(pid, task) { calls.push(pid); return { ...real, ...${JSON.stringify(change)} }; },
    }));
    ${body}`;
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      resolve(import.meta.dir, "../../../scripts/test-network-child-preload.ts"),
      "-e",
      program,
    ],
    { cwd: import.meta.dir, env: { PATH: "/usr/bin:/bin" }, timeout: watchdogMs(30_000) },
  );
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  return JSON.parse(child.stdout.toString());
}

test("the writer gate's processStart reads the start time through the owner", () => {
  const receipt = withOwnerAnswering(
    { start: "4242424242" },
    `const { processStart } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/brain/process-identity.ts"))});
     console.log(JSON.stringify({ start: processStart(process.pid), calls }));`,
  );
  expect(receipt.start, "PROCESS_START_READS_THE_OWNER").toBe("4242424242");
  expect(receipt.calls.length).toBeGreaterThan(0);
});

test("a shared scan's alive reads a zombie's state through the owner", () => {
  const receipt = withOwnerAnswering(
    { state: "Z" },
    `const { alive } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/storage/shared-scan-writes.ts"))});
     console.log(JSON.stringify({ alive: alive({ pid: process.pid, start: real.start }), calls }));`,
  );
  // The child itself is running under its real start time; only the owner's answer says it is a zombie.
  expect(receipt.alive, "SHARED_SCAN_ALIVE_READS_THE_OWNER").toBe(false);
});

test("the storage reader child's guard imports the verified owner and parses no stat line itself", () => {
  const source = storageReaderSource("");
  const owner = realpathSync(fileURLToPath(import.meta.resolve(OWNER)));
  expect(source, "STORAGE_GUARD_IMPORTS_THE_OWNER").toContain(
    `import {readProcStat as storageReadParent} from ${JSON.stringify(owner)};`,
  );
  expect(source, "STORAGE_GUARD_HAS_NO_STAT_PARSE").not.toContain("/stat");
  expect(source).not.toContain('lastIndexOf(")")');
});

test("the storage reader child runs with the owner while its parent is the one it was started by", async () => {
  const answer = await storageProcess(
    [
      process.execPath,
      "--config=/dev/null",
      "--no-env-file",
      "-e",
      storageReaderSource("console.log(JSON.stringify({ guarded: true }));"),
    ],
    { signal: AbortSignal.timeout(watchdogMs(30_000)) },
  );
  expect(answer, "STORAGE_CHILD_LOADS_THE_OWNER").toEqual({ guarded: true });
});

test("the storage reader child is killed when its parent's start time no longer matches", async () => {
  const start = processStart(process.pid);
  expect(start).not.toBeNull();
  // The same guard, told its parent started at another time: a recycled PID.
  const source = storageReaderSource(
    "await new Promise((done) => setTimeout(done, 10_000));",
  ).replace(
    JSON.stringify({ pid: process.pid, start }),
    JSON.stringify({ pid: process.pid, start: "1" }),
  );
  expect(source).toContain('"start":"1"');
  const began = Date.now();
  const outcome = await storageProcess(
    [process.execPath, "--config=/dev/null", "--no-env-file", "-e", source],
    { signal: AbortSignal.timeout(watchdogMs(30_000)) },
  ).then(
    () => "finished",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(outcome, "STORAGE_GUARD_KILLS_ON_A_RECYCLED_PARENT").not.toBe("finished");
  expect(Date.now() - began).toBeLessThan(10_000);
});
