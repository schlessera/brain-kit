import { vi } from "bun:test";

/**
 * Observe deferred effects of an in-memory operation before asserting that
 * nothing else happened. Let response reactions schedule their timers, run
 * those timers, then observe any promises the callbacks started.
 */
export async function withQueuedCallbacks(action: () => void | Promise<void>) {
  vi.useFakeTimers();
  try {
    await action();
    await new Promise<void>((resolve) => setImmediate(resolve));
    vi.runOnlyPendingTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    vi.useRealTimers();
  }
}
