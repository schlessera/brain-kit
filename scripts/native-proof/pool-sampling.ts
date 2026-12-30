/** Pool status readings taken while a step of the reference pool proof runs. */
import type { NativePoolStatus } from "../../packages/host-runtime/src/server/native-brain-manager-protocol.js";

export interface PoolPeak {
  chargedBytes: number;
  pendingBytes: number;
}

/**
 * Run `work` and record the pool's peak charge and reservations meanwhile. The
 * next reading starts `intervalMs` after the last one was answered: the manager
 * runs one operation at a time, so readings sent on a fixed timer queue ahead of
 * the work when one takes longer than the interval, and push it past the
 * client's timeout (#4048).
 */
export async function samplePool<T>(
  read: () => Promise<Pick<NativePoolStatus, "accounting">>,
  work: () => Promise<T>,
  intervalMs = 50,
): Promise<{ value: T; peak: PoolPeak }> {
  const peak = { chargedBytes: 0, pendingBytes: 0 };
  let running = true;
  const sampling = (async () => {
    while (running) {
      const accounting = (await read().catch(() => null))?.accounting;
      if (accounting) {
        peak.chargedBytes = Math.max(peak.chargedBytes, accounting.chargedBytes);
        peak.pendingBytes = Math.max(peak.pendingBytes, accounting.pendingBytes);
      }
      await Bun.sleep(intervalMs);
    }
  })();
  try {
    return { value: await work(), peak };
  } finally {
    running = false;
    await sampling;
  }
}
