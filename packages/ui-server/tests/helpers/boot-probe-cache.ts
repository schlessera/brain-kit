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
  "BRAIN_UI_WORKER_STATE_BUDGET_BYTES",
  "BRAIN_UI_TURN_TEMP_BYTES",
  "BRAIN_UI_TURN_TEMP_BUDGET_BYTES",
  "BRAIN_UI_WORKER_IDENTITY_HELPER",
  "BRAIN_UI_WORKER_LIMITS",
  "BRAIN_UI_EXEC_WRAPPER",
  "BRAIN_UI_EXEC_KILLER",
];

function hasCustomWorkerProcessEnv(): boolean {
  return WORKER_PROBE_ENV_KEYS.some((key) => process.env[key] !== undefined);
}

function canReuseOrdinaryHostProbe(env?: Record<string, string>): boolean {
  if (
    hasCustomWorkerProcessEnv() ||
    (env !== undefined && WORKER_PROBE_ENV_KEYS.some((key) => key in env))
  )
    return false;
  return probeObserverRefs > 0 || workerHostBoundary.probe === originalWorkerHostProbe;
}

function acquireBootProbeCache(env?: Record<string, string>): {
  active: boolean;
  release: () => void;
} {
  if (!canReuseOrdinaryHostProbe(env)) return { active: false, release: () => {} };
  if (probeObserverRefs++ === 0) {
    probeObserver = spyOn(workerHostBoundary, "probe").mockImplementation((brainPath, options) => {
      if (bootProbeScope.getStore() && !options?.restricted && !hasCustomWorkerProcessEnv()) {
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
  return {
    active: true,
    release: () => {
      if (released) return;
      released = true;
      if (--probeObserverRefs === 0) {
        probeObserver?.mockRestore();
        probeObserver = undefined;
      }
    },
  };
}

export async function withCachedOrdinaryHostProbe<T>(
  fn: () => Promise<T>,
  env?: Record<string, string>,
): Promise<T> {
  const { active, release } = acquireBootProbeCache(env);
  try {
    return await bootProbeScope.run(active, fn);
  } finally {
    release();
  }
}
