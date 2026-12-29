/**
 * When the hold of one result's observation is taken (#4292). The rule and its
 * argument are in docs/decisions/deferred-result-hold.md. In short: a turn's
 * last pending result arms its observation, and the turn's relay takes the
 * hold in the same tick as it sends the next model request. The stopped worker
 * is what keeps the response from it, as it always was.
 */

/** An armed observation that no model request follows takes its hold after this long. */
export const DEFERRED_HOLD_MS = 100;

/** What a turn's inference relay asks before it answers or sends anything. */
export interface ResultHold {
  /** Settles once the turn is no longer paused at a scope cap; undefined when it is not. */
  paused(): Promise<void> | undefined;
  /**
   * Called in the same tick as the send. Takes the hold of an armed
   * observation. Undefined: the request may leave now. A promise: nothing may
   * leave; ask again once it settled, and never send if it rejected.
   */
  dispatching(): Promise<void> | undefined;
  /** The relay is about to answer the worker without sending: an armed hold is taken first. */
  answering(): void;
}

export function createDeferredHolds(options: {
  /** Every live worker of every active turn confirmed its stop, and this turn has one. */
  stopped(turnId: string): boolean;
  paused(turnId: string): Promise<void> | undefined;
}) {
  // One at most: a result armed while another is still armed takes that one's hold first.
  let armed:
    | {
        turnId: string;
        observe: () => Promise<void>;
        settle: (observed: Promise<void>) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  /** Deferred observations whose hold was taken and that have not committed. */
  const open = new Map<string, { observed: Promise<void>; sent: boolean }>();
  /** Turns whose relay has sent a request: only those have a next one to wait for. */
  const relaying = new Set<string>();

  /** The one claim: whoever calls first takes the hold, synchronously; everyone later finds nothing armed. */
  function take(): void {
    if (!armed) return;
    const { turnId, observe, settle, timer } = armed;
    armed = undefined;
    clearTimeout(timer);
    const observed = observe();
    const entry = { observed, sent: false };
    open.set(turnId, entry);
    const close = () => {
      if (open.get(turnId) === entry) open.delete(turnId);
    };
    observed.then(close, close);
    settle(observed);
  }

  return {
    take,
    /** Whether this turn's relay sends its requests, so that one may follow a result. */
    relays: (turnId: string) => relaying.has(turnId),
    /** Defers `observe`, which takes its hold before it returns. Settles with that observation. */
    arm(turnId: string, observe: () => Promise<void>): Promise<void> {
      take();
      return new Promise((settle) => {
        armed = { turnId, observe, settle, timer: setTimeout(take, DEFERRED_HOLD_MS) };
      });
    },
    forget(turnId: string): void {
      relaying.delete(turnId);
    },
    relay(turnId: string): ResultHold {
      return {
        paused: () => options.paused(turnId),
        dispatching() {
          relaying.add(turnId);
          if (armed?.turnId === turnId) take();
          const paused = options.paused(turnId);
          if (paused) return paused;
          const entry = open.get(turnId);
          if (!entry) return;
          // The one request the verdict may follow. A later one, or a stop
          // nobody confirmed, waits for the verdict as every request once did.
          if (entry.sent || !options.stopped(turnId)) return entry.observed;
          entry.sent = true;
        },
        answering() {
          if (armed?.turnId === turnId) take();
        },
      };
    },
  };
}
