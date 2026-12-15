import { expect } from "bun:test";
import { watchdogMs } from "../../../../scripts/test-deadlines";
import { registeredResponseDeadline } from "./registered-response-deadline.js";

export const timeoutError = { code: "timeout", message: "Geo request timed out." } as const;

/** A missing reply stalls the fallback too. Only the transport deadlines are controlled. */
export function stalledPrimary(service: "POI" | "OSRM", reply?: () => Response) {
  const timeoutMs = 5_000;
  const requests: { url: string; init: RequestInit }[] = [];
  const dispatched = [Promise.withResolvers<AbortSignal>(), Promise.withResolvers<AbortSignal>()];
  const aborts: number[] = [];
  const cleanup = Promise.withResolvers<Response>();
  async function fetchImpl(url: string, init: RequestInit) {
    const index = requests.length;
    requests.push({ url, init });
    const signal = init.signal!;
    dispatched[index].resolve(signal);
    if (index === 1 && reply) return reply();
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          aborts.push(index);
          reject(signal.reason);
        },
        { once: true },
      );
    });
    return Promise.race([aborted, cleanup.promise]);
  }
  async function run<T>(start: () => Promise<T>) {
    const deadlines = registeredResponseDeadline(timeoutMs, 2);
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<never>((_, reject) => {
      watchdog = setTimeout(
        () => reject(new Error(`${service}_CHAIN_SETTLED_WITHIN_BUDGET`)),
        watchdogMs(6_500),
      );
    });
    let pending: Promise<T> | undefined;
    try {
      pending = start();
      const settled = pending.then(() => null);
      for (const [index, dispatch] of dispatched.entries()) {
        const signal = await Promise.race([dispatch.promise, settled, budget]);
        expect(signal, `${service}_REQUEST_${index}_DISPATCHED`).not.toBeNull();
        expect(requests).toHaveLength(index + 1);
        deadlines.advanceTo(timeoutMs - 1, index);
        expect(signal!.aborted, `${service}_EARLY_ABORT`).toBe(false);
        if (index === 1 && reply) break;
        deadlines.advanceTo(timeoutMs, index);
        expect(aborts, `${service}_${index ? "FALLBACK" : "PRIMARY"}_ABORT_OBSERVED`).toEqual(
          index ? [0, 1] : [0],
        );
      }
      const result = await Promise.race([pending, budget]);
      expect(requests[1].init.signal!.aborted).toBe(!reply);
      deadlines.assertCleared();
      return result;
    } finally {
      deadlines.restore();
      clearTimeout(watchdog);
      // Drain even a missing abort before afterEach removes real admission state.
      cleanup.resolve(new Response(null, { status: 503 }));
      await pending;
    }
  }
  return { timeoutMs, requests, fetchImpl, run };
}
