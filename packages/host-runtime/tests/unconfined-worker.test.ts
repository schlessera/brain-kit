/** A trusted local turn's worker without isolation (#3137): its directories, its shape and its processes. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";

import { until } from "../../../tests/helpers/until";
import {
  UNCONFINED_NPROC_REASON,
  ownedProcesses,
  unconfinedLimitsPlan,
} from "../src/server/unconfined-worker";
import {
  launchAgentWorkerAsync,
  type LaunchedWorker,
  type WorkerLaunch,
} from "../src/server/worker-launcher";
import { workerLimitsPlan } from "../src/server/worker-limits";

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

const launch = (script: string, more: Partial<WorkerLaunch> = {}): Promise<LaunchedWorker> =>
  launchAgentWorkerAsync({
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
  } as WorkerLaunch);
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
  const worker = await launch("setsid sleep 617 & setsid env -i /bin/sleep 617 & read line");
  const sleeping = () =>
    readdirSync("/proc").filter((name) => {
      try {
        return (
          /^\d+$/u.test(name) &&
          readFileSync(`/proc/${name}/stat`, "utf8").includes("(sleep)") &&
          readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").includes("617")
        );
      } catch {
        return false;
      }
    });
  await until(() => sleeping().length === 2, "both sleeps");
  const pids = sleeping().map(Number);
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
