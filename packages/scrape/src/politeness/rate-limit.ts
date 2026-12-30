/**
 * Per-host request spacing.
 *
 * The version this replaces kept its clock in a module-level `Map` shared by
 * every caller in the process. That is wrong in two ways that only show up
 * later: two independently-configured scrapers silently throttled each other,
 * and a test could not run without inheriting whatever the previous test had
 * left in the map. A limiter is an object you own.
 *
 * Spacing is "time since the last request STARTED", not "since it finished",
 * which is what `Crawl-delay` means. Requests to different hosts never wait on
 * each other.
 */

import { abortable, sleep } from "./abort.js";

/** How the limiter measures and waits — injected so tests need no real time. */
export interface RateLimiterClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

const realClock: RateLimiterClock = {
  now: () => Date.now(),
  sleep,
};

export interface RateLimiterOptions {
  /** Minimum ms between requests to one host when nothing else applies. */
  defaultDelayMs?: number;
  clock?: RateLimiterClock;
}

/**
 * The longest single wait a timer can express (2^31 - 1 ms, about 24.8 days).
 * A longer `setTimeout` fires after 1 ms instead, so a limiter re-checking
 * after every sleep would spin on it forever.
 */
export const MAX_DELAY_MS = 2_147_483_647;

/**
 * A delay as a usable number of ms. Anything that is not a finite positive
 * number carries no spacing to honour: `NaN` never compares `>=` anything and
 * `Infinity` is never reached, so taken at face value either would hold every
 * later caller for the host forever. A finite delay longer than a timer can
 * wait is waited out as far as one can, rather than spun on.
 */
function spacing(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(ms, MAX_DELAY_MS);
}

export class RateLimiter {
  private readonly lastStart = new Map<string, number>();
  /** Per host, settles when the most recently queued caller has been granted. */
  private readonly queue = new Map<string, Promise<void>>();
  private readonly defaultDelayMs: number;
  private readonly clock: RateLimiterClock;

  constructor(options: RateLimiterOptions = {}) {
    this.defaultDelayMs = spacing(options.defaultDelayMs);
    this.clock = options.clock ?? realClock;
  }

  /**
   * Wait until this host may be hit again, then claim the slot.
   *
   * `delayMs` overrides the default for this call — that is how a robots.txt
   * `Crawl-delay` raises the floor for one host without reconfiguring the
   * limiter.
   *
   * Callers to one host are granted one at a time, in arrival order: each
   * waits for the caller ahead of it to be granted before measuring its own
   * delay. Without that, concurrent callers all read the same `lastStart` and
   * wake together. The delay is measured from the time the previous grant
   * actually happened, and re-checked after every sleep, so a timer that
   * fires late never lets the next caller in early.
   */
  async acquire(host: string, delayMs?: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const delay = Math.max(spacing(delayMs), this.defaultDelayMs);
    if (delay <= 0) {
      this.lastStart.set(host, this.clock.now());
      return;
    }

    const ahead = this.queue.get(host);
    let granted!: () => void;
    const mine = new Promise<void>((resolve) => (granted = resolve));
    this.queue.set(host, mine);
    try {
      if (ahead) await abortable(ahead, signal);
      for (;;) {
        const last = this.lastStart.get(host);
        if (last === undefined) break;
        const elapsed = this.clock.now() - last;
        if (elapsed >= delay) break;
        await abortable(this.clock.sleep(delay - elapsed, signal), signal);
      }
      signal?.throwIfAborted();
      this.lastStart.set(host, this.clock.now());
    } finally {
      const release = () => {
        granted();
        if (this.queue.get(host) === mine) this.queue.delete(host);
      };
      // A cancelled waiter must not let its successor overtake the caller
      // ahead of it. Release its queue link only after that caller is granted.
      if (signal?.aborted && ahead) void ahead.then(release);
      else release();
    }
  }

  /** Forget all recorded timings. */
  reset(): void {
    this.lastStart.clear();
  }
}

/**
 * Hostname of a URL, or the raw string when it will not parse.
 *
 * @experimental May change before 1.0 (#6814).
 */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}
