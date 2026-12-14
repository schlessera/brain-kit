/**
 * The three ui-server readers of `/proc/<pid>/stat` read it through the host
 * runtime's one owner (`readProcStat`, `packages/host-runtime/src/server/proc-identity.ts`,
 * #5068): the writer gate's `processStart`, shared scans' `alive`, and the
 * storage reader child's parent guard. Each test fails when its site parses
 * the line itself again.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { procIdentityReader, storageReaderSource } from "../src/storage/process.js";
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

test("a shared scan's alive refuses a PID recycled between its two stat reads", () => {
  const receipt = withOwnerAnswering(
    {},
    `let reads = 0;
     mock.module(${JSON.stringify(OWNER)}, () => ({
       ...owner,
       readProcStat() { reads += 1; return reads === 1 ? real : { ...real, start: "1" }; },
     }));
     const { alive } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/storage/shared-scan-writes.ts"))});
     reads = 0; // importing reads the server's own stat once (\`SELF\`)
     console.log(JSON.stringify({ alive: alive({ pid: process.pid, start: real.start }), reads }));`,
  );
  expect(receipt, "SHARED_SCAN_ALIVE_RECHECKS_THE_START").toEqual({ alive: false, reads: 2 });
});

test("the storage reader child's guard imports the verified owner and parses no stat line itself", () => {
  const source = storageReaderSource("");
  const owner = realpathSync(fileURLToPath(import.meta.resolve(OWNER)));
  expect(source, "STORAGE_GUARD_IMPORTS_THE_OWNER").toContain(
    `import {readProcStat as storageReadParent} from ${JSON.stringify(owner)};`,
  );
  // The import names an absolute path that may hold any segment, so only the program around it is checked.
  const program = source.replace(JSON.stringify(owner), '"owner"');
  expect(program, "STORAGE_GUARD_HAS_NO_STAT_PARSE").not.toContain('"/proc/"');
  expect(program).not.toContain("lastIndexOf");
});

test("the owner entry is refused when it resolves inside the brain", () => {
  const owner = realpathSync(fileURLToPath(import.meta.resolve(OWNER)));
  // The installed package's own directory stands in for a brain that holds it.
  const brain = dirname(dirname(dirname(owner)));
  expect(() => procIdentityReader(brain), "OWNER_INSIDE_THE_BRAIN_IS_REFUSED").toThrow(
    "storage-reader-untrusted",
  );
  const elsewhere = mkdtempSync(join(tmpdir(), "ithaca-brain-"));
  try {
    expect(procIdentityReader(elsewhere)).toBe(owner);
    // A brain directory that does not exist holds nothing: the server's own stores are still read.
    expect(procIdentityReader(join(elsewhere, "gone")), "MISSING_BRAIN_DOES_NOT_REFUSE").toBe(
      owner,
    );
    // An ancestor that became a file: the brain cannot exist either.
    writeFileSync(join(elsewhere, "file"), "");
    expect(procIdentityReader(join(elsewhere, "file", "brain")), "NOT_A_DIRECTORY_BRAIN").toBe(
      owner,
    );
    // A link loop cannot be resolved either.
    symlinkSync(join(elsewhere, "loop"), join(elsewhere, "loop"));
    expect(procIdentityReader(join(elsewhere, "loop")), "LINK_LOOP_BRAIN").toBe(owner);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("a malformed stat line is unknown: processAlive keeps it, and only an unreadable procfs reads as a match", () => {
  const receipt = withOwnerAnswering(
    {},
    `mock.module(${JSON.stringify(OWNER)}, () => ({
       ...owner,
       readProcStat() { throw new Error("Invalid process stat line"); },
     }));
     const { processAlive, processLiveness } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/brain/process-identity.ts"))});
     const malformed = [processLiveness(process.pid, real.start), processAlive(process.pid, real.start)];
     mock.module(${JSON.stringify(OWNER)}, () => ({
       ...owner,
       readProcStat() { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); },
     }));
     const unreadable = processLiveness(process.pid, real.start);
     console.log(JSON.stringify({ malformed, unreadable }));`,
  );
  expect(receipt, "MALFORMED_STAT_IS_UNKNOWN_AND_KEPT").toEqual({
    malformed: [null, true],
    unreadable: true,
  });
});

test("reap never signals a worker whose stat line cannot be parsed, and refuses instead", () => {
  const root = mkdtempSync(join(tmpdir(), "ithaca-reap-"));
  try {
    const receipt = withOwnerAnswering(
      {},
      `const { createUiDb } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/db/client.ts"))});
     const { createSharedStorageScan } = await import(${JSON.stringify(resolve(import.meta.dir, "../src/storage/shared-scan.ts"))});
     const { join } = await import("node:path");
     const root = ${JSON.stringify(root)};
     const shared = createSharedStorageScan(createUiDb(join(root, "ops.sqlite")), root, join(root, "cache"), () => true);
     mock.module(${JSON.stringify(OWNER)}, () => ({
       ...owner,
       readProcStat() { throw new Error("Invalid process stat line"); },
     }));
     const signals = [];
     const kill = process.kill.bind(process);
     process.kill = (pid, signal) => { if (signal !== 0) signals.push(signal); return kill(pid, signal === 0 ? 0 : 0); };
     let refusal = null;
     try {
       await shared.reap({ id: "loom", principal: "odysseus-owner", scope: "s", source: 1, owner: true,
         inherited: [{ pid: process.pid, start: real.start }] });
     } catch (error) { refusal = error.message; }
     process.kill = kill;
     console.log(JSON.stringify({ signals, refusal }));`,
    );
    expect(receipt, "REAP_NEVER_SIGNALS_AN_UNKNOWN_WORKER").toEqual({
      signals: [],
      refusal: "storage-scan-worker-reap-unavailable",
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs the storage reader child as `storageProcess` launches it, and how it ended. */
async function runGuarded(source: string) {
  const child = Bun.spawn([process.execPath, "--config=/dev/null", "--no-env-file", "-e", source], {
    cwd: "/",
    env: { PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGTERM"), watchdogMs(30_000));
  try {
    const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return { out: out.trim(), code, signal: child.signalCode };
  } finally {
    clearTimeout(timer);
  }
}

// The guard checks every 250 ms; a child that outlives several checks shows a matching parent is left alone.
const OUTLIVES_THE_GUARD =
  "await new Promise((done) => setTimeout(done, 1_200)); console.log('done');";

test("the storage reader child outlives several guard checks while its parent is the one it was started by", async () => {
  const ended = await runGuarded(storageReaderSource(OUTLIVES_THE_GUARD));
  expect(ended, "STORAGE_CHILD_KEEPS_A_MATCHING_PARENT").toEqual({
    out: "done",
    code: 0,
    signal: null,
  });
});

test("the storage reader child is killed when its parent's start time no longer matches", async () => {
  const start = processStart(process.pid);
  expect(start).not.toBeNull();
  // The same guard, told its parent started at another time: a recycled PID.
  const source = storageReaderSource(OUTLIVES_THE_GUARD).replace(
    JSON.stringify({ pid: process.pid, start }),
    JSON.stringify({ pid: process.pid, start: "1" }),
  );
  expect(source).toContain('"start":"1"');
  const ended = await runGuarded(source);
  expect(ended.signal, "STORAGE_GUARD_KILLS_ON_A_RECYCLED_PARENT").toBe("SIGKILL");
  expect(ended.out).toBe("");
});
