/**
 * The hint delay's clock, held by the test: `setTimeout`, `clearTimeout` and
 * `performance.now()` move only when the test moves them. Unlike a fake timer
 * library it can also do what a browser is not supposed to: run a timer
 * before it is due, or run one that was cancelled (#6857).
 */
interface Request {
  id: number;
  delay: number;
  due: number;
  run: () => void;
}

export function holdHintClock() {
  const saved = (["setTimeout", "clearTimeout"] as const).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)!] as const,
  );
  const savedNow = Object.getOwnPropertyDescriptor(performance, "now");
  // Whole, so that a sum of whole delays is exact.
  let now = Math.ceil(performance.now());
  const start = now;
  let ids = 0;
  const cancelled: Request[] = [];
  const pending = new Map<number, Request>();
  const set = (key: "setTimeout" | "clearTimeout", value: unknown) =>
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  set("setTimeout", (run: () => void, delay = 0) => {
    // A browser drops a delay's fraction.
    const request = { id: ++ids, delay, due: now + Math.trunc(delay), run };
    pending.set(request.id, request);
    return request.id;
  });
  set("clearTimeout", (id: number | undefined) => {
    const request = id === undefined ? undefined : pending.get(id);
    if (!request) return;
    pending.delete(request.id);
    cancelled.push(request);
  });
  Object.defineProperty(performance, "now", {
    configurable: true,
    writable: true,
    value: () => now,
  });
  return {
    /** Milliseconds since the clock was held. */
    elapsed: () => now - start,
    /** The delays of the timers still waiting, oldest first. */
    waiting: () => [...pending.values()].map((request) => request.delay),
    /** Moves to `at` ms, running each timer when it is due. */
    advanceTo(at: number) {
      const target = start + at;
      for (;;) {
        const next = [...pending.values()]
          .filter((request) => request.due <= target)
          .toSorted((a, b) => a.due - b.due || a.id - b.id)[0];
        if (!next) break;
        pending.delete(next.id);
        now = Math.max(now, next.due);
        next.run();
      }
      now = target;
    },
    /** Moves to `at` ms and runs the one waiting timer there, before it is due. */
    wakeEarlyAt(at: number) {
      const [only, ...others] = pending.values();
      if (!only || others.length) throw new Error(`${pending.size} timers wait, not one`);
      if (start + at >= only.due) throw new Error("the timer would not be early");
      pending.delete(only.id);
      now = start + at;
      only.run();
    },
    /** Every callback cancelled so far, for the test to run late. */
    cancelled: () => cancelled.map((request) => request.run),
    release() {
      for (const [key, descriptor] of saved) Object.defineProperty(globalThis, key, descriptor);
      if (savedNow) Object.defineProperty(performance, "now", savedNow);
      else Reflect.deleteProperty(performance, "now");
    },
  };
}
export type HintClock = ReturnType<typeof holdHintClock>;
