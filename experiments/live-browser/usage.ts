/** CPU and memory of a process and its descendants, from /proc. */
import { readdirSync, readFileSync } from "node:fs";

function read(pid: number) {
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ");
    const smaps = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
    return {
      parent: Number(fields[1]),
      ticks: Number(fields[11]) + Number(fields[12]),
      pssMb: Number(/^Pss:\s+(\d+)/m.exec(smaps)?.[1] ?? 0) / 1024,
    };
  } catch {
    return null;
  }
}

export function treeUsage(root: number) {
  const all = new Map(
    readdirSync("/proc")
      .filter((n) => /^\d+$/.test(n))
      .map((n) => [Number(n), read(Number(n))]),
  );
  const inTree = (pid: number): boolean =>
    pid === root || (pid > 1 && !!all.get(pid) && inTree(all.get(pid)!.parent));
  let ticks = 0;
  let pssMb = 0;
  let processes = 0;
  for (const [pid, usage] of all)
    if (usage && inTree(pid)) {
      ticks += usage.ticks;
      pssMb += usage.pssMb;
      processes++;
    }
  return { ticks, pssMb, processes };
}

/** Percent of one core used by the tree between two readings (100 ticks/s). */
export const corePercent = (from: number, to: number, seconds: number) => (to - from) / seconds;
