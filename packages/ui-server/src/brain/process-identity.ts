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

export const SELF = { pid: process.pid, start: processStart(process.pid) ?? "" };

/**
 * Probes the kernel directly (`kill(pid, 0)` + `/proc/<pid>/stat`) without
 * short-circuiting on `SELF`. Used for child worker verification/reaping where
 * the target is never trusted to be the coordinator itself (#5068).
 */
export function verifyProcessLiveness(pid: number, start: string): boolean | null {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  let now: string | null;
  try {
    now = readProcStat(pid)?.start ?? null;
  } catch (error) {
    // A read error carries its errno; a malformed line does not.
    if (!(error as NodeJS.ErrnoException).code) return null;
    now = null;
  }
  // Without procfs a live pid is the best evidence there is.
  return now === null || now === start;
}

/**
 * Whether the process that wrote a row is still the one running under its
 * pid: `true` for a confirmed match (including `SELF` when procfs supplied a
 * start time at init), or a live pid with no readable procfs; `false` once it
 * is gone or its start time differs; `null` when its stat line cannot be
 * parsed. An unknown process is neither dead nor confirmed: it keeps every
 * lease, gate and row, and is never signalled (#5068). It ends by itself,
 * since a process that exits fails the probe.
 */
export function processLiveness(pid: number, start: string): boolean | null {
  if (SELF.start !== "" && pid === SELF.pid && start === SELF.start) return true;
  return verifyProcessLiveness(pid, start);
}

/** Whether the process may still be the one that wrote a row: alive or unknown (`processLiveness`). */
export function processAlive(pid: number, start: string): boolean {
  return processLiveness(pid, start) !== false;
}
