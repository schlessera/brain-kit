/**
 * Controlled time for the bound a refused model request waits for its Google audit line, at admission (#5612 item 46,
 * part C1's review F1 and F4) and at the inference relay's dispatch boundary (`recordingSettled`). Only a timer armed
 * for exactly `delay` moves with `advance`; every other timer stays real, so a
 * bound of any other length is not held back and shows as an answer too early or too late. The caller names `delay`
 * as the product's promised timing, never as the production constant.
 *
 * A bound armed as `AbortSignal.timeout(delay)` is controlled the same way. Such a signal can never be cleared, so it
 * stays live until its time comes: a wait that leaves one behind shows in `live`, as an uncleared timer does.
 */
export function refusalRecordClock(delay: number) {
  const timeout = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!;
  const clear = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout")!;
  const signalTimeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
  const nativeSet = globalThis.setTimeout,
    nativeClear = globalThis.clearTimeout,
    nativeSignalTimeout = AbortSignal.timeout.bind(AbortSignal);
  /** Each controlled timer not yet fired or cleared, by its handle, with when it fires. */
  const live = new Map<object, { due: number; fire: () => void }>();
  let now = 0,
    armed = 0;
  const arm = (fire: () => void): object => {
    const handle = {
      ref() {
        return handle;
      },
      unref() {
        return handle;
      },
      hasRef: () => false,
    };
    armed++;
    live.set(handle, { due: now + delay, fire });
    return handle;
  };
  Object.defineProperty(globalThis, "setTimeout", {
    ...timeout,
    value: (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
      ms === delay ? arm(() => callback(...args)) : nativeSet(callback, ms, ...args),
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    ...clear,
    value: (handle: ReturnType<typeof setTimeout>) => {
      if (!live.delete(handle as unknown as object)) nativeClear(handle);
    },
  });
  Object.defineProperty(AbortSignal, "timeout", {
    ...signalTimeout,
    value: (ms: number) => {
      if (ms !== delay) return nativeSignalTimeout(ms);
      const controller = new AbortController();
      arm(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")));
      return controller.signal;
    },
  });
  return {
    /** Every controlled timer armed since installation. */
    get armed() {
      return armed;
    },
    /** Controlled timers armed and neither fired nor cleared. */
    get live() {
      return live.size;
    },
    /** Moves controlled time on by `ms`, firing each timer whose time has come, in order. */
    advance(ms: number) {
      now += ms;
      for (;;) {
        const next = [...live]
          .filter(([, timer]) => timer.due <= now)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) return;
        live.delete(next[0]);
        next[1].fire();
      }
    },
    restore() {
      live.clear();
      Object.defineProperty(globalThis, "setTimeout", timeout);
      Object.defineProperty(globalThis, "clearTimeout", clear);
      Object.defineProperty(AbortSignal, "timeout", signalTimeout);
    },
  };
}
