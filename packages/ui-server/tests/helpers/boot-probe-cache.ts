import { workerHostBoundary, type WorkerHostProbe } from "@schlessera/brain-host-runtime/internal";
import { spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";

// Reuse one verified ordinary host probe across repeated fake-backend
// createApp() boots in the same process, scoped via AsyncLocalStorage
// strictly to createApp() boot and bypassed whenever a test replaces the seam
// or supplies custom worker-host limits.
const bootProbeScope = new AsyncLocalStorage<boolean>();
const originalWorkerHostProbe = workerHostBoundary.probe;
const cachedOrdinaryProbes = new Map<string, WorkerHostProbe>();
let probeObserverRefs = 0;
let probeObserver: ReturnType<typeof spyOn<typeof workerHostBoundary, "probe">> | undefined;

const WORKER_PROBE_ENV_KEYS = [
  "BRAIN_UI_WORKER_STATE_BYTES",
  "BRAIN_UI_TURN_TEMP_BYTES",
  "BRAIN_UI_WORKER_UID",
  "BRAIN_EXEC_WRAPPER",
];

export function acquireBootProbeCache(env?: Record<string, string>): () => void {
  const canReuse =
    (!env || WORKER_PROBE_ENV_KEYS.every((key) => !(key in env))) &&
    (probeObserverRefs > 0 || workerHostBoundary.probe === originalWorkerHostProbe);
  if (!canReuse) return () => {};
  if (probeObserverRefs++ === 0) {
    probeObserver = spyOn(workerHostBoundary, "probe").mockImplementation((brainPath, options) => {
      if (bootProbeScope.getStore() && !options?.restricted) {
        const key = `${options?.stateBytes ?? ""}:${options?.turnTempBytes ?? ""}:${options?.profile ?? ""}`;
        const cached = cachedOrdinaryProbes.get(key);
        if (cached) return cached;
        const result = originalWorkerHostProbe(brainPath, options);
        if (result.ok) cachedOrdinaryProbes.set(key, result);
        return result;
      }
      return originalWorkerHostProbe(brainPath, options);
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--probeObserverRefs === 0) {
      probeObserver?.mockRestore();
      probeObserver = undefined;
    }
  };
}

export async function withCachedOrdinaryHostProbe<T>(
  fn: () => Promise<T>,
  env?: Record<string, string>,
): Promise<T> {
  const release = acquireBootProbeCache(env);
  try {
    return await bootProbeScope.run(true, fn);
  } finally {
    release();
  }
}
