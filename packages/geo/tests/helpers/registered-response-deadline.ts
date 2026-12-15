import assert from "node:assert/strict";

/** Capture only the registered response deadline; all fixture watchdogs stay native. */
export function registeredResponseDeadline(timeoutMs = 500, expectedRequests = 1) {
  const setDescriptor = Object.getOwnPropertyDescriptor(globalThis, "setTimeout")!;
  const clearDescriptor = Object.getOwnPropertyDescriptor(globalThis, "clearTimeout")!;
  const nativeSet = setTimeout,
    nativeClear = clearTimeout;
  const deadlines: {
    callback: () => void;
    handle: ReturnType<typeof setTimeout>;
    ms: number;
    cleared: boolean;
    fired: boolean;
  }[] = [];
  function restore() {
    Object.defineProperty(globalThis, "setTimeout", setDescriptor);
    Object.defineProperty(globalThis, "clearTimeout", clearDescriptor);
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, "setTimeout"), setDescriptor);
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, "clearTimeout"), clearDescriptor);
  }
  try {
    Object.defineProperty(globalThis, "setTimeout", {
      ...setDescriptor,
      value: (callback: (...args: unknown[]) => void, ms: number, ...args: unknown[]) => {
        // Match the direct caller, leaving lock release and nested fixture timers native.
        const caller = new Error().stack?.split("\n")[2] ?? "";
        if (!/\bexchange \(.*\/geo\/src\/server\/io\.ts:/.test(caller))
          return nativeSet(callback, ms, ...args);
        const handle = {} as ReturnType<typeof setTimeout>;
        deadlines.push({
          callback: () => callback(...args),
          handle,
          ms,
          cleared: false,
          fired: false,
        });
        return handle;
      },
    });
    Object.defineProperty(globalThis, "clearTimeout", {
      ...clearDescriptor,
      value: (handle: ReturnType<typeof setTimeout>) => {
        const deadline = deadlines.find((item) => item.handle === handle);
        if (deadline) deadline.cleared = true;
        else nativeClear(handle);
      },
    });
  } catch (error) {
    restore();
    throw error;
  }
  return {
    advanceTo(ms: number, index = 0) {
      const deadline = deadlines[index];
      assert(deadline, "GEO_REGISTERED_RESPONSE_DEADLINE_CAPTURED");
      assert.equal(deadline.ms, timeoutMs, "GEO_RESPONSE_DEADLINE_BUDGET");
      if (ms >= deadline.ms && !deadline.cleared && !deadline.fired) {
        deadline.fired = true;
        deadline.callback();
      }
    },
    assertCleared() {
      assert.equal(deadlines.length, expectedRequests, "GEO_ONE_DEADLINE_PER_REQUEST");
      assert(deadlines[0].fired, "GEO_RESPONSE_DEADLINE_DELIVERED");
      assert(
        deadlines.every((timer) => timer.cleared),
        "GEO_RESPONSE_DEADLINE_CLEARED",
      );
    },
    restore,
  };
}
