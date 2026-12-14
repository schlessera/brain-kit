import type { EndSpanInput, SpanEventRow, SpanOutcome } from "./store.js";

type Awaitable<T> = T | Promise<T>;

/**
 * Internal batched activity store operations (#6083), kept off the public
 * `ActivityStore` / `AwaitableActivityStore` interfaces via WeakMap registries
 * so external store implementations and the public API surface stay unchanged.
 */
export interface ActivityBatchOps {
  completeToolSpan(
    spanId: string,
    end: EndSpanInput,
    event: { eventType: string; payload: unknown; ts?: number; cap?: number },
  ): Awaitable<{ ended: boolean; event: SpanEventRow | null }>;
  finishRun(
    runId: string,
    rootSpanId: string,
    end: EndSpanInput,
    cascade: { outcome: SpanOutcome; reason: string },
  ): Awaitable<{ ended: boolean; cascaded: number }>;
}

const OFFLOOP_ACTIVITY_STORES = new WeakSet<object>();
const ACTIVITY_BATCH_OPS = new WeakMap<object, ActivityBatchOps>();

export function markActivityStoreOffloop(store: object): void {
  OFFLOOP_ACTIVITY_STORES.add(store);
}

export function isActivityStoreOffloop(store: unknown): boolean {
  for (let cur = store; cur && typeof cur === "object"; cur = Object.getPrototypeOf(cur)) {
    if (OFFLOOP_ACTIVITY_STORES.has(cur)) return true;
  }
  return false;
}

export function registerActivityBatchOps(store: object, ops: ActivityBatchOps): void {
  ACTIVITY_BATCH_OPS.set(store, ops);
}

/**
 * Direct lookup only (no prototype walk): an `Object.create(store)` wrapper
 * may override individual `ActivityStore` write methods (`endSpan`,
 * `appendEvent`, `cascadeClose`, `rollupRun`), so it must not inherit the
 * prototype's batched closures and bypass its own overrides.
 */
export function getActivityBatchOps(store: unknown): ActivityBatchOps | undefined {
  if (!store || typeof store !== "object") return undefined;
  return ACTIVITY_BATCH_OPS.get(store);
}
