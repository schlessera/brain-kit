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
import { UNCONFINED_NPROC_REASON, unconfinedLimitsPlan } from "../src/server/unconfined-worker";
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
