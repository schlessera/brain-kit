/**
 * A freeze receipt means the whole tree is stopped (#4400), checked against
 * real processes: a member that forks while it is being stopped leaves a child
 * that only a later scan can find.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchAgentWorker, prepareWorkerSandbox } from "../src/internal.js";
import { procChildren, procTasks, readProcStat } from "../src/server/proc-identity.js";
import { createBrokerFreezer, createWorkerFreezer } from "../src/server/worker-freezer.js";
import { sandboxPid } from "./helpers/worker-copy-output.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { until } from "../../../tests/helpers/until.js";

const owned: Bun.Subprocess[] = [];
let hiding: { mockRestore(): void } | undefined;
afterEach(async () => {
  hiding?.mockRestore();
  hiding = undefined;
  for (const child of owned.splice(0)) {
    for (const { pid } of procChildren(child.pid)) process.kill(pid, "SIGKILL");
    child.kill("SIGKILL");
    await child.exited;
  }
});

/** The threads of these processes that can still run, read from the kernel. */
const running = (pids: number[]) =>
  pids.flatMap((pid) =>
    procTasks(pid).filter((task) => {
      const state = readProcStat(pid, task)?.state;
      return state !== undefined && !["T", "t", "Z", "X"].includes(state);
    }),
  );

/** A reaper that starts one `sleep` for each line it reads. */
function reaper() {
  const child = Bun.spawn(["/bin/sh", "-c", "while read -r line; do sleep 60 & done"], {
    stdin: "pipe",
    stdout: "ignore",
  });
  owned.push(child);
  const children = () => procChildren(child.pid).map(({ pid }) => pid);
  const fork = () => {
    const before = children().length;
    child.stdin.write("fork\n");
    child.stdin.flush();
    const deadline = Date.now() + watchdogMs(5_000);
    while (children().length === before) {
      if (Date.now() >= deadline) throw new Error("The reaper did not fork");
      Bun.sleepSync(1);
    }
  };
  return { pid: child.pid, children, fork };
}

test("a broker's completed stop is confirmed only once a late child has stopped too", () => {
  const tree = reaper();
  tree.fork();
  let stops = 0;
  const freezer = createBrokerFreezer(tree.pid, (name) => {
    const listed = tree.children();
    // The helper listed the tree; a child forks before it reports completion.
    if (name === "STOP" && ++stops === 1) tree.fork();
    for (const pid of listed) process.kill(pid, `SIG${name}`);
  });
  expect(freezer.freeze(), "BROKER_TREE_IS_CONFIRMED").toBe(true);
  expect(tree.children()).toHaveLength(2);
  expect(running(tree.children()), "CONFIRMED_STOP_LEAVES_NOTHING_RUNNING").toEqual([]);
  expect(freezer.resume()).toBe(true);
});

test("a broker receipt for a worker that has gone is no confirmation", async () => {
  const child = Bun.spawn(["/bin/true"]);
  const freezer = createBrokerFreezer(child.pid, () => {
    throw new Error("nothing is left to signal");
  });
  await child.exited;
  expect(freezer.freeze(), "GONE_WORKER_IS_NOT_CONFIRMED").toBe(false);
});

/** Runs a Python worker in the real sandbox and stops it through its own freezer. */
async function forkingWorker(
  script: string,
  size: number,
  check: (
    freezer: ReturnType<typeof createWorkerFreezer>,
    members: () => number[],
    sandbox: number,
  ) => void,
) {
  const brain = mkdtempSync(join(tmpdir(), "odysseus-freezer-"));
  const worker = launchAgentWorker({
    brainPath: brain,
    sandbox: prepareWorkerSandbox(brain, { profile: "governed", areas: [] }),
    command: ["/usr/bin/python3", "-I", "-S", "-c", `import os, signal, time\n${script}`],
    env: { PATH: "/usr/bin:/bin" },
  });
  worker.stdout.resume();
  worker.stderr.resume();
  worker.stdin.end();
  try {
    await until(() => procChildren(worker.pid).length > 0, "the sandbox to start", 12_000);
    const sandbox = sandboxPid(worker.pid, Date.now() + watchdogMs(5_000));
    const namespace = readlinkSync(`/proc/${sandbox}/ns/pid`);
    const members = () =>
      readdirSync("/proc")
        .filter((name) => /^\d+$/.test(name) && Number(name) !== sandbox)
        .map(Number)
        .filter((pid) => {
          try {
            return readlinkSync(`/proc/${pid}/ns/pid`) === namespace;
          } catch {
            return false;
          }
        });
    await until(() => members().length >= size, "the worker to start forking", 12_000);
    check(createWorkerFreezer(sandbox), members, sandbox);
  } finally {
    worker.kill("SIGKILL");
    await worker.exited;
    rmSync(brain, { recursive: true, force: true });
  }
}

test("a worker that keeps forking is stopped as a whole every time it is confirmed", async () => {
  // Three processes keep starting short-lived children, as a shell loop does.
  // A fourth hands over to a successor and exits, so it never holds one PID.
  await forkingWorker(
    `for _ in range(3):
    if os.fork() == 0:
        while True:
            child = os.fork()
            if child == 0: os._exit(0)
            os.waitpid(child, 0)
if os.fork() == 0:
    while True:
        time.sleep(0.002)
        if os.fork(): os._exit(0)
signal.pause()`,
    5,
    (freezer, members) => {
      for (let pass = 0; pass < 60; pass++) {
        expect(freezer.freeze()).toBe(true);
        expect(running(members()), `CONFIRMED_STOP_LEAVES_NOTHING_RUNNING ${pass}`).toEqual([]);
        freezer.resume();
        Bun.sleepSync(1);
      }
    },
  );
}, 30_000);

/** Idle processes outside the worker whose namespace this process may not read, as on any host with other users. */
async function unreadableProcesses(count: number) {
  const child = Bun.spawn(
    [
      "/usr/bin/python3",
      "-I",
      "-S",
      "-c",
      `import ctypes, os, signal
ctypes.CDLL(None).prctl(4, 0, 0, 0, 0) # PR_SET_DUMPABLE
for _ in range(${count}):
    if os.fork() == 0: signal.pause()
print("ready", flush=True)
signal.pause()`,
    ],
    { stdout: "pipe" },
  );
  owned.push(child);
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toBe("ready\n");
  // Only CAP_SYS_PTRACE reads them anyway; then this host has nothing unreadable to offer.
  const held = readFileSync("/proc/self/status", "utf8").match(/^CapEff:\s+(\w+)$/m)![1]!;
  if ((BigInt(`0x${held}`) >> 19n) & 1n) return;
  expect(() => readlinkSync(`/proc/${child.pid}/ns/pid`), "NAMESPACE_IS_UNREADABLE").toThrow();
}

test("processes this host may not inspect do not let a forking worker outrun its stop", async () => {
  await unreadableProcesses(400);
  await forkingWorker(
    `if os.fork() == 0:
    while True:
        time.sleep(0.002)
        if os.fork(): os._exit(0)
signal.pause()`,
    2,
    (freezer, members) => {
      for (let pass = 0; pass < 10; pass++) {
        expect(freezer.freeze()).toBe(true);
        expect(running(members()), `CONFIRMED_STOP_LEAVES_NOTHING_RUNNING ${pass}`).toEqual([]);
        freezer.resume();
        Bun.sleepSync(1);
      }
    },
  );
}, 30_000);

/**
 * Refuses to show these processes' namespaces, as the kernel does for a program
 * whose file the worker may run but not read. No test can own such a file
 * without privilege, and the sandbox makes every other worker readable.
 */
function hideNamespaces(pids: number[]) {
  const paths = pids.map((pid) => `/proc/${pid}/ns/pid`);
  const read = fs.readlinkSync;
  hiding = spyOn(fs, "readlinkSync").mockImplementation(((path: fs.PathLike, options?: never) => {
    if (paths.includes(String(path)))
      throw Object.assign(new Error(`EACCES: ${path}`), { code: "EACCES" });
    return read(path, options);
  }) as typeof fs.readlinkSync);
}

const HIDDEN_WORKER = `if os.fork() == 0:
    os.fork()
signal.pause()`;

test("a worker process with an unreadable namespace is stopped and resumed with the rest", async () => {
  await forkingWorker(HIDDEN_WORKER, 3, (freezer, members) => {
    const all = members();
    // The child and its own child: the second is known by a hidden parent only.
    hideNamespaces(all.slice(1));
    expect(freezer.freeze()).toBe(true);
    expect(running(all), "HIDDEN_MEMBER_IS_STOPPED_TOO").toEqual([]);
    freezer.resume();
    expect(running(all).length, "HIDDEN_MEMBER_IS_RESUMED").toBe(3);
  });
});

test("a worker process that hides its namespace after its stop is resumed all the same", async () => {
  await forkingWorker(HIDDEN_WORKER, 3, (freezer, members) => {
    const all = members();
    expect(freezer.freeze()).toBe(true);
    expect(running(all)).toEqual([]);
    hideNamespaces(all);
    expect(freezer.resume()).toBe(true);
    expect(running(all).length, "NEWLY_HIDDEN_MEMBER_IS_RESUMED").toBe(3);
  });
});

test.each(["start time", "namespace"])(
  "a PID that now has another %s is not signalled",
  async (changed) => {
    await forkingWorker(HIDDEN_WORKER, 3, (freezer, members) => {
      const all = members();
      const recycled = all.at(-1)!;
      expect(freezer.freeze()).toBe(true);
      if (changed === "namespace") {
        const read = fs.readlinkSync;
        hiding = spyOn(fs, "readlinkSync").mockImplementation(((
          path: fs.PathLike,
          options?: never,
        ) =>
          path === `/proc/${recycled}/ns/pid`
            ? "pid:[1]"
            : read(path, options)) as typeof fs.readlinkSync);
      } else {
        const read = fs.readFileSync;
        hiding = spyOn(fs, "readFileSync").mockImplementation(((
          path: fs.PathLike,
          options?: never,
        ) => {
          const text = read(path, options) as unknown as string;
          if (path !== `/proc/${recycled}/stat`) return text;
          const at = text.lastIndexOf(")") + 2;
          const fields = text.slice(at).split(" ");
          fields[19] = String(Number(fields[19]) + 1);
          return text.slice(0, at) + fields.join(" ");
        }) as unknown as typeof fs.readFileSync);
      }
      expect(freezer.resume()).toBe(true);
      hiding!.mockRestore();
      expect(running([recycled]), "ANOTHER_PROCESS_IS_NOT_SIGNALLED").toEqual([]);
      expect(running(all).length).toBe(2);
    });
  },
);

test("a worker whose own namespace is unreadable is not stopped or confirmed", async () => {
  await forkingWorker(HIDDEN_WORKER, 3, (_freezer, members, sandbox) => {
    const all = members();
    hideNamespaces([sandbox]);
    expect(createWorkerFreezer(sandbox).freeze(), "UNREADABLE_ROOT_IS_NO_RECEIPT").toBe(false);
    expect(running(all).length).toBe(3);
  });
});

// A process that hands over without a pause can be listed and gone before it is
// read. Many stops, so that this happens while the rest of the tree has settled.
test.each([1, 4])(
  "a tree with %i processes that outrun scans is refused, never confirmed while it runs",
  async (count) => {
    await forkingWorker(
      `for _ in range(${count}):
    if os.fork() == 0:
        while True:
            if os.fork(): os._exit(0)
signal.pause()`,
      count,
      (freezer, members) => {
        let refusal = "";
        for (let pass = 0; pass < 100 && !refusal; pass++) {
          try {
            freezer.freeze();
          } catch (error) {
            refusal = String(error);
          }
          // Either outcome is honest. A receipt with something running is not.
          if (refusal) expect(refusal).toContain("did not confirm its frozen state");
          else expect(running(members()), `OUTRUN_SCAN_IS_NO_RECEIPT ${pass}`).toEqual([]);
          freezer.resume();
          Bun.sleepSync(1);
        }
      },
    );
  },
  30_000,
);
