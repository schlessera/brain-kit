/** Bounded owner of startup checkpoints no admission consumer needs (#4304). */
import type { WorkerStartupView } from "@schlessera/brain-host-runtime/internal";
import { FIRST_PARTY_FAILURE_CLASSES } from "@schlessera/brain-ui-sdk";
import { BackendRequestError } from "@schlessera/brain-ui-sdk/server";

export const STARTUP_RELEASE_BACKLOG = 2;
/** A view is admitted before its writer gate; retained consumers leave this pool. */
export const STARTUP_QUALIFICATION_BACKLOG = 2;
/**
 * How long one admission waits behind releases that keep failing, in retry
 * intervals. Two: a failed release is retried within the first, and its retry
 * has the second to finish (#4349).
 */
export const STARTUP_STALL_RETRY_PASSES = 2;
/** What is left of one admission's stalled wait, shared by both of its waits. */
export interface StartupStallBudget {
  leftMs: number;
}
/**
 * One admission was refused because every release slot is held by a checkpoint
 * deletion that keeps failing (#4349). The next admission starts normally once
 * a deletion succeeds. It names the failure's class and its checkpoint; the
 * cause itself stays in the owner's cleanup record.
 */
export class StartupReleaseStalledError extends BackendRequestError {
  readonly errorClass = FIRST_PARTY_FAILURE_CLASSES.startup_release_stalled;
  constructor(
    waitedMs: number,
    readonly failures: readonly { checkpointId: string; attempt: number; errorClass: string }[],
  ) {
    super(
      `The turn did not start: deleting earlier startup checkpoints kept failing for ${Math.round(waitedMs / 1000)} s (${failures
        .map((item) => `${item.checkpointId}: ${item.errorClass}, attempt ${item.attempt}`)
        .join(
          "; ",
        )}). The host keeps retrying, and turns start again once a deletion succeeds. The cause is in the journal cleanup status and in Activity under "Startup checkpoint release".`,
    );
    this.name = "StartupReleaseStalledError";
  }
}
export interface StartupReleaseResult {
  turnId: string;
  checkpointId: string;
  durationMs: number;
  attempt: number;
  outcome: "released" | "retry";
  at: number;
  errorClass?: string;
  retrying?: boolean;
  cause?: string;
}
type ReleaseEntry = {
  turnId: string;
  view: WorkerStartupView;
  attempt: number;
  ordinary: boolean;
  slotOwned: boolean;
  work?: Promise<void>;
  error?: unknown;
  /** The latest failed attempt's class. Kept while a later attempt runs. */
  failedClass?: string;
};
export function createNativeStartupReleases(
  report: (result: StartupReleaseResult) => unknown = () => {},
  retryMs = 30_000,
) {
  let owners = 0,
    failedRunning = 0,
    qualifications = 0,
    completed = 0,
    slotWaiters = 0,
    slotsFreed = 0,
    closing = false;
  const waiters = new Set<() => void>();
  const attempts = new Set<Promise<void>>();
  const pending = new Map<string, ReleaseEntry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    for (const wake of waiters) wake();
    waiters.clear();
  };
  const freeSlot = () => {
    owners--;
    slotsFreed++;
  };
  const errorClass = (error: unknown) => (error instanceof Error ? error.name : "UnknownError");
  /** The failing releases that hold every slot, or none while any slot can still move by itself. */
  function stalled(): ReleaseEntry[] {
    const failing = [...pending.values()].filter((entry) => entry.ordinary && entry.failedClass);
    return failing.length >= STARTUP_RELEASE_BACKLOG ? failing : [];
  }
  const stallBudget = (): StartupStallBudget => ({
    leftMs: retryMs * STARTUP_STALL_RETRY_PASSES,
  });
  /**
   * Waits for one change. Only time spent behind a stalled release owner is
   * charged to the budget, and a freed slot restores it: the wait is refused
   * when nothing moves, never for being long.
   */
  async function waitWithin(
    budget: StartupStallBudget,
    behindStall: () => boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!behindStall()) return waitForChange(signal);
    const freed = slotsFreed,
      started = performance.now();
    const expired = Symbol("expired");
    const deadline = Promise.withResolvers<typeof expired>();
    const expiry = setTimeout(() => deadline.resolve(expired), Math.round(budget.leftMs));
    expiry.unref?.();
    const stop = new AbortController();
    try {
      const change = waitForChange(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
      const woke = await Promise.race([change, deadline.promise]);
      // A retry that starts at the bound wakes this wait too. It is still spent.
      if (woke === expired || Math.round(performance.now() - started) >= budget.leftMs) {
        stop.abort();
        await change.catch(() => {});
        signal?.throwIfAborted();
        // A slot that moved in the same moment is taken, not refused.
        const failing = behindStall() ? stalled() : [];
        if (failing.length && slotsFreed === freed)
          throw new StartupReleaseStalledError(
            retryMs * STARTUP_STALL_RETRY_PASSES,
            failing.map((entry) => ({
              checkpointId: entry.view.root.split("/").at(-1)!,
              attempt: entry.attempt,
              errorClass: entry.failedClass!,
            })),
          );
      }
    } finally {
      clearTimeout(expiry);
      if (slotsFreed === freed)
        budget.leftMs = Math.max(0, budget.leftMs - (performance.now() - started));
      else Object.assign(budget, stallBudget());
    }
  }
  function retryLater(): void {
    if (closing || timer || ![...pending.values()].some((entry) => entry.error)) return;
    timer = setTimeout(() => {
      timer = undefined;
      for (const [id, entry] of pending) if (entry.error) start(id, entry);
      retryLater();
    }, retryMs);
    timer.unref?.();
  }
  function failure(entry: ReleaseEntry, durationMs: number, error: unknown): Promise<void> {
    const result: StartupReleaseResult = {
      at: Date.now(),
      errorClass: errorClass(error),
      retrying: true,
      turnId: entry.turnId,
      checkpointId: entry.view.root.split("/").at(-1)!,
      durationMs,
      attempt: entry.attempt,
      outcome: "retry",
      cause: String(error).slice(0, 2000),
    };
    return Promise.resolve().then(async () => {
      try {
        await report(result);
      } catch {
        /* The owner retains the failed view. */
      }
    });
  }
  function track(work: Promise<void>): void {
    attempts.add(work);
    void work.finally(() => attempts.delete(work)).catch(() => {});
  }
  function start(key: string, entry: ReleaseEntry): Promise<void> {
    if (entry.work) return entry.work;
    if (!entry.slotOwned) {
      // Failed excluded consumers have their own bounded retry execution;
      // two unrelated ordinary release owners cannot prevent their recovery.
      if (failedRunning >= STARTUP_RELEASE_BACKLOG) return Promise.resolve();
      failedRunning++;
      entry.slotOwned = true;
    }
    const started = performance.now();
    entry.attempt++;
    entry.error = undefined;
    entry.work = Promise.resolve()
      .then(() => entry.view.cleanup())
      .then(
        async () => {
          pending.delete(key);
          if (entry.ordinary) freeSlot();
          else failedRunning--;
          entry.slotOwned = false;
          completed++;
          changed();
          try {
            await report({
              at: Date.now(),
              turnId: entry.turnId,
              checkpointId: entry.view.root.split("/").at(-1)!,
              durationMs: performance.now() - started,
              attempt: entry.attempt,
              outcome: "released",
            });
          } catch {
            /* Diagnostics never own the release. */
          }
        },
        async (error) => {
          entry.error = error;
          entry.failedClass = errorClass(error);
          // To the back: a pass runs only so many excluded retries, and the
          // ones that keep failing must not take every one of them (#4359).
          pending.delete(key);
          pending.set(key, entry);
          // Excluded consumers already owned their view. A failed retry keeps
          // that owner without consuming an ordinary admission release slot.
          if (!entry.ordinary) {
            failedRunning--;
            entry.slotOwned = false;
            changed();
          }
          await failure(entry, performance.now() - started, error);
        },
      )
      .finally(() => {
        entry.work = undefined;
        changed();
        retryLater();
      });
    const work = entry.work;
    track(work);
    return work;
  }
  async function drain(): Promise<void> {
    try {
      for (const [id, entry] of [...pending]) {
        if (pending.get(id) !== entry) continue;
        while (!entry.slotOwned && failedRunning >= STARTUP_RELEASE_BACKLOG) await waitForChange();
        await (entry.work ?? start(id, entry));
        if (entry.error) throw entry.error;
      }
    } finally {
      await Promise.all([...attempts]);
    }
  }
  function waitForChange(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", abort);
        resolve();
      };
      const abort = () => {
        waiters.delete(wake);
        reject(signal!.reason);
      };
      waiters.add(wake);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  function tryReserve(signal?: AbortSignal, disposal = false) {
    signal?.throwIfAborted();
    if (closing && !disposal) throw new Error("Startup checkpoint releases are closing");
    if (owners >= STARTUP_RELEASE_BACKLOG) return undefined;
    owners++;
    let owned = true;
    return {
      handoff(turnId: string, view: WorkerStartupView) {
        if (!owned || pending.has(view.root))
          throw new Error("Startup checkpoint already has a release owner");
        const entry: ReleaseEntry = { turnId, view, attempt: 0, ordinary: true, slotOwned: true };
        pending.set(view.root, entry);
        owned = false;
        void start(view.root, entry);
      },
      release() {
        if (owned) {
          owned = false;
          freeSlot();
          changed();
        }
      },
    };
  }
  return {
    /** A failed excluded cleanup transfers ownership immediately, without a slot wait. */
    adoptFailed(turnId: string, view: WorkerStartupView, error: unknown, durationMs = 0): void {
      if (pending.has(view.root)) return;
      const entry: ReleaseEntry = {
        turnId,
        view,
        attempt: 1,
        ordinary: false,
        slotOwned: false,
        error,
        failedClass: errorClass(error),
      };
      pending.set(view.root, entry);
      track(failure(entry, durationMs, error));
      changed();
      retryLater();
    },
    tryReserve,
    /** One admission's budget for `qualify` and `reserve` together. */
    stallBudget,
    async qualify(signal?: AbortSignal, budget = stallBudget()) {
      // A permit held by an admission still doing its own work is not a stall.
      while (qualifications >= STARTUP_QUALIFICATION_BACKLOG)
        await waitWithin(budget, () => slotWaiters > 0 && stalled().length > 0, signal);
      signal?.throwIfAborted();
      if (closing) throw new Error("Startup qualifications are closing");
      qualifications++;
      let owned = true;
      return {
        release() {
          if (owned) {
            owned = false;
            qualifications--;
            changed();
          }
        },
      };
    },
    async reserve(signal?: AbortSignal, disposal = false, budget = stallBudget()) {
      const retried = new Set<string>();
      if (owners >= STARTUP_RELEASE_BACKLOG) {
        slotWaiters++;
        try {
          // A qualification wait behind this one is on the same clock from now.
          changed();
          while (owners >= STARTUP_RELEASE_BACKLOG) {
            signal?.throwIfAborted();
            const failed = [...pending].find(
              ([id, entry]) => entry.error && !entry.work && !retried.has(id),
            );
            const wake = waitWithin(budget, () => stalled().length > 0, signal);
            if (failed) {
              retried.add(failed[0]);
              void start(...failed);
            }
            await wake;
          }
        } finally {
          slotWaiters--;
          changed();
        }
      }
      return tryReserve(signal, disposal)!;
    },
    /** Called only after the manager positively refuses a checkpoint for space. */
    async reclaim(signal?: AbortSignal): Promise<boolean> {
      if (!pending.size) return false;
      const before = completed;
      const attempted = new Set<string>();
      while (completed === before && pending.size) {
        signal?.throwIfAborted();
        const wake = waitForChange(signal);
        const failed = [...pending].find(
          ([id, entry]) => entry.error && !entry.work && !attempted.has(id),
        );
        if (failed) {
          attempted.add(failed[0]);
          void start(...failed);
        } else if ([...pending.values()].every((entry) => entry.error && !entry.work)) {
          changed();
          await wake;
          return false;
        }
        await wake;
      }
      return completed > before;
    },
    completed: () => completed,
    pending: () => pending.size,
    drain,
    // A failed cleanup alone never stops an already running turn. The native
    // manager still charges its retained extents and adjudicates new space.
    async settled() {
      await Promise.all([...attempts]);
    },
    async close() {
      closing = true;
      clearTimeout(timer);
      timer = undefined;
      await drain();
    },
  };
}
export type NativeStartupReleases = ReturnType<typeof createNativeStartupReleases>;
// The host passes the same leased manager to admission and observation.
const releases = new WeakMap<object, NativeStartupReleases>();
export function nativeStartupReleases(manager: object): NativeStartupReleases {
  let owner = releases.get(manager);
  if (!owner) {
    owner = createNativeStartupReleases();
    releases.set(manager, owner);
  }
  return owner;
}
export function setNativeStartupReleases(manager: object, owner: NativeStartupReleases): void {
  if (releases.has(manager)) throw new Error("Startup release owner already initialized");
  releases.set(manager, owner);
}
