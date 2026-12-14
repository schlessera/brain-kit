/**
 * The Claude turn's shared write lock (`createTurnLockBinding`, `packages/ui-backend-claude/src/turn-lock.ts`) over
 * `createKeyedLock` (#6061 item 6): a tool whose bounded wait for the lock is due when the holder lets it go is
 * denied with the busy reason, as its timer would have denied it, and never runs late. Keyless and offline.
 */
import { describe, expect, test } from "bun:test";
import { createKeyedLock } from "@schlessera/brain-ui-sdk/server";
import { createTurnLockBinding } from "../src/turn-lock";

/**
 * The lock's own clock, moved by the test: time moves alone, and an armed timer runs only when the test runs it, as
 * a stalled event loop leaves a due timer unfired.
 */
function manualClock() {
  const timers = new Map<number, () => void>();
  let next = 0,
    time = 0;
  return {
    now: () => time,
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
  };
}

function binding(writeLock: ReturnType<typeof createKeyedLock>) {
  return createTurnLockBinding({
    turn: { ended: false, pendingReleases: new Map() },
    writeLock,
    lockWaitMs: 1_000,
    log: () => {},
  });
}

describe("Claude turn lock over an overdue wait (#6061)", () => {
  test("a tool whose bounded lock wait is due when the holder releases is denied busy and never holds the lock", async () => {
    const clock = manualClock();
    const lock = createKeyedLock(clock);
    const ithaca = binding(lock),
      aeaea = binding(lock);
    expect(await ithaca.acquireForTool("loom-1", "path:/ithaca/loom.md")).toEqual({ ok: true });
    const waiting = aeaea.acquireForTool("loom-2", "path:/ithaca/loom.md");
    // The wait's bound passes with its timer not yet run; then the holder lets the lock go.
    clock.set(1_000);
    ithaca.releaseForTool("loom-1");
    const answer = await waiting;
    expect(answer, "TURN_LOCK_OVERDUE_WAIT_DENIED_BUSY").toMatchObject({
      ok: false,
      reason: expect.stringContaining('The shared "path:/ithaca/loom.md" write lock is busy'),
    });
    expect(lock.heldKeys, "TURN_LOCK_OVERDUE_WAIT_NEVER_HOLDS").toEqual([]);
    ithaca.close();
    aeaea.close();
  });

  test("a tool released to a moment before its wait is due holds the lock", async () => {
    const clock = manualClock();
    const lock = createKeyedLock(clock);
    const ithaca = binding(lock),
      aeaea = binding(lock);
    await ithaca.acquireForTool("loom-1", "path:/ithaca/loom.md");
    const waiting = aeaea.acquireForTool("loom-2", "path:/ithaca/loom.md");
    clock.set(999);
    ithaca.releaseForTool("loom-1");
    expect(await waiting, "TURN_LOCK_BEFORE_DUE_GRANTED").toEqual({ ok: true });
    expect(lock.heldKeys).toEqual(["path:/ithaca/loom.md"]);
    aeaea.releaseForTool("loom-2");
    ithaca.close();
    aeaea.close();
  });
});
