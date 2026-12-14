import { describe, expect, test } from "bun:test";
import { createKeyedLock, LockBusyError } from "../src/server/keyed-lock.js";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
/**
 * The lock's own clock, moved by the test: `now` moves alone, and an armed timer runs only when the test runs it, as
 * a stalled event loop leaves a due timer unfired.
 */
function manualClock() {
  const timers = new Map<number, () => void>();
  let next = 0,
    time = 0;
  return {
    now: () => time,
    /** Moves the lock's clock to `at`, running no timer. */
    set: (at: number) => {
      time = at;
    },
    setTimeout(callback: () => void) {
      timers.set(++next, callback);
      return next as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(timer: ReturnType<typeof setTimeout>) {
      timers.delete(timer as unknown as number);
    },
    /** How many timers are armed and not yet run or cleared. */
    armed: () => timers.size,
  };
}
/** The acquire's release function, or what it rejected with: settled either way, so no rejection goes unawaited. */
const settle = (acquire: Promise<() => void>): Promise<(() => void) | unknown> =>
  acquire.then(
    (release) => release,
    (error: unknown) => error,
  );

describe("createKeyedLock", () => {
  test("same key serializes FIFO", async () => {
    const lock = createKeyedLock();
    const order: number[] = [];
    const r1 = await lock.acquire("k");
    const p2 = lock.acquire("k").then((r) => {
      order.push(2);
      return r;
    });
    const p3 = lock.acquire("k").then((r) => {
      order.push(3);
      return r;
    });
    await tick();
    expect(order).toEqual([]); // both parked behind the holder
    r1();
    (await p2)();
    (await p3)();
    expect(order).toEqual([2, 3]);
    expect(lock.locked).toBe(false);
  });

  test("different keys are fully independent", async () => {
    const lock = createKeyedLock();
    const ra = await lock.acquire("a");
    const rb = await lock.acquire("b"); // resolves immediately despite "a" held
    expect(lock.heldKeys.sort()).toEqual(["a", "b"]);
    ra();
    rb();
    expect(lock.heldKeys).toEqual([]);
  });

  test("double release is a no-op and cannot free the next holder's slot", async () => {
    const lock = createKeyedLock();
    const r1 = await lock.acquire("k");
    const p2 = lock.acquire("k");
    r1();
    r1(); // second call must not shift the new holder off the queue
    const r2 = await p2;
    expect(lock.locked).toBe(true);
    r2();
    expect(lock.locked).toBe(false);
  });

  test("a bounded wait rejects LockBusyError and leaves the queue intact", async () => {
    const lock = createKeyedLock();
    const r1 = await lock.acquire("k");
    const bounded = lock.acquire("k", { timeoutMs: 10 });
    const patient = lock.acquire("k"); // enqueued AFTER the bounded waiter
    await expect(bounded).rejects.toBeInstanceOf(LockBusyError);
    // The timed-out waiter left the queue: releasing grants the patient one,
    // not a dead slot.
    r1();
    const r3 = await patient;
    expect(lock.locked).toBe(true);
    r3();
    expect(lock.locked).toBe(false);
  });

  test("a waiter granted before its timeout keeps the lock (timer is disarmed)", async () => {
    const lock = createKeyedLock();
    const r1 = await lock.acquire("k");
    const p2 = lock.acquire("k", { timeoutMs: 30 });
    r1(); // grant well before the timer
    const r2 = await p2;
    await new Promise((r) => setTimeout(r, 40)); // outlive the timeout window
    expect(lock.locked).toBe(true); // still held — no late rejection fired
    r2();
  });

  // #6061 item 6: the grant reads the lock's own clock. A release that comes once a bounded waiter's wait is due, its
  // timer not yet run (as a stalled event loop leaves it), never hands that waiter the lock: it rejects as its timer
  // would have, and the next waiter is granted instead.
  test("a waiter whose bounded wait is due when the lock is released is never granted (#6061)", async () => {
    const clock = manualClock();
    const lock = createKeyedLock(clock);
    const r1 = await lock.acquire("k");
    const bounded = settle(lock.acquire("k", { timeoutMs: 100 }));
    const patient = settle(lock.acquire("k"));
    clock.set(100);
    r1();
    const refused = await bounded;
    expect(
      refused instanceof LockBusyError && refused.waitedMs,
      "KEYED_LOCK_OVERDUE_WAITER_REFUSED",
    ).toBe(100);
    const next = await patient;
    expect(typeof next, "KEYED_LOCK_OVERDUE_NEXT_WAITER_GRANTED").toBe("function");
    expect(lock.heldKeys, "KEYED_LOCK_OVERDUE_NEXT_WAITER_HOLDS").toEqual(["k"]);
    (next as () => void)();
    expect(lock.locked).toBe(false);
    // Its timer was disarmed with it: nothing of it is left to fire.
    expect(clock.armed(), "KEYED_LOCK_OVERDUE_TIMER_DISARMED").toBe(0);
  });

  test("a waiter released to a moment before its wait is due is granted, and an unbounded one whenever it comes (#6061)", async () => {
    const clock = manualClock();
    const lock = createKeyedLock(clock);
    const r1 = await lock.acquire("k");
    const bounded = settle(lock.acquire("k", { timeoutMs: 100 }));
    const unbounded = settle(lock.acquire("k"));
    clock.set(99);
    r1();
    const granted = await bounded;
    expect(typeof granted, "KEYED_LOCK_BEFORE_DUE_GRANTED").toBe("function");
    clock.set(10_000);
    (granted as () => void)();
    const late = await unbounded;
    expect(typeof late, "KEYED_LOCK_UNBOUNDED_GRANTED_LATE").toBe("function");
    (late as () => void)();
    expect(lock.locked).toBe(false);
  });

  test("an uncontended bounded acquire resolves immediately", async () => {
    const lock = createKeyedLock();
    const release = await lock.acquire("k", { timeoutMs: 1 });
    expect(lock.locked).toBe(true);
    release();
  });

  test("withLock releases on throw", async () => {
    const lock = createKeyedLock();
    await expect(
      lock.withLock("k", () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(lock.locked).toBe(false);
  });

  test("LockBusyError names the key and the wait", async () => {
    const lock = createKeyedLock();
    const release = await lock.acquire("repo-git");
    try {
      await lock.acquire("repo-git", { timeoutMs: 5 });
      throw new Error("expected rejection");
    } catch (err) {
      expect(err).toBeInstanceOf(LockBusyError);
      expect((err as LockBusyError).key).toBe("repo-git");
      expect((err as LockBusyError).waitedMs).toBe(5);
    } finally {
      release();
    }
  });
});
