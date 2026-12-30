/**
 * A trusted local turn's worker on a machine that cannot isolate one (#3137,
 * docs/decisions/local-development-mode.md §4). It has the developer's own
 * file, process and network access. What this module still provides: private
 * temporary directories, a filtered environment, the per-process limits and
 * cgroup the machine offers, protocol pipes, and ownership of every process
 * the worker started until its close. It is never a fallback: only a sandbox
 * the local-mode admission marked `unconfined` reaches it.
 */
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import { WORKER_EGRESS_DIR } from "./egress-paths.js";
import { conformingPrivateSocket, verifyPrivateSocketDirectory } from "./private-socket-dir.js";
import { PROVIDER_RELAY_SOCKET_NAME, relayedProviderKeyNames } from "./provider-relay.js";
import { readProcStat } from "./proc-identity.js";
import { SECRET_RELAY_SOCKET_NAME } from "./secret-relay.js";
import type { WorkerCgroup } from "./worker-cgroup.js";
import { WORKER_SCRATCH, WORKER_STATE } from "./worker-constants.js";
import { workerEnvironmentArgs } from "./worker-environment.js";
import { WorkerIdentityCleanupError } from "./worker-identity.js";
import type { LaunchedWorker, WorkerLaunch, WorkerStateHandle } from "./worker-launcher.js";
import { prlimitArgs, type WorkerLimitReport, type WorkerLimitsPlan } from "./worker-limits.js";
import { createWorkerPipesSteps, type createWorkerPipes } from "./worker-pipes.js";
import type { WorkerSteps } from "./worker-steps.js";
import { WORKER_EMPTY_HOME, WORKER_XDG_DIRS, WORKER_XDG_HOME } from "./worker-xdg.js";

const PREFIX = "brain-local-worker-";
/** How long a close repeats its kill, or a freeze its stop, before it says the end or the pause is unconfirmed. */
const CONFIRM_MS = 5_000;
const FATAL_OOM_WINDOW_MS = 1_000;
const SETPRIV_PATHS = ["/usr/bin/setpriv", "/bin/setpriv"];

/**
 * `RLIMIT_NPROC` counts every process of the account outside a user
 * namespace, so applying it here would stop the developer's own programs from
 * counting against the worker, or the worker from starting at all.
 */
export const UNCONFINED_NPROC_REASON =
  "without a user namespace the kernel counts every process of this account, so the limit is not applied";

/**
 * The plan an unconfined worker really gets.
 *
 * @experimental Backend toolkit (#3137); may change before 1.0.
 */
export function unconfinedLimitsPlan(plan: WorkerLimitsPlan): WorkerLimitsPlan {
  const applied = plan.rlimits.some((entry) => entry.limit === "processes");
  const byRlimit = (entry: { limit: string; source: string }) =>
    entry.limit === "processes" && entry.source === "rlimit";
  return {
    ...plan,
    // Without prlimit these limits are absent, never a reason to refuse a turn the developer allowed.
    rlimits: plan.prlimit ? plan.rlimits.filter((entry) => entry.limit !== "processes") : [],
    status: applied
      ? {
          enforced: plan.status.enforced.filter((entry) => !byRlimit(entry)),
          absent: [
            ...plan.status.absent.filter((entry) => !byRlimit(entry)),
            { limit: "processes", source: "rlimit", reason: UNCONFINED_NPROC_REASON },
          ],
        }
      : plan.status,
  };
}

const pidNamespace = (): string =>
  readlinkSync("/proc/self/ns/pid").replace(/^pid:\[(\d+)\]$/, "$1");

/** The server process that owns a private root: its namespace, PID and start time, so a reused PID never matches. */
const OWNER_FILE = "server";
const serverIdentity = (): string =>
  `${pidNamespace()} ${process.pid} ${readProcStat(process.pid)!.start}`;

/** Removes what a server of this account and process namespace left behind when it died. */
function removeAbandoned(base: string): void {
  for (const name of readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    const path = join(base, name);
    try {
      const info = lstatSync(path);
      if (!info.isDirectory() || info.uid !== process.getuid!()) continue;
      const [namespace, pid, start] = readFileSync(join(path, OWNER_FILE), "utf8").split(" ");
      if (namespace !== pidNamespace() || readProcStat(Number(pid))?.start === start) continue;
      removeTree(path);
    } catch {
      /* Another server may be creating or removing it. */
    }
  }
}

/**
 * This worker's private root. A chat's turns reuse one name, because its paths
 * can reach the model; a worker of no chat gets a random one. A name still
 * held, by a worker that is ending or by another account, is never shared.
 */
function createRoot(base: string, brain: string, chatKey: string | undefined): string {
  const name =
    PREFIX +
    createHash("sha256")
      .update(JSON.stringify([process.getuid!(), brain, chatKey ?? randomUUID()]))
      .digest("hex")
      .slice(0, 20);
  for (let at = 1; at <= 16; at++) {
    const root = join(base, at === 1 ? name : `${name}-${at}`);
    try {
      mkdirSync(root, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    writeFileSync(join(root, OWNER_FILE), serverIdentity(), { mode: 0o600 });
    return root;
  }
  throw new Error(`no private temporary directory is free under ${base}`);
}

function removeTree(path: string): void {
  // The empty home is read-only by design; its parent decides whether it can go.
  try {
    chmodSync(join(path, basename(WORKER_EMPTY_HOME)), 0o700);
  } catch {
    /* Not created, or already gone. */
  }
  rmSync(path, { recursive: true, force: true });
}

/** `PF_KTHREAD`: a kernel thread never has an environment, and no worker starts one. */
const KERNEL_THREAD = 0x00200000;

/** How often one reading lists the process table again before it leaves the newest processes unsettled. */
const LISTINGS = 8;

/** One reading of the process table: what this launch owns, and what could not be told yet. */
interface OwnedProcesses {
  readonly owned: number[];
  /** Those of them that were not stopped when read. One can still have forked since, even one that is gone now. */
  readonly running: number[];
  /**
   * Processes that could not be told apart yet: begun since the worker with no
   * environment to read, because each is replacing its program or ending, or
   * begun during the reading itself. Neither a claim nor a clearance, so they
   * are never signalled, and an end is never confirmed while one remains.
   */
  readonly unsettled: number[];
}

/**
 * Live processes this launch owns: its session, any whose environment names
 * its private root, as every tool's does, and whatever those have started.
 * Without a cgroup, one that left all three before any reading is not known.
 *
 * `known` keeps the start time of each one found. A child without the
 * environment is known only through its parent, so it would be lost while it
 * is still ending once that parent has gone.
 *
 * During an `execve` the kernel shows an empty environment until the new
 * program's is in place. A child that has just left the session would then
 * match nothing, so that moment is reported as unsettled, never as absent.
 *
 * A process can also fork and end between being listed and being read. So a
 * reading is complete only once a new listing holds nothing unread.
 */
export function ownedProcesses(
  leader: number,
  /** The leader's kernel start time: nothing older can be its child. */
  since: bigint,
  root: string,
  known: Map<number, string>,
  proc = "/proc",
): OwnedProcesses {
  const mark = Buffer.from(`=${root}/`);
  const uid = process.getuid!();
  const owned = new Set<number>(),
    unsettled = new Set<number>(),
    children = new Map<number, number[]>(),
    starts = new Map<number, string>(),
    stopped = new Set<number>();
  const read = new Set<string>();
  const unread = () => readdirSync(proc).filter((name) => /^\d+$/.test(name) && !read.has(name));
  const examine = (name: string): void => {
    read.add(name);
    const pid = Number(name);
    if (pid === process.pid) return;
    try {
      if (statSync(`${proc}/${name}`).uid !== uid) return;
      const fields = () => {
        const line = readFileSync(`${proc}/${name}/stat`, "utf8");
        return line.slice(line.lastIndexOf(")") + 2).split(" ");
      };
      const seen = fields(),
        [state, parent, , session, , , flags] = seen,
        start = seen[19]!;
      if (state === "Z" || state === "X") return;
      starts.set(pid, start);
      if (state === "T" || state === "t") stopped.add(pid);
      children.set(Number(parent), [...(children.get(Number(parent)) ?? []), pid]);
      if (Number(session) === leader || known.get(pid) === start) {
        owned.add(pid);
        return;
      }
      const environment = readFileSync(`${proc}/${name}/environ`);
      if (environment.includes(mark)) owned.add(pid);
      else if (!environment.length && !(Number(flags) & KERNEL_THREAD)) {
        // Fields 50 and 51 bound the environment, equal when a program really was started with none.
        // They are equal for a moment while it loads too, but field 26, its code, is set only after.
        const now = fields();
        const none = now[23] !== "0" && now[48] !== "0" && now[47] === now[48];
        if (!none && BigInt(start) >= since) unsettled.add(pid);
      }
    } catch {
      /* It has already gone, or it is not ours to read. */
    }
  };
  let names = unread();
  for (let at = 0; names.length && at < LISTINGS; at++) {
    names.forEach(examine);
    names = unread();
  }
  for (const name of names) unsettled.add(Number(name));
  // A set visits what is added while it is walked.
  for (const pid of owned) for (const child of children.get(pid) ?? []) owned.add(child);
  for (const pid of owned) known.set(pid, starts.get(pid)!);
  return {
    owned: [...owned],
    running: [...owned].filter((pid) => !stopped.has(pid)),
    unsettled: [...unsettled].filter((pid) => !owned.has(pid)),
  };
}

/** Processes in the worker's cgroup, which no child can leave unseen. */
function cgroupProcesses(cgroup: WorkerCgroup | undefined): number[] {
  if (!cgroup) return [];
  try {
    return readFileSync(join(cgroup.path, "cgroup.procs"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch {
    return [];
  }
}

const signalProcess = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(pid, signal);
  } catch {
    /* It has already gone. */
  }
};

/** Starts the worker. The caller has resolved `plan` and created `cgroup` from it. */
export function* launchUnconfinedWorkerSteps(
  input: WorkerLaunch,
  plan: WorkerLimitsPlan,
  cgroup: WorkerCgroup | undefined,
): WorkerSteps<LaunchedWorker> {
  const sandbox = input.sandbox;
  if (
    !sandbox?.unconfined ||
    sandbox.profile !== "governed" ||
    sandbox.restricted ||
    input.restricted ||
    input.maintenance ||
    input.transport ||
    input.startupView ||
    input.preparedOutput ||
    input.areaOutput
  )
    throw new Error("only an ordinary trusted local turn may run without isolation");
  // What only a mount could enforce is refused, never ignored. `readOnlyBrain` is no promise to the
  // user: it keeps the brain's own tool server, which trust already covers, from needing to write.
  if (
    sandbox.protection?.paths.length ||
    sandbox.providerMasks ||
    sandbox.inferenceRecipient ||
    sandbox.dataTree ||
    sandbox.worktrees ||
    sandbox.references
  )
    throw new Error("this turn needs protections that a worker without isolation cannot have");
  const brain = realpathSync(input.brainPath);
  if (sandbox.brain !== brain)
    throw new Error("the worker sandbox was resolved for another brain or envelope");
  if (!input.command[0] || !isAbsolute(input.command[0]))
    throw new Error("an absolute worker executable is required");
  const base = realpathSync(tmpdir());
  if (isWithin(brain, base))
    throw new Error("temporary storage must be outside the brain (TMPDIR)");
  removeAbandoned(base);
  const root = createRoot(base, brain, input.chatKey);
  const place = (path: string) => join(root, basename(path));
  const temp = join(root, "tmp");
  let pipes: ReturnType<typeof createWorkerPipes> | undefined;
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let since = 0n;
  const known = new Map<number, string>();
  const everyProcess = (): OwnedProcesses => {
    const found = child
      ? ownedProcesses(child.pid, since, root, known)
      : { owned: [], running: [], unsettled: [] };
    return { ...found, owned: [...new Set([...found.owned, ...cgroupProcesses(cgroup)])] };
  };
  /** Ends everything the worker started, then removes its private directories. */
  const close = async (): Promise<void> => {
    const deadline = performance.now() + CONFIRM_MS;
    for (;;) {
      const { owned, unsettled } = everyProcess();
      if (!owned.length && !unsettled.length) return;
      if (performance.now() > deadline)
        throw new WorkerIdentityCleanupError(
          `a local worker's processes did not end (${[...owned, ...unsettled].join(", ")})`,
          finish,
        );
      for (const pid of owned) signalProcess(pid, "SIGKILL");
      await Bun.sleep(10);
    }
  };
  let ended = false,
    stateHeld = false,
    removed = false;
  const removeWhenDone = () => {
    if (!ended || stateHeld || removed) return;
    removed = true;
    removeTree(root);
  };
  const finish = async (): Promise<void> => {
    await close();
    ended = true;
    cgroup?.remove();
    removeWhenDone();
  };
  try {
    for (const path of [WORKER_SCRATCH, WORKER_XDG_HOME, WORKER_EMPTY_HOME]) mkdirSync(place(path));
    mkdirSync(temp);
    let state: WorkerStateHandle | undefined;
    if (input.stateBytes !== undefined) {
      const path = place(WORKER_STATE);
      mkdirSync(path, { mode: 0o700 });
      input.populateState?.(path);
      stateHeld = true;
      const release = () => {
        stateHeld = false;
        removeWhenDone();
      };
      state = {
        root: path,
        // No quota backs this directory: only the filesystem's own free space bounds it.
        space() {
          const fs = statfsSync(path);
          return { total: fs.blocks * fs.bsize, free: fs.bavail * fs.bsize };
        },
        close: release,
        closeAsync: async () => release(),
      };
    }
    chmodSync(place(WORKER_EMPTY_HOME), 0o500);

    let egressDir: string | undefined;
    let relayedKeyNames: string[] = [];
    if (input.egress) {
      egressDir = verifyPrivateSocketDirectory(input.egress.proxyDir, "proxy.sock", brain, false);
      if (!egressDir)
        throw new Error("the host relay requires its private server-owned directory and socket");
      relayedKeyNames = relayedProviderKeyNames(egressDir);
    }
    const relay = (name: string): string | undefined => {
      const path = egressDir && join(egressDir, name);
      try {
        return path && conformingPrivateSocket(lstatSync(path), false) ? path : undefined;
      } catch {
        return undefined;
      }
    };
    const places: ReadonlyArray<readonly [string, string]> = [
      ...[WORKER_STATE, WORKER_SCRATCH, WORKER_XDG_HOME, WORKER_EMPTY_HOME].map(
        (path) => [path, place(path)] as const,
      ),
      ...(egressDir ? [[WORKER_EGRESS_DIR, egressDir] as const] : []),
    ];
    /** A value naming one of an isolated worker's fixed places names this worker's own instead. */
    const local = (value: string): string => {
      const found = places.find(([from]) => isWithin(from, value));
      return found ? found[1] + value.slice(found[0].length) : value;
    };
    const providerRelaySocket = relay(PROVIDER_RELAY_SOCKET_NAME),
      secretRelaySocket = relay(SECRET_RELAY_SOCKET_NAME);
    const setenv = workerEnvironmentArgs({
      env: input.env,
      ...(input.credentialEnv ? { credentialEnv: input.credentialEnv } : {}),
      turnProfile: true,
      transport: false,
      relayedKeyNames,
      ...(providerRelaySocket ? { providerRelaySocket } : {}),
      ...(secretRelaySocket ? { secretRelaySocket } : {}),
    });
    const env: Record<string, string> = {};
    for (let at = 0; at < setenv.length; at += 3) env[setenv[at + 1]!] = local(setenv[at + 2]!);
    for (const [name, path] of Object.entries(WORKER_XDG_DIRS)) {
      env[name] = local(path);
      mkdirSync(env[name]!, { recursive: true });
    }
    Object.assign(env, {
      BRAIN_WORKER_SCRATCH: place(WORKER_SCRATCH),
      TMPDIR: temp,
      PWD: brain,
    });

    pipes = yield* createWorkerPipesSteps();
    const setpriv = SETPRIV_PATHS.find((path) => existsSync(path));
    const argv = [
      // The worker must not outlive a server that dies without closing it.
      ...(setpriv ? [setpriv, "--pdeathsig", "KILL", "--"] : []),
      ...(plan.rlimits.length ? [plan.prlimit!, ...prlimitArgs(plan.rlimits), "--"] : []),
      ...input.command,
    ];
    child = Bun.spawn([process.execPath, Bun.resolveSync("./worker-entry", import.meta.dir)], {
      // The bootstrap replaces itself with `argv` and exactly `env`: no value is ever an argument.
      env: {
        BRAIN_WORKER_LAUNCH: JSON.stringify({
          argv,
          // The directory is entered only at the exec: the bootstrap itself never starts inside a repository Bun would configure from.
          unconfined: { env, cwd: brain },
          ...(cgroup ? { cgroup: cgroup.path } : {}),
        }),
      },
      stdin: pipes.child[0],
      stdout: pipes.child[1],
      stderr: pipes.child[2],
      detached: true,
    });
    // Not yet reaped, so it is still there to read; without a start time every process counts as later.
    since = BigInt(readProcStat(child.pid)?.start ?? 0);
    pipes.closeChild();
    const streams = pipes.streams();
    const spawned = child;

    let killed = false,
      final: WorkerLimitReport | undefined;
    const memory = { oom: 0, oomKill: 0, limitAt: -Infinity, killAt: -Infinity };
    const watchMemory = () => {
      if (!cgroup) return;
      const now = cgroup.memoryCounters(),
        at = performance.now();
      if (now.oom > memory.oom) memory.limitAt = at;
      if (now.oomKill > memory.oomKill) memory.killAt = at;
      Object.assign(memory, now);
    };
    const memoryWatch = cgroup ? setInterval(watchMemory, FATAL_OOM_WINDOW_MS / 4) : undefined;
    memoryWatch?.unref?.();
    const report = (exitCode?: number): WorkerLimitReport => {
      if (final) return final;
      const hits = cgroup?.hits() ?? [];
      if (exitCode !== 137 || killed) return { hits, fatal: false };
      watchMemory();
      const recent = performance.now() - FATAL_OOM_WINDOW_MS;
      return { hits, fatal: memory.limitAt >= recent && memory.killAt >= recent };
    };
    const exited = spawned.exited.then(async (code) => {
      clearInterval(memoryWatch);
      final = report(code);
      if (cgroup) final.peak = cgroup.peak();
      // The worker is over; whatever it left running goes with it.
      await finish();
      return code;
    });
    const kill = (signal: NodeJS.Signals = "SIGTERM") => {
      killed = true;
      if (signal === "SIGKILL") for (const pid of everyProcess().owned) signalProcess(pid, signal);
      signalProcess(-spawned.pid, signal);
    };
    /** True once every process has been seen stopped; throws, as an isolated worker's does, when that is not confirmed. */
    const freezeEach = () => {
      const deadline = performance.now() + CONFIRM_MS;
      while (readProcStat(spawned.pid)) {
        const { running, unsettled } = everyProcess();
        if (!running.length && !unsettled.length) return true;
        for (const pid of running) signalProcess(pid, "SIGSTOP");
        if (performance.now() > deadline)
          throw new Error("a local worker's processes did not confirm their frozen state");
        Bun.sleepSync(1);
      }
      return false;
    };
    const resumeEach = () => {
      if (!readProcStat(spawned.pid)) return false;
      for (const pid of everyProcess().owned) signalProcess(pid, "SIGCONT");
      return true;
    };
    return {
      ...streams,
      configurationRoot: brain,
      pid: spawned.pid,
      exited,
      released: pipes.released,
      limits: plan,
      limitReport: () => report(),
      freeze: () => (cgroup ? cgroup.freeze() : freezeEach()),
      resume: () => (cgroup ? cgroup.resume() : resumeEach()),
      kill,
      ...(state ? { state } : {}),
    };
  } catch (error) {
    stateHeld = false;
    pipes?.cleanup();
    void finish().catch(() => {
      /* The original failure is the launch's; the next launch removes an abandoned directory. */
    });
    throw error;
  }
}
