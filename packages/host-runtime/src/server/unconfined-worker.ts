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
import { gone, readProcStat } from "./proc-identity.js";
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

/**
 * A start time that nothing started from now on is older than, in the clock ticks of `stat`, so
 * that a launch which fails before its worker's own start time is read still tells older programs
 * apart. `/proc/uptime` is the same clock in hundredths of a second, and Linux reports 100 ticks a
 * second on every platform Bun runs on; both are rounded down. A container can show its own, lower
 * uptime, and it may not be readable, so this server's start time is the least it can be.
 */
export function startBound(server: string, proc = "/proc"): bigint {
  const least = BigInt(server);
  try {
    const now = /^(\d+)\.(\d\d)\s/.exec(readFileSync(`${proc}/uptime`, "utf8"));
    const ticks = now ? BigInt(now[1]! + now[2]!) : 0n;
    return ticks > least ? ticks : least;
  } catch {
    return least;
  }
}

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
   * Processes that could not be told apart: begun since the worker with no
   * environment to read, because each is replacing its program or ending,
   * begun during the reading itself, or hidden from this account's reading.
   * Neither a claim nor a clearance, so they are never signalled, and an end
   * is never confirmed while one remains.
   */
  readonly unsettled: number[];
}

/**
 * Whether a process that could not be read may be this account's. The kernel
 * gives the directory of one that hides itself, as a key agent does, to root,
 * so permission to signal it decides then. Only a refusal, or its end, clears it.
 */
export const mayBeOurs =
  (proc: string, uid = process.getuid!()) =>
  (pid: number): boolean => {
    try {
      if (statSync(`${proc}/${pid}`).uid === uid) return true;
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return !gone(error) && (error as NodeJS.ErrnoException).code !== "EPERM";
    }
  };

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
 *
 * A failed read is absence only when it says that the process has ended. One
 * begun since the worker whose environment is hidden is cleared only by where
 * it hangs: an orphan is adopted by an ancestor of this server and by nothing
 * else, so any other live parent that is not the worker's shows an unrelated one.
 *
 * @throws When the process table itself cannot be listed.
 */
export function ownedProcesses(
  leader: number,
  /** The leader's kernel start time, or a bound taken before it started: nothing older can be its child. */
  since: bigint,
  root: string,
  known: Map<number, string>,
  proc = "/proc",
  ours: (pid: number) => boolean = mayBeOurs(proc),
): OwnedProcesses {
  const mark = Buffer.from(`=${root}/`);
  const owned = new Set<number>(),
    unsettled = new Set<number>(),
    hidden = new Set<number>(),
    parents = new Map<number, number>(),
    children = new Map<number, number[]>(),
    starts = new Map<number, string>(),
    stopped = new Set<number>();
  const read = new Set<string>();
  const unread = () => readdirSync(proc).filter((name) => /^\d+$/.test(name) && !read.has(name));
  const fields = (name: string): string[] => {
    const line = readFileSync(`${proc}/${name}/stat`, "utf8");
    const found = line.slice(line.lastIndexOf(")") + 2).split(" ");
    // Parent, session and start time.
    if ([1, 3, 19].some((at) => !/^\d+$/.test(found[at] ?? "")))
      throw new Error("Invalid process stat line");
    return found;
  };
  const examine = (name: string): void => {
    read.add(name);
    const pid = Number(name);
    let seen: string[];
    try {
      seen = fields(name);
    } catch (error) {
      if (pid !== process.pid && !gone(error) && (known.has(pid) || ours(pid))) unsettled.add(pid);
      return;
    }
    const [state, parent, , session, , , flags] = seen,
      start = seen[19]!;
    if (state === "Z" || state === "X") return;
    parents.set(pid, Number(parent));
    if (pid === process.pid) return;
    starts.set(pid, start);
    if (state === "T" || state === "t") stopped.add(pid);
    children.set(Number(parent), [...(children.get(Number(parent)) ?? []), pid]);
    // The session's number is free again once the session is over; a later leader's start time differs.
    const reused =
      starts.has(leader) && (known.get(leader) ?? starts.get(leader)) !== starts.get(leader);
    if ((Number(session) === leader && !reused) || known.get(pid) === start) {
      owned.add(pid);
      return;
    }
    if (Number(flags) & KERNEL_THREAD) return;
    try {
      const environment = readFileSync(`${proc}/${name}/environ`);
      if (environment.includes(mark)) owned.add(pid);
      else if (!environment.length) {
        // Fields 50 and 51 bound the environment, equal when a program really was started with none.
        // They are equal for a moment while it loads too, but field 26, its code, is set only after.
        const now = fields(name);
        const none = now[23] !== "0" && now[48] !== "0" && now[47] === now[48];
        if (!none && BigInt(start) >= since) unsettled.add(pid);
      }
    } catch (error) {
      if (!gone(error) && BigInt(start) >= since && ours(pid)) hidden.add(pid);
    }
  };
  let names = unread();
  // The leader first: whether its number is still its own decides the session rule.
  if (names.includes(String(leader))) examine(String(leader));
  names = names.filter((name) => !read.has(name));
  for (let at = 0; names.length && at < LISTINGS; at++) {
    names.forEach(examine);
    names = unread();
  }
  for (const name of names) unsettled.add(Number(name));
  // A set visits what is added while it is walked.
  for (const pid of owned) for (const child of children.get(pid) ?? []) owned.add(child);
  for (const pid of owned) known.set(pid, starts.get(pid)!);
  /** This server and everything above it, or undefined when that cannot be followed to the top. */
  const adopters = (() => {
    const line = new Set<number>();
    for (let at = process.pid; at !== 0;) {
      const up = parents.get(at);
      if (up === undefined || line.has(at)) return undefined;
      line.add(at);
      at = up;
    }
    return line;
  })();
  const elsewhere = (pid: number): boolean => {
    const parent = parents.get(pid)!,
      begun = starts.get(parent);
    return (
      adopters !== undefined &&
      !adopters.has(parent) &&
      begun !== undefined &&
      BigInt(begun) <= BigInt(starts.get(pid)!) &&
      !unsettled.has(parent) &&
      !hidden.has(parent)
    );
  };
  for (const pid of owned) hidden.delete(pid);
  // Clearing a parent can clear its children.
  for (let before = -1; before !== hidden.size;) {
    before = hidden.size;
    for (const pid of hidden) if (elsewhere(pid)) hidden.delete(pid);
  }
  return {
    owned: [...owned],
    running: [...owned].filter((pid) => !stopped.has(pid)),
    unsettled: [...unsettled, ...hidden].filter((pid) => !owned.has(pid)),
  };
}

/** Processes in the worker's cgroup, which no child can leave unseen. Throws when an existing one cannot be read. */
function cgroupProcesses(cgroup: WorkerCgroup | undefined): number[] {
  if (!cgroup) return [];
  try {
    return readFileSync(join(cgroup.path, "cgroup.procs"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch (error) {
    if (gone(error) || (error as NodeJS.ErrnoException).code === "ENODEV") return [];
    throw error;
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
  /** Reads the process table; a test gives one that fails. */
  processes: typeof ownedProcesses = ownedProcesses,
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
  /** What was found, and in `failures` what could not be read: then nothing here says that the rest is gone. */
  const everyProcess = (): OwnedProcesses & { failures: string[] } => {
    const failures: string[] = [];
    const attempt = <T>(what: string, from: () => T, otherwise: T): T => {
      try {
        return from();
      } catch (error) {
        const { code, name } = error as NodeJS.ErrnoException;
        failures.push(`${what} could not be read (${code ?? name})`);
        return otherwise;
      }
    };
    const none: OwnedProcesses = { owned: [], running: [], unsettled: [] };
    const found = attempt(
      "the process table",
      () => (child ? processes(child.pid, since, root, known) : none),
      none,
    );
    const members = attempt("its cgroup", () => cgroupProcesses(cgroup), []);
    return { ...found, owned: [...new Set([...found.owned, ...members])], failures };
  };
  /** Ends everything the worker started, then removes its private directories. */
  const close = async (): Promise<void> => {
    const deadline = performance.now() + CONFIRM_MS;
    for (;;) {
      const { owned, unsettled, failures } = everyProcess();
      if (!owned.length && !unsettled.length && !failures.length) return;
      if (performance.now() > deadline)
        throw new WorkerIdentityCleanupError(
          `the end of a local worker is not confirmed: ${[
            ...(owned.length ? [`still running: ${owned.join(", ")}`] : []),
            ...(unsettled.length
              ? [`may be its own, and could not be told apart: ${unsettled.join(", ")}`]
              : []),
            ...failures,
          ].join("; ")}`,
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
  /** Rejects while the end is not confirmed; the reconciler then calls it again. */
  const finish = async (): Promise<void> => {
    if (ended) return;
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
    // Before the start, so that no failure after it leaves the worker without a bound.
    since = startBound(readProcStat(process.pid)!.start);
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
    const spawned = child;
    // Once it is reaped its number is free, so a later leader is another program even if this start time was never read.
    const reaped = () => void (known.has(spawned.pid) || known.set(spawned.pid, "reaped"));
    void spawned.exited.then(reaped, reaped);
    // Not yet reaped, so it is still there to read.
    const begun = readProcStat(spawned.pid)?.start;
    if (begun) {
      known.set(spawned.pid, begun);
      since = BigInt(begun);
    }
    pipes.closeChild();
    const streams = pipes.streams();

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
        const { running, unsettled, failures } = everyProcess();
        if (!running.length && !unsettled.length && !failures.length) return true;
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
      /* The launch's owner calls it again, below; the next server removes an abandoned directory. */
    });
    if (!child) throw error;
    // Something started, and nothing here waits for its end: an ordinary error would say it had ended.
    throw Object.assign(
      new WorkerIdentityCleanupError(
        `a local worker's launch failed after it had started: ${error instanceof Error ? error.message : String(error)}`,
        finish,
      ),
      { cause: error },
    );
  }
}
