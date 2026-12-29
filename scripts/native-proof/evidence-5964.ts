/**
 * TEMPORARY evidence collection for #4047 and #4048, reverted before PR #6726 is ready: ten
 * consecutive complete reference pool proofs under load. Never proof: it runs only in that PR's
 * draft heavy feedback, after the job's normal native proof has passed unchanged, and it can only
 * fail the job.
 *
 *   evidence-5964.ts <start of the job's proof step, in ms since the epoch>
 */
import {
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { heavyFeedbackDispatch, type CheckPlan } from "../ci-plan";
import type { Command } from "../ci-runner";
import { gitResult } from "../lib/git";
import { NATIVE_PROOF_IMAGE } from "../prove-native-host";

const ROOT = resolve(import.meta.dir, "../..");
const GIB = 1024 ** 3;
const RUNS = 10;
/**
 * `step` is the job's own limit, counted from the start of ci-proof.ts, so the normal proof's time
 * is already spent from it. Nothing starts unless it can end, killed if need be, `reserve` earlier.
 */
const LIMITS = {
  step: 45 * 60_000,
  reserve: 3 * 60_000,
  run: 8 * 60_000,
  grace: 60_000,
  /** A cancelled step is killed about ten seconds after its first signal. */
  cancel: 5_000,
  reap: 15_000,
  free: 10 * GIB,
  log: 32 * 1024 ** 2,
  retained: 256 * 1024 ** 2,
};
type Limits = typeof LIMITS;

/** The evidence `runtime_host` job 3/3 adds, for exactly one draft PR's dispatched head. */
export function evidenceCommands(
  category: string,
  shard: string | undefined,
  plan: Pick<CheckPlan, "cadence">,
  head: string,
  env: NodeJS.ProcessEnv = process.env,
): Command[] {
  if (category !== "runtime_host" || shard !== "3/3" || plan.cadence !== "feedback-heavy")
    return [];
  if (!env.GITHUB_EVENT_PATH) return [];
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  if (!heavyFeedbackDispatch(env, event)) return [];
  if (String(event.inputs.pr) !== "6726" || event.inputs.head_sha !== head) return [];
  return [
    {
      name: `TEMPORARY #5964 pool evidence`,
      argv: [
        process.execPath,
        join(ROOT, "scripts/native-proof/evidence-5964.ts"),
        String(Math.floor(performance.timeOrigin)),
      ],
    },
  ];
}

const say = (kind: string, facts: Record<string, unknown>) =>
  console.log(`EVIDENCE_5964 ${JSON.stringify({ kind, at: new Date().toISOString(), ...facts })}`);
/** At most `cap` bytes from the start of a file, however far it has grown. */
export function readHead(path: string, cap: number): string {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(Math.min(fstatSync(fd).size, cap));
    let size = 0;
    for (let read = -1; read !== 0 && size < buffer.length; size += read)
      read = readSync(fd, buffer, size, buffer.length - size, size);
    return buffer.subarray(0, size).toString();
  } finally {
    closeSync(fd);
  }
}
const text = (path: string) => {
  if (!existsSync(path)) return null;
  if (statSync(path).size > LIMITS.log) throw Error(`EVIDENCE_FILE_TOO_LARGE ${path}`);
  return readFileSync(path, "utf8").trim();
};
const output = (argv: string[]) => {
  const child = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  if (child.exitCode !== 0) throw Error(`${argv[0]} failed: ${child.stderr.toString().trim()}`);
  return child.stdout.toString().trim();
};

const freeBytes = () => {
  const { bavail, bsize } = statfsSync(ROOT);
  return bavail * bsize;
};
const treeBytes = (dir: string): number =>
  readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
    const path = join(dir, entry.name);
    return sum + (entry.isDirectory() ? treeBytes(path) : lstatSync(path).size);
  }, 0);

/** Why a command of `length` may not start now, or nothing. */
export function budgetProblem(
  now: number,
  stepStart: number,
  length: number,
  free: number,
  limits: Limits = LIMITS,
): string | undefined {
  if (!Number.isFinite(stepStart) || stepStart > now) return "EVIDENCE_STEP_START_INVALID";
  if (now + length + limits.grace + limits.reap > stepStart + limits.step - limits.reserve)
    return `EVIDENCE_TIME_BUDGET: ${Math.round((now - stepStart) / 1000)} s of the step are spent`;
  if (!(free >= limits.free)) return `EVIDENCE_DISK_BUDGET: ${free} bytes free`;
}

/**
 * One command with its output in `log`. It is stopped at `limit`, when the log grows past its cap or
 * when the disk falls below its floor, or on `cancel`: SIGTERM so it can clean up, then SIGKILL
 * after a grace, or at once when it keeps writing past twice the cap.
 */
export async function bounded(
  argv: string[],
  log: string,
  limit: number,
  limits: Limits = LIMITS,
  free = freeBytes,
  cancel?: AbortSignal,
) {
  const fd = openSync(log, "w"),
    began = Date.now();
  const child = Bun.spawn(argv, { cwd: ROOT, stdin: "ignore", stdout: fd, stderr: fd });
  closeSync(fd);
  let stopped: string | null = null,
    kill: ReturnType<typeof setTimeout> | undefined;
  const reaped = Promise.withResolvers<null>();
  const size = () => statSync(log).size;
  const finish = () => {
    clearTimeout(kill);
    child.kill("SIGKILL");
    kill = setTimeout(() => reaped.resolve(null), limits.reap);
  };
  const stop = (why: string, grace = limits.grace) => {
    if (stopped) return;
    stopped = why;
    child.kill("SIGTERM");
    kill = setTimeout(finish, grace);
  };
  const cancelled = () => stop(`a ${cancel!.reason}`, limits.cancel);
  if (cancel?.aborted) cancelled();
  else cancel?.addEventListener("abort", cancelled, { once: true });
  let flooded = false;
  const watch = setInterval(() => {
    if (size() > limits.log * 2 && !flooded) {
      flooded = true;
      stop(`its ${limits.log} byte log cap`);
      finish();
    } else if (size() > limits.log) stop(`its ${limits.log} byte log cap`);
    else if (Date.now() - began > limit) stop(`its ${limit / 1000} s bound`);
    else if (free() < limits.free) stop(`the ${limits.free} byte disk floor`);
  }, 250);
  const exit = await Promise.race([child.exited, reaped.promise]);
  clearInterval(watch);
  clearTimeout(kill);
  cancel?.removeEventListener("abort", cancelled);
  if (size() > limits.log) stopped ??= `its ${limits.log} byte log cap`;
  return {
    exit: exit ?? -1,
    stopped: exit === null ? `${stopped}, and it did not end after SIGKILL` : stopped,
    seconds: (Date.now() - began) / 1000,
    text: readHead(log, limits.log),
  };
}

function identity() {
  if (gitResult(ROOT, ["status", "--porcelain", "--untracked-files=no"], { trim: true }).stdout)
    throw Error("EVIDENCE_CHECKOUT_MODIFIED");
  return {
    head: gitResult(ROOT, ["rev-parse", "HEAD"], { trim: true }).stdout,
    tree: gitResult(ROOT, ["rev-parse", "HEAD^{tree}"], { trim: true }).stdout,
    run: process.env.GITHUB_RUN_ID ?? null,
    attempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    job: process.env.GITHUB_JOB ?? null,
    bun: `${Bun.version}+${Bun.revision.slice(0, 9)}`,
    kernel: output(["uname", "-r"]),
    image: output(["docker", "image", "inspect", "--format", "{{.Id}}", NATIVE_PROOF_IMAGE]),
    docker: output(["docker", "info", "--format", "{{.ServerVersion}} {{json .SecurityOptions}}"]),
    cpus: navigator.hardwareConcurrency,
  };
}

type Receipt = { kind: string; [key: string]: any };
const receipts = (dir: string | undefined, name = "reference-pool-receipts.json"): Receipt[] =>
  JSON.parse((dir && text(join(dir, name))) || "[]");

/** What one run recorded about the two issues, whether it passed or not. */
export function assessPoolRun(log: string, exit: number) {
  const shard = (name: string) =>
    new RegExp(`^Reference pool proof \\(${name}, .*\\) artifacts: (\\S+)$`, "m").exec(log)?.[1];
  const core = receipts(shard("core")),
    extended = receipts(shard("extended")),
    kinds = [...new Set([...core, ...extended].map((row) => row.kind))].sort();
  const manager = JSON.parse(
    text(join(shard("extended") ?? "", "reference-efficiency-manager.json")) ?? "null",
  ) as {
    load: { path: string; text: string | null }[];
    spans: { operation: string; phase: string; startedAt: number; endedAt: number }[];
  } | null;
  const longest: Record<string, { operation: string; ms: number }> = {};
  for (const span of manager?.spans ?? []) {
    const ms = Math.round(span.endedAt - span.startedAt);
    if (ms > (longest[span.phase]?.ms ?? -1))
      longest[span.phase] = { operation: span.operation, ms };
  }
  const cleanups = ["core", "extended"].map((name) =>
    receipts(shard(name), "reference-pool-fixture.json").findLast((row) => row.kind === "cleanup"),
  );
  return {
    exit,
    passedLine: /^Reference pool proof passed \(.*\)\.$/m.exec(log)?.[0] ?? null,
    kinds,
    // #4047: every reading of the status after the interrupted grant, refusals included.
    crashReconciled: core
      .filter((row) => row.label === "REFERENCE_ACCESS_CRASH_RECONCILED")
      .map((row) => ({ attempt: row.attempt, refusal: row.refusal?.code ?? null })),
    crashAdopted: core.some((row) => row.kind === "access-adopted"),
    // #4048: the step that used to time out, the one after it, and the manager's longest lock spans.
    concurrentRefreshMs: extended.find((row) => row.step === "concurrent-refresh")?.ms ?? null,
    afterConcurrentRefresh: extended.some((row) => row.step === "copy-roots-created"),
    lastEfficiencyStep: extended.findLast((row) => row.kind === "efficiency")?.step ?? null,
    managerRequests: manager?.spans.length ?? null,
    managerLongest: longest,
    managerLoad: manager?.load ?? null,
    cleanupClean: cleanups.every(
      (row) =>
        row !== undefined &&
        !row.errors.length &&
        !row.mounted.length &&
        Object.values(row.loops).every((held) => held === false),
    ),
    failure:
      exit === 0
        ? null
        : {
            assertions: [...new Set(log.match(/\bREFERENCE_[A-Z0-9_]+/g) ?? [])].slice(-4),
            changing: /code\\?": \\?"changing/.test(log),
            clientTimeout: /outcome is unknown|ABORT_ERR/.test(log),
          },
  };
}

/** Why a run does not count, or nothing. `normal` is the job's own proof, which has just passed. */
export function poolRunProblems(run: ReturnType<typeof assessPoolRun>, normal: string[]): string[] {
  const missing = normal.filter(
    (kind) => kind !== "worktree-release-deferred" && !run.kinds.includes(kind),
  );
  return [
    ...(run.exit === 0 && run.passedLine ? [] : [`proof exited ${run.exit}`]),
    ...(missing.length ? [`receipts missing: ${missing.join(", ")}`] : []),
    ...(run.crashReconciled.at(-1)?.refusal === null && run.crashAdopted
      ? []
      : ["#4047: REFERENCE_ACCESS_CRASH_RECONCILED was not reached and passed"]),
    ...(run.concurrentRefreshMs !== null && run.afterConcurrentRefresh
      ? []
      : ["#4048: REFERENCE_EFFICIENCY_CONCURRENT_REFRESH_ONE_ROOT was not reached and passed"]),
    ...(run.managerRequests ? [] : ["#4048: no manager lock timings"]),
    ...(run.cleanupClean ? [] : ["the fixture did not release its mounts and loops"]),
  ];
}

/** #2819's load: two niced CPU spinners and one repeated 256 MiB fsynced write. Each ends by itself. */
export function startLoad(dir: string, seconds: number) {
  const file = join(dir, "evidence-5964-load.bin"),
    writes = join(dir, "evidence-5964-load.count");
  writeFileSync(writes, "");
  const spawn = (...argv: string[]) =>
    Bun.spawn(["timeout", "--kill-after=5", String(seconds), ...argv], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    });
  const children = [
    ...[0, 1].map(() => spawn("nice", "-n", "5", "sh", "-c", "while :; do :; done")),
    spawn(
      "sh",
      "-c",
      'while dd if=/dev/urandom of="$0" bs=1M count=256 conv=fsync status=none; do echo >> "$1"; done',
      file,
      writes,
    ),
  ];
  /** How many load groups, not only their `timeout`, took the signal: a write can outlive that while it flushes. */
  const signal = (name: NodeJS.Signals | 0) =>
    children.filter((child) => {
      try {
        return process.kill(-child.pid, name);
      } catch {
        // `timeout` leads its own group. No such group: it is empty, or `timeout` has only just started.
        return child.exitCode === null && !child.signalCode && (child.kill(name), true);
      }
    }).length;
  return {
    signal,
    running: () => children.filter((child) => child.exitCode === null && !child.signalCode).length,
    writes: () => statSync(writes).size,
    /** Whether every load process ended. */
    async stop() {
      signal("SIGTERM");
      const until = Date.now() + LIMITS.reap;
      while (signal(0) && Date.now() < until) await Bun.sleep(50);
      const ended = signal(0) === 0;
      if (!ended) signal("SIGKILL");
      rmSync(file, { force: true });
      rmSync(writes, { force: true });
      return ended;
    },
  };
}

const POOL_CONTAINERS = ["docker", "ps", "-aq", "--filter", "name=^brain-kit-refpool-"];
const leftovers = () => ({
  containers: output(POOL_CONTAINERS).split("\n").filter(Boolean),
  loops: [2428, 2429, 2430, 2431].filter((minor) => existsSync(`/sys/block/loop${minor}`)),
});

/** `test` replaces what needs the hosted runner, for the unprivileged checks of the failure paths. */
export async function pool(
  stepStart: number,
  test: {
    base?: string;
    argv?: string[];
    limits?: Limits;
    free?: () => number;
    who?: Record<string, unknown>;
    left?: typeof leftovers;
  } = {},
) {
  const base = test.base ?? join(ROOT, "tmp/reference-pool-proof"),
    argv = test.argv ?? [process.execPath, join(ROOT, "scripts/prove-reference-pool.ts")],
    limits = test.limits ?? LIMITS,
    free = test.free ?? freeBytes,
    left = test.left ?? leftovers,
    dir = join(base, "evidence-4047-4048"),
    began = Date.now();
  mkdirSync(dir, { recursive: true });
  const runs: Record<string, unknown>[] = [];
  const save = (state: string) =>
    writeFileSync(join(dir, "summary.json"), JSON.stringify({ state, who, runs }, null, 2));
  const who = test.who ?? identity();
  say("identity", { mode: "pool", normalProofSeconds: (began - stepStart) / 1000, ...who });
  const normal = readdirSync(base)
    .filter((name) => /^run-pool-(?!core-|extended-)/.test(name))
    .flatMap((name) => receipts(join(base, name)))
    .map((row) => row.kind);
  if (!normal.includes("passed")) throw Error("EVIDENCE_NORMAL_PROOF_MISSING");
  const refused = budgetProblem(began, stepStart, limits.run, free(), limits);
  if (refused) throw Error(`${refused}, before run 1`);
  // A cancelled step may be killed soon after its first signal, so what must happen happens here:
  // the load is in its own groups and would otherwise outlive this process.
  const cancel = new AbortController(),
    signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let load: ReturnType<typeof startLoad> | undefined;
  const interrupt = (signal: NodeJS.Signals) => {
    load?.signal("SIGKILL");
    save("cancelled");
    cancel.abort(signal);
  };
  for (const signal of signals) process.on(signal, interrupt);
  load = startLoad(dirname(base), Math.ceil((stepStart + limits.step - began) / 1000));
  let passed = 0,
    loadEnded = false;
  try {
    // Consecutive means the first failure ends the collection.
    for (let run = 1; run <= RUNS; run++) {
      if (cancel.signal.aborted) break;
      const freeBefore = free(),
        writesBefore = load.writes(),
        loadBefore = text("/proc/loadavg"),
        problem = budgetProblem(Date.now(), stepStart, limits.run, freeBefore, limits);
      if (problem) throw Error(`${problem}, before run ${run}`);
      const log = join(dir, `run-${String(run).padStart(2, "0")}.log`);
      const result = await bounded(argv, log, limits.run, limits, free, cancel.signal);
      const facts = assessPoolRun(result.text, result.exit),
        remained = left(),
        retained = treeBytes(base),
        writes = load.writes() - writesBefore,
        problems = [
          ...poolRunProblems(facts, [...new Set(normal)]),
          ...(result.stopped ? [`stopped at ${result.stopped}`] : []),
          ...(remained.containers.length || remained.loops.length
            ? ["containers or loop devices remained"]
            : []),
          ...(retained > limits.retained ? [`${retained} bytes of evidence retained`] : []),
          ...(load.running() === 3 && writes > 0 ? [] : ["the load did not run throughout"]),
        ];
      const { kinds, ...shown } = facts;
      const row = {
        run,
        seconds: result.seconds,
        problems,
        load: { before: loadBefore, after: text("/proc/loadavg"), running: load.running(), writes },
        freeBytes: freeBefore,
        retainedBytes: retained,
        left: remained,
        receiptKinds: kinds.length,
        ...shown,
      };
      runs.push(row);
      save("collecting");
      say("pool-run", row);
      if (problems.length) {
        console.log(result.text.split("\n").slice(-80).join("\n").slice(-65_536));
        if (remained.containers.length) output(["docker", "rm", "--force", ...remained.containers]);
        throw Error(`EVIDENCE_POOL_RUN_FAILED run ${run}: ${problems.join("; ")}`);
      }
      passed++;
    }
  } finally {
    loadEnded = await load.stop();
    save(cancel.signal.aborted ? "cancelled" : passed === RUNS && loadEnded ? "passed" : "failed");
    say("pool-summary", {
      passed,
      required: RUNS,
      loadEnded,
      cancelled: cancel.signal.reason ?? null,
      seconds: (Date.now() - began) / 1000,
    });
    for (const signal of signals) process.off(signal, interrupt);
  }
  if (cancel.signal.aborted) throw Error(`EVIDENCE_CANCELLED by ${cancel.signal.reason}`);
  if (!loadEnded) throw Error("EVIDENCE_LOAD_NOT_STOPPED");
}

if (import.meta.main) {
  try {
    await pool(Number(process.argv[2]));
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
