/**
 * Process identity and liveness checks via `/proc/<pid>/stat`, kept in a
 * leaf so SQLite write workers do not pull in governance or schema modules
 * just to read `SELF` or check `processAlive`. The line itself is read by the
 * host runtime's one stat reader (`readProcStat`, #4765, #5068), through its
 * own narrow entry rather than the runtime's barrel.
 */
import { readProcStat } from "@schlessera/brain-host-runtime/internal/proc-identity";

/**
 * The `starttime` field of `/proc/<pid>/stat`, which tells a reused pid apart
 * from the one that wrote a row. `null` when it cannot be read: the process is
 * gone, procfs is missing, or the line is malformed.
 */
export function processStart(pid: number): string | null {
  try {
    return readProcStat(pid)?.start ?? null;
  } catch {
    return null;
  }
}

/** Whether the process that wrote a row is still the one running under its pid. */
export function processAlive(pid: number, start: string): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const now = processStart(pid);
  // Without procfs a live pid is the best evidence there is.
  return now === null || now === start;
}

export const SELF = { pid: process.pid, start: processStart(process.pid) ?? "" };
