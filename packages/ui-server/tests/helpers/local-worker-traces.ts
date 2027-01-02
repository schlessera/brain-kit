/**
 * What a local turn's worker leaves on the machine, told apart from everything
 * else there (#3137). Other test files, other servers and the developer's own
 * programs share the process table and the temporary folder, so neither a
 * program's name nor a directory's says whose it is.
 */
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const LOCKS = ["bow", "stern"] as const;
const lock = (name: string) => `projects/${name}.lock`;

/**
 * A command that starts two programs and waits. Each holds a lock on a file of
 * its own in the turn's brain until it ends, because `flock --no-fork` becomes
 * the program. The first leaves the command's session, as a program that
 * daemonises does, before it takes its lock.
 */
export const LEAVES_TWO_CHILDREN = `setsid flock --no-fork ${lock("bow")} sleep 600 & flock --no-fork ${lock("stern")} sleep 601 & wait`;

/**
 * Which of the two still run in `brain`. The kernel answers by file, so this
 * reads no process table, and the answer is the same from outside a worker's
 * PID namespace.
 */
export function liveChildren(brain: string): string[] {
  return LOCKS.filter((name) => {
    const path = join(brain, lock(name));
    if (!existsSync(path)) return false;
    const { exitCode, stderr } = Bun.spawnSync(["flock", "--nonblock", path, "true"]);
    if (exitCode === 0) return false;
    if (exitCode === 1) return true;
    throw new Error(`flock answered ${exitCode} for ${lock(name)}: ${stderr}`);
  });
}

/** The private directories of this process's own workers without isolation; each names its server. */
export function localWorkerDirectories(): string[] {
  const own = `${/\d+/u.exec(readlinkSync("/proc/self/ns/pid"))![0]} ${process.pid} `;
  return readdirSync(tmpdir()).filter((name) => {
    if (!name.startsWith("brain-local-worker-")) return false;
    try {
      // tmp-path: reads a directory the server under test made there, just listed
      return readFileSync(join(tmpdir(), name, "server"), "utf8").startsWith(own);
    } catch {
      return false; // Another server's, which is making or removing it.
    }
  });
}
