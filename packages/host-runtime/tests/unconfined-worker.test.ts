/** A trusted local turn's worker without isolation (#3137): its directories, its shape and its processes. */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import { until } from "../../../tests/helpers/until";
import {
  UNCONFINED_NPROC_REASON,
  launchUnconfinedWorkerSteps,
  mayBeOurs,
  ownedProcesses,
  startBound,
  unconfinedLimitsPlan,
} from "../src/server/unconfined-worker";
import {
  launchAgentWorkerAsync,
  type LaunchedWorker,
  type WorkerLaunch,
} from "../src/server/worker-launcher";
import type { WorkerCgroup } from "../src/server/worker-cgroup";
import { readProcStat } from "../src/server/proc-identity";
import { WorkerIdentityCleanupError } from "../src/server/worker-identity";
import { workerLimitsPlan } from "../src/server/worker-limits";
import { runWorkerStepsAsync } from "../src/server/worker-steps";

let root: string, brain: string;
const saved = process.env.TMPDIR;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-unconfined-")));
  brain = join(root, "ithaca");
  mkdirSync(brain);
  mkdirSync(join(root, "tmp"));
  process.env.TMPDIR = join(root, "tmp");
});
afterEach(() => {
  if (saved === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = saved;
  rmSync(root, { recursive: true, force: true });
});

const launching = (script: string, more: Partial<WorkerLaunch> = {}): WorkerLaunch =>
  ({
    brainPath: brain,
    command: ["/bin/sh", "-c", script],
    env: { PATH: "/usr/bin:/bin" },
    sandbox: {
      brain,
      restricted: false,
      profile: "governed",
      unconfined: true,
      areas: [],
      scratchAliasesRemoved: [],
    },
    ...more,
  }) as WorkerLaunch;
const launch = (script: string, more: Partial<WorkerLaunch> = {}): Promise<LaunchedWorker> =>
  launchAgentWorkerAsync(launching(script, more));
const roots = () => readdirSync(join(root, "tmp")).filter((name) => name.startsWith("brain-local"));
async function output(worker: LaunchedWorker): Promise<string> {
  const text = new Response(Readable.toWeb(worker.stdout) as unknown as ReadableStream).text();
  await worker.exited;
  return (await text).trim();
}
const alive = (pid: number) => {
  try {
    return !/\) [ZX] /u.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

test("a chat's turns reuse one private directory name, and other chats never do", async () => {
  const scratch = 'echo "$BRAIN_WORKER_SCRATCH"';
  const first = await output(await launch(scratch, { chatKey: "claude:ithaca" })),
    second = await output(await launch(scratch, { chatKey: "claude:ithaca" })),
    other = await output(await launch(scratch, { chatKey: "claude:pylos" }));
  expect(first).toStartWith(join(root, "tmp", "brain-local-worker-"));
  expect(second).toBe(first);
  expect(other).not.toBe(first);
  expect(roots()).toEqual([]);
});

test("a name still in use is never shared", async () => {
  const held = await launch("read line", { chatKey: "claude:ithaca" });
  const [name] = roots();
  const second = await output(
    await launch('echo "$BRAIN_WORKER_SCRATCH"', { chatKey: "claude:ithaca" }),
  );
  expect(dirname(second)).toBe(join(root, "tmp", `${name}-2`));
  held.kill("SIGKILL");
  await held.exited;
  expect(roots()).toEqual([]);
});

test("a launch removes what a dead server left, and nothing of a live one", async () => {
  const start = readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]!,
    namespace = /\d+/.exec(Bun.spawnSync(["readlink", "/proc/self/ns/pid"]).stdout.toString())![0];
  const leave = (name: string, owner?: string) => {
    mkdirSync(join(root, "tmp", `brain-local-worker-${name}`, "state"), { recursive: true });
    if (owner) writeFileSync(join(root, "tmp", `brain-local-worker-${name}`, "server"), owner);
  };
  leave("live", `${namespace} ${process.pid} ${start}`);
  leave("reused-pid", `${namespace} ${process.pid} 1`);
  leave("other-namespace", `1 ${process.pid} 1`);
  leave("starting");
  await output(await launch("true"));
  expect(roots().sort()).toEqual([
    "brain-local-worker-live",
    "brain-local-worker-other-namespace",
    "brain-local-worker-starting",
  ]);
});

test("the worker's end takes every process it started with it", async () => {
  // One in a session of its own, one that also dropped the environment.
  // The worker names them itself: `setsid` and `env` replace their program and keep the number.
  const worker = await launch(
    "setsid sleep 600 & echo $!; setsid env -i /bin/sleep 600 & echo $!; read line",
  );
  let named = "";
  worker.stdout.on("data", (chunk) => (named += String(chunk)));
  await until(() => named.split("\n").length === 3, "both numbers");
  const pids = named.trim().split("\n").map(Number);
  expect(new Set(pids).size).toBe(2);
  await until(
    () => pids.every((pid) => readFileSync(`/proc/${pid}/stat`, "utf8").includes(" (sleep) ")),
    "both sleeps",
  );
  worker.kill("SIGKILL");
  await worker.exited;
  expect(pids.filter(alive)).toEqual([]);
  expect(roots()).toEqual([]);
});

test("a normal exit ends a child left in a session of its own", async () => {
  const pid = Number(await output(await launch("setsid sleep 600 >/dev/null 2>&1 & echo $!")));
  expect(pid).toBeGreaterThan(0);
  expect(alive(pid)).toBe(false);
});

/**
 * A process that never holds still: each step replaces its program, or forks the
 * next one and ends. It keeps the worker's stdout, so that closes only once every
 * step has ended. Removing `go` ends one that a broken close left behind.
 */
function restless(step: "exec" | "fork"): { script: string; end: () => void } {
  const script = join(root, step),
    go = join(root, "go");
  writeFileSync(go, "");
  writeFileSync(
    script,
    `#!/bin/sh\n[ -e "${go}" ] || exit\necho step\n${step === "exec" ? 'exec "$0"' : '"$0" &'}\n`,
    { mode: 0o755 },
  );
  return { script, end: () => rmSync(go, { force: true }) };
}
const closing = (worker: LaunchedWorker) => {
  let closed = false;
  worker.stdout.on("data", () => {}).once("end", () => (closed = true));
  return () => closed;
};

test.each(["exec", "fork"] as const)(
  "a normal exit ends a child that is always between two programs (%s)",
  async (step) => {
    const { script, end } = restless(step);
    try {
      for (let at = 0; at < 12; at++) {
        const worker = await launch(`setsid ${script} 2>/dev/null & sleep 0.05`);
        const closed = closing(worker);
        await worker.exited;
        await until(closed, `RESTLESS_CHILD_ENDED (${step}, turn ${at + 1})`);
      }
      expect(roots()).toEqual([]);
    } finally {
      end();
    }
  },
);

test("a freeze is confirmed only once a child between two programs has stopped too", async () => {
  const { script, end } = restless("fork");
  const states = () =>
    readdirSync("/proc").flatMap((name) => {
      try {
        if (!readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").includes(script)) return [];
        const line = readFileSync(`/proc/${name}/stat`, "utf8");
        return [line.slice(line.lastIndexOf(")") + 2)[0]!].filter((state) => !/[ZX]/u.test(state));
      } catch {
        return [];
      }
    });
  const worker = await launch(`setsid ${script} & read line`);
  let steps = 0;
  worker.stdout.on("data", () => steps++);
  try {
    for (let at = 0; at < 8; at++) {
      const before = steps;
      await until(() => steps > before, "the child runs");
      expect(worker.freeze()).toBe(true);
      const seen = states();
      expect(seen.length, "FROZEN_CHILD_FOUND").toBeGreaterThan(0);
      expect(
        seen.filter((state) => state !== "T"),
        "FROZEN_CHILD_STOPPED",
      ).toEqual([]);
      expect(worker.resume()).toBe(true);
    }
  } finally {
    end();
    worker.kill("SIGKILL");
    await worker.exited;
  }
});

test("an empty environment is absence only when the program was started with none", () => {
  const proc = join(root, "proc");
  const place = (
    pid: number,
    { start = 500, flags = 0, code = 4096, bounds = "0 0", environ = "", session = pid } = {},
  ) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    const fields = ["S", 1, pid, session, 0, -1, flags, ...Array(12).fill(0), start];
    fields.push(0, 0, 0, code, ...Array(23).fill(0), bounds, 0);
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (a ) b) ${fields.join(" ")}\n`);
    writeFileSync(join(proc, String(pid), "environ"), environ);
  };
  const scan = () => {
    const { owned, unsettled } = ownedProcesses(9_000_001, 400n, "/ithaca", new Map(), proc);
    return { owned: owned.sort(), unsettled: unsettled.sort() };
  };
  place(9_000_002, { code: 0 }); // Replacing its program: no environment, and no bounds for one.
  place(9_000_003, { bounds: "4096 8192" }); // Finished doing so between the two reads.
  place(9_000_004, { bounds: "4096 4096" }); // Started with none.
  place(9_000_008, { code: 0, bounds: "4096 4096" }); // Still loading: equal, but not yet complete.
  place(9_000_005, { start: 399 }); // Older than the worker.
  place(9_000_006, { flags: 0x00200000 }); // A kernel thread.
  place(9_000_007, { environ: "HOME=/pylos\0", bounds: "4096 8192" }); // Another program.
  expect(scan()).toEqual({ owned: [], unsettled: [9_000_002, 9_000_003, 9_000_008] });
  place(9_000_002, { environ: "TMPDIR=/ithaca/tmp\0", bounds: "4096 8192" });
  place(9_000_003, { session: 9_000_001 });
  place(9_000_008, { bounds: "4096 4096" });
  expect(scan()).toEqual({ owned: [9_000_002, 9_000_003], unsettled: [] });
});

test("a child known only through its parent stays known until it has ended", () => {
  const proc = join(root, "proc"),
    known = new Map<number, string>();
  const place = (pid: number, parent: number, start = 500) => {
    mkdirSync(join(proc, String(pid)), { recursive: true });
    const fields = ["S", parent, pid, pid, 0, -1, 0, ...Array(12).fill(0), start, 0, 0, 0, 4096];
    fields.push(...Array(23).fill(0), "4096 4096", 0);
    writeFileSync(join(proc, String(pid), "stat"), `${pid} (sleep) ${fields.join(" ")}\n`);
    writeFileSync(join(proc, String(pid), "environ"), "");
  };
  const scan = () => ownedProcesses(9_000_001, 400n, "/ithaca", known, proc).owned.sort();
  place(9_000_001, 1);
  place(9_000_002, 9_000_001); // In a session of its own, and started with no environment.
  expect(scan()).toEqual([9_000_001, 9_000_002]);
  rmSync(join(proc, "9000001"), { recursive: true });
  place(9_000_002, 1); // Killed with its parent, and still ending.
  place(9_000_003, 9_000_002);
  expect(scan()).toEqual([9_000_002, 9_000_003]);
  rmSync(join(proc, "9000003"), { recursive: true });
  place(9_000_002, 1, 501); // Another program that was given the same number.
  expect(scan()).toEqual([]);
});

/** A process table in files. A directory in place of a file fails its read, and not as a process that has ended does. */
function table() {
  const proc = join(root, "proc"),
    known = new Map<number, string>(),
    LEADER = 9_000_001;
  const place = (
    pid: number,
    {
      parent = 1,
      start = 500,
      session = pid,
      environ = "HOME=/pylos\0" as string | "unreadable",
      stat = "" as "" | "unreadable" | "malformed",
      state = "S",
      flags = 0,
    } = {},
  ) => {
    const dir = join(proc, String(pid));
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const fields = [state, parent, pid, session, 0, -1, flags, ...Array(12).fill(0), start];
    fields.push(0, 0, 0, 4096, ...Array(23).fill(0), "4096 8192", 0);
    if (stat === "unreadable") mkdirSync(join(dir, "stat"));
    else
      writeFileSync(
        join(dir, "stat"),
        stat === "malformed" ? `${pid} (sleep)\n` : `${pid} (sleep) ${fields.join(" ")}\n`,
      );
    if (environ === "unreadable") mkdirSync(join(dir, "environ"));
    else writeFileSync(join(dir, "environ"), environ);
  };
  /** Processes of another account: neither this account's directory nor open to its signals. */
  const foreign = new Set<number>();
  const scan = () => {
    const found = ownedProcesses(LEADER, 400n, "/ithaca", known, proc, (pid) => !foreign.has(pid));
    return { owned: found.owned.sort(), unsettled: found.unsettled.sort() };
  };
  // This server, the shell that started it, and the first process.
  place(1, { parent: 0, start: 1 });
  place(9_000_100, { start: 100 });
  place(process.pid, { parent: 9_000_100, start: 200 });
  return { proc, known, foreign, place, scan, LEADER, SHELL: 9_000_100 };
}

test("a process that cannot be read is unsettled, never absent", () => {
  const { place, scan, SHELL } = table();
  place(9_000_002, { environ: "unreadable" }); // Adopted by the first process, as the worker's orphan would be.
  place(9_000_003, { environ: "unreadable", parent: SHELL }); // By another ancestor that adopts.
  place(9_000_004, { environ: "unreadable", parent: 9_000_999 }); // Its parent has ended.
  place(9_000_005, { environ: "unreadable", parent: 9_000_006 });
  place(9_000_006, { start: 501 }); // The number of its parent, given to a later process.
  place(9_000_007, { stat: "unreadable" });
  place(9_000_008, { stat: "malformed" });
  place(9_000_009, { environ: "unreadable", parent: 9_000_008 });
  place(9_000_010, { environ: "unreadable", parent: 9_000_002 }); // Of one that is not told apart itself.
  place(9_000_011, { environ: "" }); // Replacing its program.
  place(9_000_012, { environ: "unreadable", parent: 9_000_011 });
  expect(scan()).toEqual({
    owned: [],
    unsettled: [
      9_000_002, 9_000_003, 9_000_004, 9_000_005, 9_000_007, 9_000_008, 9_000_009, 9_000_010,
      9_000_011, 9_000_012,
    ],
  });
});

test("an unreadable process that is shown to be unrelated never holds up an end", () => {
  const { place, scan, foreign } = table();
  place(9_000_020, { start: 300 }); // The developer's terminal, and what they start in it during the turn.
  place(9_000_021, { environ: "unreadable", parent: 9_000_020 });
  place(9_000_022, { environ: "unreadable", parent: 9_000_021 });
  place(9_000_019, { environ: "unreadable", parent: 9_000_021 }); // Whichever of them is read first.
  place(9_000_023, { environ: "unreadable", start: 399 }); // Older than the worker.
  place(9_000_024, { environ: "unreadable" }); // Other accounts' own.
  place(9_000_025, { stat: "unreadable" });
  foreign.add(9_000_024).add(9_000_025);
  place(9_000_026, { environ: "unreadable", flags: 0x00200000 }); // A kernel thread.
  place(9_000_027, { environ: "unreadable", state: "Z" }); // It has ended.
  mkdirSync(join(root, "proc", "9000028")); // Its files went between the listing and the read.
  expect(scan()).toEqual({ owned: [], unsettled: [] });
});

test("without this server's own ancestry an unreadable process stays unsettled", () => {
  const { place, scan, SHELL } = table();
  place(9_000_020, { start: 300 });
  place(9_000_021, { environ: "unreadable", parent: 9_000_020 });
  expect(scan().unsettled).toEqual([]);
  place(SHELL, { stat: "unreadable", start: 100 });
  expect(scan().unsettled).toContain(9_000_021);
});

test("what the worker is known to have started stays its own when it cannot be read", () => {
  const { place, scan, known, foreign, LEADER } = table();
  place(LEADER, { environ: "unreadable" });
  place(9_000_002, { environ: "unreadable", parent: LEADER });
  place(9_000_003, { environ: "unreadable", session: LEADER, parent: 9_000_002 }); // Under another account, as `sudo` is.
  foreign.add(9_000_003);
  expect(scan()).toEqual({ owned: [LEADER, 9_000_002, 9_000_003], unsettled: [] });
  // Both parents have ended; the second could be another program by now.
  for (const pid of [LEADER, 9_000_003])
    rmSync(join(root, "proc", String(pid)), { recursive: true });
  place(9_000_002, { environ: "unreadable" });
  expect(scan()).toEqual({ owned: [9_000_002], unsettled: [] });
  place(9_000_002, { stat: "unreadable" });
  foreign.add(9_000_002);
  expect(scan()).toEqual({ owned: [], unsettled: [9_000_002] });
  expect(known.get(9_000_002)).toBe("500");
});

test("a process whose directory is another account's is ours unless a signal to it is refused", () => {
  const { proc, place } = table();
  place(9_000_002);
  const kill = spyOn(process, "kill");
  const answer = (code?: string) =>
    kill.mockImplementation(() => {
      if (code) throw Object.assign(new Error("Polyphemus"), { code });
      return true;
    });
  try {
    answer("EPERM");
    expect(mayBeOurs(proc)(9_000_002)).toBe(true); // Its own directory: nothing else is asked.
    expect(kill).not.toHaveBeenCalled();
    const ours = mayBeOurs(proc, process.getuid!() + 1);
    expect(ours(9_000_002)).toBe(false);
    expect(kill.mock.calls).toEqual([[9_000_002, 0]]); // Asked, never signalled.
    answer("ESRCH");
    expect(ours(9_000_002)).toBe(false);
    answer();
    expect(ours(9_000_002)).toBe(true);
    answer("EINVAL");
    expect(ours(9_000_002)).toBe(true);
    expect(ours(9_000_003)).toBe(false); // It has ended.
  } finally {
    kill.mockRestore();
  }
});

test("a later session that was given the worker's number is not the worker's", () => {
  const { place, scan, known, LEADER } = table();
  known.set(LEADER, "400");
  place(LEADER, { start: 900 });
  place(9_000_002, { start: 901, session: LEADER, parent: LEADER });
  expect(scan()).toEqual({ owned: [], unsettled: [] });
  known.set(LEADER, "reaped"); // Its start time was never read.
  expect(scan()).toEqual({ owned: [], unsettled: [] });
  known.set(LEADER, "400");
  place(LEADER, { start: 400 });
  expect(scan().owned).toEqual([LEADER, 9_000_002]);
});

test("a process table that cannot be listed is a failure, not an empty one", () => {
  expect(() =>
    ownedProcesses(9_000_001, 400n, "/ithaca", new Map(), join(root, "no-such-table")),
  ).toThrow("ENOENT");
});

/**
 * A worker that is read as it is, but from a table of its own with `beside` and nothing else of this machine.
 *
 * A failure that is held for the whole wait leaves other suites time to start a program that nothing here can tell
 * apart, and that would rightly hold up this worker too. `script` must start no other process: it would not be seen.
 */
function alone(
  script: string,
  {
    more = {},
    cgroup,
    beside = [],
    reading = (read) => read(),
  }: {
    more?: Partial<WorkerLaunch>;
    cgroup?: WorkerCgroup;
    beside?: number[];
    reading?: (read: () => ReturnType<typeof ownedProcesses>) => ReturnType<typeof ownedProcesses>;
  } = {},
): Promise<LaunchedWorker> {
  const proc = mkdtempSync(join(root, "own-proc-"));
  const show = (pid: number) => symlinkSync(`/proc/${pid}`, join(proc, String(pid)));
  beside.forEach(show);
  let shown = false;
  return runWorkerStepsAsync(
    launchUnconfinedWorkerSteps(
      launching(script, more),
      unconfinedLimitsPlan(workerLimitsPlan({})),
      cgroup,
      (leader, since, mark, known) =>
        reading(() => {
          if (!shown) show(leader);
          shown = true;
          return ownedProcesses(leader, since, mark, known, proc);
        }),
    ),
  );
}

/** A worker whose process readings, and whose cgroup's, fail when the test says so. */
async function unreadable(script: string, cgroup?: WorkerCgroup, beside?: number[]) {
  const fault = { table: false, hidden: [] as number[] },
    signalled = new Set<number>();
  const worker = await alone(script, {
    ...(cgroup ? { cgroup } : {}),
    ...(beside ? { beside } : {}),
    reading: (read) => {
      if (fault.table) throw Object.assign(new Error("Scylla"), { code: "EACCES" });
      const found = read();
      return { ...found, unsettled: [...found.unsettled, ...fault.hidden] };
    },
  });
  const real = process.kill.bind(process);
  const kill = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (signal) signalled.add(pid);
    return real(pid, signal);
  });
  /** Ends the faults too: a clean-up that still met one would report itself in place of the failed assertion. */
  const restore = () => {
    fault.table = false;
    fault.hidden = [];
    kill.mockRestore();
  };
  return { worker, fault, signalled, restore };
}
const refusal = (worker: LaunchedWorker) =>
  worker.exited.then(
    () => undefined,
    (error: unknown) => error as WorkerIdentityCleanupError,
  );

test("an end that could not be read is reported as unconfirmed, and confirmed by a later close", async () => {
  // The unrelated process is this test's own: an end must never signal what it cannot tell apart.
  const unrelated = Bun.spawn(["/bin/sleep", "600"]);
  const other = await alone("read line", { more: { chatKey: "claude:pylos" } });
  const [kept] = roots();
  const { worker, fault, signalled, restore } = await unreadable("read line", undefined, [
    unrelated.pid,
    other.pid,
  ]);
  try {
    fault.hidden = [unrelated.pid];
    worker.kill("SIGKILL");
    const error = await refusal(worker);
    expect(error, "UNCONFIRMED_END_REFUSED").toBeInstanceOf(WorkerIdentityCleanupError);
    expect(error!.cleanupUnconfirmed).toBe(true);
    expect(error!.message).toBe(
      `the end of a local worker is not confirmed: may be its own, and could not be told apart: ${unrelated.pid}`,
    );
    expect(roots()).toHaveLength(2);
    expect(signalled.has(unrelated.pid), "UNKNOWN_PROCESS_SIGNALLED").toBe(false);
    expect(signalled.has(-worker.pid)).toBe(true);
    fault.hidden = [];
    await error!.close!();
    expect(roots()).toEqual([kept!]);
    expect(alive(unrelated.pid)).toBe(true);
    expect(alive(other.pid)).toBe(true);
    expect(signalled.has(other.pid), "OTHER_WORKER_SIGNALLED").toBe(false);
    // Confirmed once: a further call reads nothing, so it cannot find another program's processes.
    fault.table = true;
    await error!.close!();
  } finally {
    restore();
    unrelated.kill("SIGKILL");
    other.kill("SIGKILL");
    await other.exited;
  }
});

test("an unlisted process table still ends the worker's session, and is reported as unconfirmed", async () => {
  const { worker, fault, restore } = await unreadable("read line");
  try {
    fault.table = true;
    worker.kill("SIGKILL");
    const error = await refusal(worker);
    expect(alive(worker.pid), "SESSION_SIGNALLED_WITHOUT_A_READING").toBe(false);
    expect(error, "UNCONFIRMED_END_REFUSED").toBeInstanceOf(WorkerIdentityCleanupError);
    expect(error!.message).toEndWith("the process table could not be read (EACCES)");
    expect(roots()).toHaveLength(1);
    fault.table = false;
    await error!.close!();
    expect(roots()).toEqual([]);
  } finally {
    restore();
  }
});

test("a read error that passes within the wait is not reported", async () => {
  const { worker, fault, restore } = await unreadable("exit 3");
  try {
    fault.table = true;
    const ending = worker.exited;
    setTimeout(() => (fault.table = false), 200);
    expect(await ending).toBe(3);
    expect(roots()).toEqual([]);
  } finally {
    restore();
  }
});

test("a pause is not confirmed while a process could not be read", async () => {
  const { worker, fault, signalled, restore } = await unreadable("read line");
  const UNKNOWN = 9_000_040;
  try {
    fault.table = true;
    expect(() => worker.freeze()).toThrow("did not confirm their frozen state");
    fault.table = false;
    // One that could not be told apart: the worker itself is stopped, and that is not enough.
    fault.hidden = [UNKNOWN];
    expect(() => worker.freeze(), "UNKNOWN_PROCESS_PAUSED").toThrow(
      "did not confirm their frozen state",
    );
    expect(signalled.has(worker.pid), "WORKER_STOPPED").toBe(true);
    expect(signalled.has(UNKNOWN), "UNKNOWN_PROCESS_SIGNALLED").toBe(false);
    fault.hidden = [];
    expect(worker.freeze(), "PAUSE_CONFIRMED_ONCE_ALL_IS_READ").toBe(true);
  } finally {
    restore();
    worker.kill("SIGKILL");
    await worker.exited;
  }
});

test("a cgroup that cannot be read is not an empty one; a removed one is", async () => {
  const path = join(root, "cgroup"),
    members = join(path, "cgroup.procs");
  mkdirSync(path);
  writeFileSync(members, "");
  let removed = 0;
  const cgroup = {
    path,
    hits: () => [],
    peak: () => ({}),
    memoryCounters: () => ({ oom: 0, oomKill: 0 }),
    freeze: () => true,
    resume: () => true,
    remove: () => void removed++,
  } as unknown as WorkerCgroup;
  const { worker, restore } = await unreadable("read line", cgroup);
  try {
    rmSync(members);
    mkdirSync(members);
    worker.kill("SIGKILL");
    const error = await refusal(worker);
    expect(error, "UNCONFIRMED_END_REFUSED").toBeInstanceOf(WorkerIdentityCleanupError);
    expect(error!.message).toEndWith("its cgroup could not be read (EISDIR)");
    expect(removed).toBe(0);
    rmSync(members, { recursive: true });
    await error!.close!();
    expect(removed).toBe(1);
    expect(roots()).toEqual([]);
  } finally {
    restore();
  }
});

test("a launch that fails after the worker has started brings the close that confirms its end", async () => {
  const spawn = Bun.spawn;
  let pid = 0;
  const spawning = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    if (!String((args[0] as string[])[1]).includes("worker-entry")) return child;
    // The launch reads its child's PID first thing after the start.
    Object.defineProperty(child, "pid", {
      get() {
        if (pid) return pid;
        pid = Reflect.get(Object.getPrototypeOf(child), "pid", child) as number;
        throw new Error("Charybdis");
      },
    });
    return child;
  }) as typeof spawn);
  let error: WorkerIdentityCleanupError | undefined;
  try {
    await launch("read line").catch((failure) => (error = failure));
  } finally {
    spawning.mockRestore();
  }
  expect(error, "STARTED_LAUNCH_FAILURE_UNCONFIRMED").toBeInstanceOf(WorkerIdentityCleanupError);
  expect(error!.message).toContain("Charybdis");
  await error!.close!();
  expect(alive(pid)).toBe(false);
  expect(roots()).toEqual([]);
});

test("a launch that fails before its worker's start time is read is not held up by older programs", async () => {
  const { place, foreign, proc } = table();
  const OLDER = 9_000_030,
    JUST_BEFORE = 9_000_031,
    LATER = 9_000_032;
  const mine = readProcStat(process.pid)!.start;
  // Hidden from this account and adopted by the first process, as an orphan of the worker would be.
  place(OLDER, { environ: "unreadable", start: Number(mine) - 1 });
  // Far enough before the launch that both clocks' rounding is behind it, and since this server began.
  await until(() => startBound(mine) > BigInt(mine) + 1n, "a tick of this server's life");
  place(JUST_BEFORE, { environ: "unreadable", start: Number(startBound(mine)) - 1 });
  const spawn = Bun.spawn;
  let pid = 0,
    begun = "",
    exited: Promise<number> | undefined;
  const spawning = spyOn(Bun, "spawn").mockImplementation(((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    exited = child.exited;
    Object.defineProperty(child, "pid", {
      get() {
        if (pid) return pid;
        pid = Reflect.get(Object.getPrototypeOf(child), "pid", child) as number;
        begun = readProcStat(pid)!.start;
        throw Object.assign(new Error("Charybdis"), { code: "EIO" });
      },
    });
    return child;
  }) as typeof spawn);
  const bounds: bigint[] = [];
  let known: Map<number, string> | undefined, error: WorkerIdentityCleanupError | undefined;
  try {
    await runWorkerStepsAsync(
      launchUnconfinedWorkerSteps(
        launching("read line"),
        unconfinedLimitsPlan(workerLimitsPlan({})),
        undefined,
        (leader, since, mark, seen) => {
          bounds.push(since);
          known = seen;
          // The worker's own processes as they are, beside the hidden ones of the table.
          const found = ownedProcesses(leader, since, mark, new Map());
          const { unsettled } = ownedProcesses(
            leader,
            since,
            mark,
            new Map(),
            proc,
            (at) => !foreign.has(at),
          );
          return { ...found, unsettled };
        },
      ),
    ).catch((failure) => (error = failure));
  } finally {
    spawning.mockRestore();
  }
  expect(error, "STARTED_LAUNCH_FAILURE_UNCONFIRMED").toBeInstanceOf(WorkerIdentityCleanupError);
  // One begun once the worker ran may be its own, and still holds up the end.
  place(LATER, { environ: "unreadable", start: Number(begun) });
  const held = await error!.close!().then(
    () => "",
    (failure: Error) => failure.message,
  );
  expect(held, "ONLY_LATER_PROGRAMS_HOLD_THE_END").toEndWith(`could not be told apart: ${LATER}`);
  expect(bounds.every((bound) => bound > BigInt(mine) && bound <= BigInt(begun))).toBe(true);
  await exited;
  expect(known!.get(pid), "REAPED_LEADER_REMEMBERED").toBe("reaped");
  rmSync(join(proc, String(LATER)), { recursive: true });
  await error!.close!();
  expect(alive(pid)).toBe(false);
  expect(roots()).toEqual([]);
});

test("a launch's start bound is never later than its worker, whatever the clock shows", () => {
  const proc = join(root, "clock");
  mkdirSync(proc);
  const shows = (uptime: string) => {
    writeFileSync(join(proc, "uptime"), uptime);
    return startBound("4200", proc);
  };
  expect(shows("50.07 12.00\n")).toBe(5007n);
  expect(shows("41.99 12.00\n")).toBe(4200n); // A container's own uptime.
  for (const other of ["", "50 12\n", "50.071 12\n", "-50.07 12\n", "Aeolus\n"])
    expect(shows(other)).toBe(4200n);
  rmSync(join(proc, "uptime"));
  expect(startBound("4200", proc)).toBe(4200n);
  mkdirSync(join(proc, "uptime")); // Its read fails.
  expect(startBound("4200", proc)).toBe(4200n);
});

test("the environment holds what was given, and no provider key", async () => {
  process.env.ODYSSEUS_AMBIENT = "from the shell";
  try {
    const seen = await output(
      await launch("env", {
        env: { PATH: "/usr/bin:/bin", GEMINI_API_KEY: "odysseus-key", VOYAGE: "home" },
      }),
    );
    expect(seen).toContain("VOYAGE=home");
    expect(seen).not.toContain("odysseus-key");
    expect(seen).not.toContain("ODYSSEUS_AMBIENT");
  } finally {
    delete process.env.ODYSSEUS_AMBIENT;
  }
});

test.each<[string, Partial<WorkerLaunch>]>([
  ["a restricted worker", { restricted: true as never }],
  ["a protected path", { sandbox: { protection: { paths: [{ rel: "people" }] } } as never }],
  ["a provider folder mask", { sandbox: { providerMasks: {} } as never }],
  ["the strict profile", { sandbox: { profile: "strict" } as never }],
  ["another brain", { sandbox: { brain: "/ithaca-elsewhere" } as never }],
])("%s is refused before anything starts", async (_what, more) => {
  const base = { brain, restricted: false, profile: "governed", unconfined: true, areas: [] };
  await expect(
    (async () => {
      await launch(`touch ${join(root, "ran")}`, {
        ...more,
        sandbox: { ...base, scratchAliasesRemoved: [], ...more.sandbox } as never,
      });
    })(),
  ).rejects.toThrow();
  expect(existsSync(join(root, "ran"))).toBe(false);
  expect(roots()).toEqual([]);
});

test("the process limit is reported absent instead of counting the developer's programs", () => {
  const plan = workerLimitsPlan({});
  const local = unconfinedLimitsPlan({
    ...plan,
    prlimit: "/usr/bin/prlimit",
    rlimits: [
      { limit: "processes", flag: "--nproc", value: 512 },
      { limit: "open_files", flag: "--nofile", value: 1024 },
    ] as never,
    status: { enforced: [{ limit: "processes", source: "rlimit" }], absent: [] } as never,
  });
  expect(local.rlimits.map((entry) => entry.limit as string)).toEqual(["open_files"]);
  expect(local.status.enforced).toEqual([]);
  expect(local.status.absent).toMatchObject([
    { limit: "processes", source: "rlimit", reason: UNCONFINED_NPROC_REASON },
  ]);
});
