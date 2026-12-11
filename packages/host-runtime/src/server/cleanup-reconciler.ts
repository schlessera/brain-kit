/**
 * The owner of a refused end-of-turn worker cleanup (#2871).
 *
 * A turn awaits its worker's handle cleanup before it releases the
 * turn's runtime-state reservation, and an unconfirmed close keeps that
 * reservation charged (#2854). The turn still fails, and nothing of the turn
 * waits for this owner. It retains the retryable close and the reservation,
 * retries the close indefinitely with capped backoff, and releases the
 * reservation exactly once, only after a close is confirmed. The transition
 * to slow reconciliation is logged with its cause and retained allowance. Shutdown stops the retries, reports what is still held and
 * releases nothing. An entry retained for an owner (an app's native
 * manager, #5612 item 90) stops the same way when that owner is disposed,
 * while every other entry goes on.
 */
import { mib } from "./worker-state-limits.js";

/** One refused cleanup, handed over by the turn that could not confirm it. */
export interface CleanupNotice {
  state: "retrying" | "resolved";
  bytes: number;
  turnTempBytes: number;
  errorClass?: string;
  /** The failure's code, only where it is one of a fixed set (`cleanupFailureCause`). */
  errorCode?: string;
  message?: string;
}

export interface RetainedCleanup {
  /** Captured host recorder, retained after the turn ends; never provider history. */
  report?(notice: CleanupNotice): void;
  /** The runtime-state bytes the reservation keeps charged. */
  readonly bytes: number;
  /** The turn-temp bytes the reservation keeps charged. */
  readonly turnTempBytes: number;
  /**
   * Resolves only once the cleanup is confirmed; rejects, retryably, while it
   * is not. `stopped` aborts once the entry is stopped, by the reconciler's
   * shutdown or its owner's disposal (#5612 item 90): a close then in flight
   * may finish what it is doing, but starts nothing more and neither records
   * nor releases anything after it.
   */
  close(stopped?: AbortSignal): Promise<void>;
  /** Releases the reservation; called once, after a confirmed close. */
  release(): void;
}

export interface CleanupReconcilerOptions {
  /** Retries before reporting slow reconciliation; never a terminal limit. */
  attempts?: number;
  /** The delay before the first retry; each later one doubles it. */
  baseDelayMs?: number;
  /** The longest delay between two retries. */
  maxDelayMs?: number;
  /** Host diagnostics; never the wire. */
  log?: (message: string, error?: unknown) => void;
  /** Schedules a retry and returns its cancel. Defaults to an unreferenced timer, so a retry never holds the process open. */
  schedule?: (run: () => void, delayMs: number) => () => void;
}

export interface CleanupReconciler {
  /**
   * Takes ownership of a refused cleanup and its reservation. With `now`, its
   * first attempt runs at once instead of after the first delay: the refusal
   * it is handed with was not an attempt of it (a native stage's deletion the
   * unknown end refused, #5612 item 84). With `owner`, the entry ends with
   * that owner's disposal (`stop`), not only with the process. After
   * shutdown, or after its owner's disposal, nothing is attempted.
   */
  retain(
    cleanup: RetainedCleanup,
    error?: unknown,
    options?: { now?: boolean; owner?: object },
  ): void;
  /** Cleanups still charged, awaiting confirmation. */
  readonly held: number;
  /**
   * Stops every retry without releasing anything or waiting for a close in
   * flight, whose `stopped` signal aborts, and logs what is still charged.
   * Idempotent.
   */
  close(): { held: number; bytes: number; turnTempBytes: number };
  /**
   * Stops, as `close` does, every entry retained for `owner`, which is being
   * disposed (#5612 item 90), and forgets them: their retries are cancelled,
   * a close in flight is told by its `stopped` signal, nothing is released,
   * and a later `retain` for that owner attempts nothing. Other entries go
   * on. Logs what the stopped entries still charge. Idempotent.
   */
  stop(owner: object): { held: number; bytes: number; turnTempBytes: number };
}

export const CLEANUP_RETRY_ATTEMPTS = 5;
export const CLEANUP_RETRY_BASE_MS = 1_000;
export const CLEANUP_RETRY_MAX_MS = 30_000;

const unreferencedTimer = (run: () => void, delayMs: number) => {
  const timer = setTimeout(run, delayMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearTimeout(timer);
};

const allowance = (bytes: number, turnTempBytes: number) =>
  `${mib(bytes)} of runtime state and ${mib(turnTempBytes)} of turn temp`;

export function createCleanupReconciler(options: CleanupReconcilerOptions = {}): CleanupReconciler {
  const attempts = options.attempts ?? CLEANUP_RETRY_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? CLEANUP_RETRY_BASE_MS;
  const maxDelayMs = options.maxDelayMs ?? CLEANUP_RETRY_MAX_MS;
  const log =
    options.log ??
    ((message: string, error?: unknown) => {
      if (error === undefined) console.error(message);
      else console.error(message, error);
    });
  const schedule = options.schedule ?? unreferencedTimer;
  /**
   * Every cleanup still charged: its pending retry's cancel, if any, what
   * stops it (aborted at shutdown or at its owner's disposal), and its owner.
   */
  const held = new Map<
    RetainedCleanup,
    { cancel?: () => void; stopped: AbortController; owner?: object }
  >();
  const completed = new WeakSet<RetainedCleanup>();
  /** Owners already disposed: an entry retained for one is never attempted. */
  const disposed = new WeakSet<object>();
  let closed = false;
  /** Whether `entry` is still the live, unstopped entry of `cleanup`. */
  const live = (cleanup: RetainedCleanup, entry: { stopped: AbortController }) =>
    !closed && !entry.stopped.signal.aborted && held.get(cleanup) === entry;

  const attempt = (cleanup: RetainedCleanup, made: number) => {
    const entry = held.get(cleanup);
    if (!entry) return;
    entry.cancel = undefined;
    void (async () => {
      try {
        await cleanup.close(entry.stopped.signal);
      } catch (error) {
        if (!live(cleanup, entry)) return;
        if (made + 1 === Math.max(1, attempts)) {
          try {
            log(
              `Worker cleanup is still unconfirmed after ${made + 1} retries; ` +
                `${allowance(cleanup.bytes, cleanup.turnTempBytes)} stay charged; reconciliation continues.`,
              error,
            );
          } catch {
            /* Diagnostics cannot strand cleanup. */
          }
        }
        plan(cleanup, Math.min(made + 1, 1024));
        return;
      }
      // Shutdown, or the owner's disposal, releases nothing, even a close confirmed after it began.
      if (!live(cleanup, entry)) return;
      held.delete(cleanup);
      completed.add(cleanup);
      cleanup.release();
      try {
        cleanup.report?.({
          state: "resolved",
          bytes: cleanup.bytes,
          turnTempBytes: cleanup.turnTempBytes,
        });
      } catch {
        /* Observation only. */
      }
    })();
  };

  const plan = (cleanup: RetainedCleanup, made: number) => {
    const entry = held.get(cleanup);
    if (!entry) return;
    const delay = Math.min(baseDelayMs * 2 ** made, maxDelayMs);
    entry.cancel = schedule(() => {
      if (live(cleanup, entry)) attempt(cleanup, made);
    }, delay);
  };
  /** Cancels and stops what `entries` hold, and sums what they still charge. */
  const halt = (
    entries: Iterable<[RetainedCleanup, { cancel?: () => void; stopped: AbortController }]>,
  ) => {
    let count = 0,
      bytes = 0,
      turnTempBytes = 0;
    for (const [cleanup, entry] of entries) {
      entry.cancel?.();
      entry.cancel = undefined;
      entry.stopped.abort();
      count++;
      bytes += cleanup.bytes;
      turnTempBytes += cleanup.turnTempBytes;
    }
    return { held: count, bytes, turnTempBytes };
  };

  return {
    get held() {
      return held.size;
    },
    retain(cleanup, error, options) {
      if (held.has(cleanup) || completed.has(cleanup)) return;
      try {
        cleanup.report?.({
          state: "retrying",
          bytes: cleanup.bytes,
          turnTempBytes: cleanup.turnTempBytes,
          errorClass: error instanceof Error ? error.name : "UnknownError",
          message: String(error).slice(0, 2000),
        });
      } catch {
        /* Observation only. */
      }
      const owner = options?.owner;
      if (owner && disposed.has(owner)) {
        log(
          `Worker cleanup is unconfirmed after its owner was disposed; ${allowance(cleanup.bytes, cleanup.turnTempBytes)} stay charged.`,
        );
        return;
      }
      const entry = { stopped: new AbortController(), ...(owner ? { owner } : {}) };
      held.set(cleanup, entry);
      if (closed) {
        entry.stopped.abort();
        log(
          `Worker cleanup is unconfirmed during shutdown; ${allowance(cleanup.bytes, cleanup.turnTempBytes)} stay charged.`,
        );
        return;
      }
      // The attempt before the first retry: a refusal of it plans that retry.
      if (options?.now) attempt(cleanup, -1);
      else plan(cleanup, 0);
    },
    close() {
      const summary = halt(held);
      if (!closed && summary.held) {
        log(
          `Worker cleanup reconciliation stopped with ${summary.held} unconfirmed cleanup${summary.held === 1 ? "" : "s"} ` +
            `still holding ${allowance(summary.bytes, summary.turnTempBytes)}.`,
        );
      }
      closed = true;
      return summary;
    },
    stop(owner) {
      disposed.add(owner);
      const stopped = [...held].filter(([, entry]) => entry.owner === owner);
      for (const [cleanup] of stopped) held.delete(cleanup);
      const summary = halt(stopped);
      if (!closed && summary.held) {
        try {
          log(
            `Worker cleanup reconciliation stopped with its owner's disposal, ${summary.held} unconfirmed cleanup${summary.held === 1 ? "" : "s"} ` +
              `still holding ${allowance(summary.bytes, summary.turnTempBytes)}.`,
          );
        } catch {
          /* Diagnostics cannot stop the owner's disposal. */
        }
      }
      return summary;
    },
  };
}

/**
 * What a retained cleanup that no turn's Activity owns keeps, for the host's
 * recorder (#5612 G1 review F4): the site that launched it, the run it made
 * there (`label`), what it keeps until a close confirms it (`keeps`: the
 * worker identity's broker, its live view's hold, the launch's startup view
 * reference, the maintenance admission reservation), and that reservation's
 * maintenance temp allowance. A native stage whose deletion the unknown end
 * refused (`native_stage`, #5612 item 84) is named by its id instead, and
 * keeps the stage, its output-staging capacity and its checkpoint reference.
 */
export interface HostCleanupScope {
  readonly site: "maintenance_helper" | "masked_brain_cli" | "turn_data_tree" | "native_stage";
  readonly label?: string;
  /** For `native_stage`: the stage's id, a random UUID the host chose (#5612 item 84). */
  readonly stage?: string;
  readonly keeps: readonly (
    | "broker"
    | "live_view_hold"
    | "startup_view"
    | "maintenance_reservation"
    | "native_stage"
    | "output_staging"
    | "checkpoint_reference"
  )[];
  readonly maintenanceTempBytes?: number;
  /** For `native_stage`: the output-staging capacity its reservation keeps. */
  readonly outputStagingBytes?: number;
}

/**
 * The host's recorder for a retained cleanup that no turn's Activity owns
 * (#5612 G1 review F4): a separate-identity launch no handle holds, whose
 * notices a turn's `worker_cleanup` Activity event never carries. Each notice
 * becomes one structured host diagnostic line, as `worker_cleanup_stranded`
 * does (`reportStrandedWorkerCleanup`, `worker-identity.ts`), with its scope.
 * It answers whether the line was written, so a caller that records a cause
 * once records it again after a write that failed (#5612 item 90).
 */
export function hostCleanupRecorder(scope: HostCleanupScope): (notice: CleanupNotice) => boolean {
  return (notice) => {
    try {
      process.stderr.write(JSON.stringify({ kind: "worker_cleanup", ...scope, ...notice }) + "\n");
      return true;
    } catch {
      /* Diagnostics cannot strand cleanup. */
      return false;
    }
  };
}

const FAILURE_CLASSES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "NativeBrainManagerError",
  "WorkerStateError",
  "WorkerIdentityCleanupError",
]);
const FAILURE_CODES = new Set([
  // `NativeManagerErrorCode` (`native-brain-manager-error.ts`).
  "unsupported",
  "capacity",
  "unavailable",
  "unknown",
  "released",
  "invalid",
  // errno, as a failed system call or socket names it.
  "EACCES",
  "EAGAIN",
  "EBADF",
  "EBUSY",
  "ECONNREFUSED",
  "ECONNRESET",
  "EINTR",
  "EINVAL",
  "EIO",
  "ELOOP",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "EPERM",
  "EPIPE",
  "ESTALE",
  "ETIMEDOUT",
]);
/**
 * What a cleanup failure is, for a host record that must not carry its
 * message, which can name the brain's paths (#5612 item 84): its class and
 * its code, each only where it is one of a fixed set, else `unknown` and
 * nothing. Reading either never throws.
 */
export function cleanupFailureCause(error: unknown): { errorClass: string; errorCode?: string } {
  const property = (key: "name" | "code") => {
    try {
      return error !== null && (typeof error === "object" || typeof error === "function")
        ? Reflect.get(error, key)
        : undefined;
    } catch {
      return undefined;
    }
  };
  const name = property("name"),
    code = property("code");
  return {
    errorClass: typeof name === "string" && FAILURE_CLASSES.has(name) ? name : "unknown",
    ...(typeof code === "string" && FAILURE_CODES.has(code) ? { errorCode: code } : {}),
  };
}

// Both backends share this owner, just as they share the reservation ledger.
const PROCESS_RECONCILER = Symbol.for(
  ["@schlessera", "brain-backend-claude", "cleanup-reconciler"].join("/"),
);
/**
 * The server process's one reconciler; it stops and reports when the process
 * exits. An app's disposal stops the entries retained for it (`stop`, #5612
 * item 90), and leaves every other app's.
 */
export function processCleanupReconciler(): CleanupReconciler {
  const slot = globalThis as { [PROCESS_RECONCILER]?: CleanupReconciler };
  if (!slot[PROCESS_RECONCILER]) {
    const reconciler = (slot[PROCESS_RECONCILER] = createCleanupReconciler());
    process.once("exit", () => {
      reconciler.close();
    });
  }
  return slot[PROCESS_RECONCILER];
}
