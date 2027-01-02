/** Server-owned process control, restricted to one verified worker PID namespace. */
import { readFileSync, readlinkSync, readdirSync, realpathSync } from "node:fs";
import { parseProcStat, procTasks, readProcStat } from "./proc-identity.js";

type Task = { pid: number; parent: number; start: string; namespace?: string; state: string };

/**
 * A process, or undefined once it is gone. The kernel shows the namespace of
 * another user's process, or of one that is not dumpable, to nobody else. Such
 * a process is alive and still has a parent, so it is returned without one.
 */
function task(pid: number): Task | undefined {
  try {
    const stat = parseProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return {
      pid,
      parent: stat.parent,
      start: stat.start,
      state: stat.state,
      namespace: readNamespace(pid),
    };
  } catch {
    return undefined;
  }
}

function readNamespace(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/ns/pid`);
  } catch (error) {
    if (["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
    throw error;
  }
}

type Member = { pid: number; start: string };
const STOPPED = ["T", "t", "Z", "X"];

/** Whether every thread of a process is stopped or gone. The leader alone can stop, or exit, before its threads. */
function stopped(entry: Member): boolean {
  if (readProcStat(entry.pid)?.start !== entry.start) return true;
  return procTasks(entry.pid).every((id) => {
    const state = readProcStat(entry.pid, id)?.state;
    return state === undefined || STOPPED.includes(state);
  });
}

/**
 * One scan of every process, and which of them belong to the tree. A process
 * that was listed but had gone when it was read may have left a child behind
 * the listing, so such a scan is not complete. One an earlier scan of the same
 * stop read as an outsider does not count: only its own exit is new.
 *
 * Known outsiders are read last, and the members found before them are stopped
 * first. Otherwise a process that hands over to a successor and exits lives
 * shorter than the read of a busy host, and outruns every scan. The order
 * proves nothing by itself: every process is still read after the one listing.
 */
function treeScan<T extends Member>(
  read: (pid: number) => T | undefined,
  select: (processes: T[]) => T[],
  stop: (members: T[]) => void,
) {
  let outsiders = new Set<number>();
  return () => {
    let complete = true;
    const processes: T[] = [];
    const listed = readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
      .map(Number);
    for (const pid of listed) {
      if (outsiders.has(pid)) continue;
      const value = read(pid);
      if (value) processes.push(value);
      else if (!readProcStat(pid)) complete = false;
    }
    if (outsiders.size > 0) {
      const found = select(processes);
      if (!found.every(stopped)) stop(found);
    }
    for (const pid of listed) {
      const value = outsiders.has(pid) ? read(pid) : undefined;
      if (value) processes.push(value);
    }
    const members = select(processes);
    outsiders = new Set(processes.map((entry) => entry.pid));
    for (const entry of members) outsiders.delete(entry.pid);
    return { members, complete };
  };
}

/**
 * Stops a whole process tree. True only after a scan that began once every
 * member it finds had already stopped: a member that forked before its stop
 * arrived left a child that such a scan still finds (#4400). An empty tree is
 * no confirmation while its root lives, because the root may still be forking.
 */
function settleTree(tree: {
  alive(): boolean;
  scan(): { members: Member[]; complete: boolean };
  stop(members: Member[]): void;
}): boolean {
  const deadline = Date.now() + 5_000;
  const key = (entry: Member) => `${entry.pid}:${entry.start}`;
  let settled = new Set<string>();
  for (;;) {
    const { members: seen, complete } = tree.scan();
    if (!tree.alive()) return false;
    if (
      complete &&
      seen.length > 0 &&
      seen.every((entry) => settled.has(key(entry)) && stopped(entry))
    )
      return true;
    tree.stop(seen);
    // Polls only the members already seen; the next scan looks for others.
    do {
      if (Date.now() >= deadline)
        throw new Error("Worker process tree did not confirm its frozen state");
      if (seen.length > 0 && seen.every(stopped)) break;
      Bun.sleepSync(1);
    } while (seen.length > 0);
    settled = new Set(seen.map(key));
  }
}

/**
 * Stop and resume through the identity broker, whose helper signals a worker
 * of another UID. The helper compares PIDs across its own scans, so a child
 * forked during its last one can escape its receipt. This process cannot
 * signal that worker, but it can read its tree, so it checks the receipt
 * itself. A host that hides other users' processes gives no confirmation.
 */
export function createBrokerFreezer(pid: number, signal: (name: "STOP" | "CONT") => void) {
  let root: Member | undefined;
  try {
    const stat = readProcStat(pid);
    root = stat && { pid, start: stat.start };
  } catch {
    /* Another user's processes are hidden here. */
  }
  const alive = () => {
    const now = readProcStat(pid);
    return now?.start === root?.start && !["Z", "X"].includes(now?.state ?? "X");
  };
  return {
    freeze(): boolean | void {
      if (!root) {
        signal("STOP");
        return;
      }
      if (!alive()) return false;
      const stop = () => signal("STOP");
      return settleTree({
        alive,
        scan: treeScan(
          (id) => {
            const stat = readProcStat(id);
            return stat && { pid: id, parent: stat.parent, start: stat.start };
          },
          (processes) => {
            // Bubblewrap's PID-1 reaper is the root and is trusted, not part of the agent.
            const tree = new Set([pid]);
            for (let size = 0; size !== tree.size;) {
              size = tree.size;
              for (const entry of processes) if (tree.has(entry.parent)) tree.add(entry.pid);
            }
            return processes.filter((entry) => entry.pid !== pid && tree.has(entry.pid));
          },
          stop,
        ),
        stop,
      });
    },
    resume(): boolean {
      signal("CONT");
      return true;
    },
  };
}

/** Never signals a host process or a recycled PID. The launcher supplies bubblewrap's sole child. */
export function createWorkerFreezer(pid: number) {
  const root = task(pid),
    host = readlinkSync("/proc/self/ns/pid");
  if (!root?.namespace)
    return {
      freeze() {
        return false;
      },
      resume() {
        return false;
      },
    };
  if (root.namespace === host)
    throw new Error("Worker freeze requires a verified private PID namespace");
  // bubblewrap's trusted PID-1 reaper must handle parent death even while the
  // agent is frozen. Stopping it leaves SIGTERM pending on host interruption.
  let reaper = false;
  try {
    reaper =
      readFileSync(`/proc/${pid}/status`, "utf8")
        .match(/^NSpid:\s+(.+)$/m)?.[1]
        ?.trim()
        .split(/\s+/)
        .at(-1) === "1" && readlinkSync(`/proc/${pid}/exe`) === realpathSync(Bun.which("bwrap")!);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error as NodeJS.ErrnoException).code === "ESRCH"
    )
      return {
        freeze() {
          return false;
        },
        resume() {
          return false;
        },
      };
    throw error;
  }
  let frozen: Task[] = [];
  // A process never changes its own PID namespace, but one that runs an unreadable program hides it.
  const current = (entry: Task) => {
    const now = task(entry.pid);
    if (now?.start !== entry.start) return undefined;
    const differs = now.namespace && entry.namespace && now.namespace !== entry.namespace;
    return differs ? undefined : now;
  };
  const signal = (entry: Task, name: NodeJS.Signals) => {
    if (!current(entry)) return false;
    try {
      process.kill(entry.pid, name);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  };
  function members(tasks: Task[]): Task[] {
    if (!current(root!)) return [];
    const found = new Map(
      tasks
        .filter((entry) => entry.namespace === root!.namespace)
        .map((entry) => [entry.pid, entry]),
    );
    // Children may enter nested PID namespaces, or hide theirs; their verified ancestry still belongs to this worker.
    let added = true;
    while (added) {
      added = false;
      for (const entry of tasks)
        if (!found.has(entry.pid) && found.has(entry.parent)) {
          found.set(entry.pid, entry);
          added = true;
        }
    }
    return [...found.values()].filter((entry) => !reaper || entry.pid !== root!.pid);
  }
  return {
    freeze() {
      const stop = (seen: Member[]) => {
        for (const entry of seen as Task[]) {
          if (!frozen.some((prior) => prior.pid === entry.pid && prior.start === entry.start))
            frozen.push(entry);
          signal(entry, "SIGSTOP");
        }
      };
      return settleTree({
        alive: () => current(root!) !== undefined,
        scan: treeScan(task, members, stop),
        stop,
      });
    },
    resume() {
      let acknowledged = false;
      for (const entry of frozen) acknowledged = signal(entry, "SIGCONT") || acknowledged;
      frozen = [];
      return acknowledged;
    },
  };
}
