/**
 * A refused end-of-turn worker cleanup has an owner (#2871): the
 * reconciler retains the retryable close and the reservation, retries with
 * capped backoff without giving up, and releases exactly once, only after a close
 * is confirmed. Shutdown neither releases nor waits. An entry retained for an
 * owner stops with that owner's disposal, and no other entry does (#5612 item
 * 90).
 */
import { expect, test } from "bun:test";
import {
  createCleanupReconciler,
  type CleanupReconcilerOptions,
  type RetainedCleanup,
} from "../src/server/cleanup-reconciler.js";

const MiB = 1024 * 1024;
const refusal = () =>
  Object.assign(new Error("worker_identity_cleanup_unconfirmed: Odysseus fixture"), {
    cleanupUnconfirmed: true,
  });

/** Retries run only when the test says so; delays are recorded. */
function manualClock() {
  const pending: Array<{ run: () => void; delayMs: number; cancelled: boolean }> = [];
  const schedule: NonNullable<CleanupReconcilerOptions["schedule"]> = (run, delayMs) => {
    const entry = { run, delayMs, cancelled: false };
    pending.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };
  return {
    schedule,
    delays: () => pending.map((entry) => entry.delayMs),
    live: () => pending.filter((entry) => !entry.cancelled).length,
    /** Runs every retry scheduled so far, then lets their closes settle. */
    async tick() {
      for (const entry of pending.splice(0)) if (!entry.cancelled) entry.run();
      for (let i = 0; i < 5; i++) await Promise.resolve();
      await Bun.sleep(0);
    },
  };
}

function refusingCleanup(refusals: number) {
  let calls = 0,
    released = 0;
  const cleanup: RetainedCleanup = {
    bytes: 4 * MiB,
    turnTempBytes: MiB,
    close: async () => {
      calls++;
      if (calls <= refusals) throw refusal();
    },
    release: () => {
      released++;
    },
  };
  return { cleanup, calls: () => calls, released: () => released };
}

test("a cleanup refused N times is retried with backoff and released exactly once, only after confirmation", async () => {
  const clock = manualClock(),
    logs: string[] = [];
  const reconciler = createCleanupReconciler({
    attempts: 5,
    baseDelayMs: 10,
    maxDelayMs: 25,
    schedule: clock.schedule,
    log: (message) => {
      logs.push(message);
    },
  });
  const fixture = refusingCleanup(3);
  reconciler.retain(fixture.cleanup);
  reconciler.retain(fixture.cleanup);
  expect(fixture.calls(), "RETAIN_DOES_NOT_CLOSE_SYNCHRONOUSLY").toBe(0);
  for (let refused = 1; refused <= 3; refused++) {
    await clock.tick();
    expect(fixture.calls(), "ONE_CLOSE_PER_RETRY").toBe(refused);
    expect(fixture.released(), "RESERVATION_HELD_WHILE_CLOSE_REFUSED").toBe(0);
    expect(reconciler.held, "RECONCILER_KEEPS_THE_REFUSED_CLEANUP").toBe(1);
  }
  await clock.tick();
  expect(fixture.calls(), "CONFIRMING_CLOSE_ATTEMPTED").toBe(4);
  expect(fixture.released(), "CONFIRMED_CLOSE_RELEASES_ONCE").toBe(1);
  expect(reconciler.held, "CONFIRMED_CLEANUP_NO_LONGER_HELD").toBe(0);
  expect(clock.delays(), "NO_RETRY_AFTER_CONFIRMATION").toEqual([]);
  // Repeated retention and shutdown after confirmation release nothing again.
  reconciler.retain(fixture.cleanup);
  reconciler.close();
  await clock.tick();
  expect(fixture.released(), "RELEASED_EXACTLY_ONCE").toBe(1);
  expect(
    logs.filter((line) => line.includes("after")),
    "NO_TERMINAL_FAILURE_ON_CONFIRMATION",
  ).toEqual([]);
});

test("retry delays double from the base and stop at the maximum", async () => {
  const clock = manualClock(),
    seen: number[] = [];
  const schedule: NonNullable<CleanupReconcilerOptions["schedule"]> = (run, delayMs) => {
    seen.push(delayMs);
    return clock.schedule(run, delayMs);
  };
  const reconciler = createCleanupReconciler({
    attempts: 5,
    baseDelayMs: 10,
    maxDelayMs: 25,
    schedule,
    log: () => {},
  });
  reconciler.retain(refusingCleanup(Infinity).cleanup);
  for (let i = 0; i < 6; i++) await clock.tick();
  expect(seen, "BOUNDED_EXPONENTIAL_BACKOFF").toEqual([10, 20, 25, 25, 25, 25, 25]);
  reconciler.close();
});

test("a cleanup refused beyond the foreground limit keeps retrying and releases only on confirmation", async () => {
  const clock = manualClock(),
    logs: Array<{ message: string; error: unknown }> = [];
  const reconciler = createCleanupReconciler({
    attempts: 3,
    baseDelayMs: 1,
    schedule: clock.schedule,
    log: (message, error) => {
      logs.push({ message, error });
    },
  });
  const fixture = refusingCleanup(6);
  reconciler.retain(fixture.cleanup);
  for (let i = 0; i < 6; i++) await clock.tick();
  expect(fixture.calls(), "RETRIES_BEYOND_FOREGROUND_LIMIT").toBe(6);
  expect(clock.live(), "RECONCILIATION_REMAINS_OWNED").toBe(1);
  expect(fixture.released(), "TERMINAL_FAILURE_NEVER_RELEASES").toBe(0);
  expect(reconciler.held, "TERMINAL_FAILURE_STAYS_HELD").toBe(1);
  expect(logs.length, "TERMINAL_FAILURE_LOGGED_ONCE").toBe(1);
  expect(logs[0]!.message, "TERMINAL_FAILURE_NAMES_THE_HELD_ALLOWANCE").toContain(
    "4 MiB of runtime state and 1 MiB of turn temp stay charged",
  );
  expect(String(logs[0]!.error), "TERMINAL_FAILURE_KEEPS_THE_CAUSE").toContain(
    "worker_identity_cleanup_unconfirmed",
  );
  await clock.tick();
  expect(fixture.released(), "LATE_CONFIRMATION_RELEASES_ONCE").toBe(1);
  expect(reconciler.held).toBe(0);
  await clock.tick();
  expect(fixture.released()).toBe(1);
  reconciler.close();
});

test("shutdown during a retry neither releases nor waits for the close in flight", async () => {
  const clock = manualClock(),
    logs: string[] = [];
  const reconciler = createCleanupReconciler({
    attempts: 5,
    baseDelayMs: 1,
    schedule: clock.schedule,
    log: (message) => {
      logs.push(message);
    },
  });
  const gate = Promise.withResolvers<void>();
  let released = 0,
    calls = 0,
    stopped: AbortSignal | undefined;
  const inFlight: RetainedCleanup = {
    bytes: 2 * MiB,
    turnTempBytes: MiB,
    close: (signal) => {
      calls++;
      stopped = signal;
      return gate.promise;
    },
    release: () => {
      released++;
    },
  };
  const waiting = refusingCleanup(0);
  reconciler.retain(inFlight);
  await clock.tick();
  expect(calls, "CLOSE_IN_FLIGHT").toBe(1);
  expect(stopped?.aborted, "CLOSE_IN_FLIGHT_NOT_STOPPED_BEFORE_SHUTDOWN_CONTROL").toBe(false);
  reconciler.retain(waiting.cleanup);
  // Synchronous: it cannot wait for the held close.
  const summary = reconciler.close();
  // #5612 item 90: the close in flight is told, so it records and releases nothing after it.
  expect(stopped?.aborted, "SHUTDOWN_STOPS_THE_CLOSE_IN_FLIGHT").toBe(true);
  expect(summary, "SHUTDOWN_REPORTS_EVERYTHING_HELD").toEqual({
    held: 2,
    bytes: 6 * MiB,
    turnTempBytes: 2 * MiB,
  });
  expect(
    logs.some((line) => line.includes("stopped with 2 unconfirmed cleanups")),
    "SHUTDOWN_LOGS_WHAT_IS_HELD",
  ).toBe(true);
  expect(clock.live(), "SHUTDOWN_CANCELS_RETRY_TIMERS").toBe(0);
  gate.resolve();
  await clock.tick();
  expect(released, "SHUTDOWN_DOES_NOT_RELEASE_A_CLOSE_CONFIRMED_AFTER_IT").toBe(0);
  expect(waiting.calls(), "SHUTDOWN_CANCELS_PENDING_RETRIES").toBe(0);
  expect(waiting.released(), "SHUTDOWN_RELEASES_NOTHING").toBe(0);
  expect(reconciler.close().held, "SHUTDOWN_IS_IDEMPOTENT").toBe(2);
});

/**
 * #5612 item 84: a native stage's deletion, refused while its worker's end was
 * unknown, is handed over once that end is confirmed. Its owner's refusal was
 * no attempt of it, so its first attempt runs at once; a refusal of that one
 * is retried on the usual schedule. A reconciler that has shut down runs no
 * attempt at all: nothing is deleted after disposal.
 */
test("a cleanup retained to run now is attempted at once, retried from the base delay when refused, and never attempted after shutdown (#5612 item 84)", async () => {
  const clock = manualClock(),
    logs: string[] = [];
  const reconciler = createCleanupReconciler({
    attempts: 5,
    baseDelayMs: 10,
    maxDelayMs: 25,
    schedule: clock.schedule,
    log: (message) => {
      logs.push(message);
    },
  });
  const fixture = refusingCleanup(1);
  reconciler.retain(fixture.cleanup, undefined, { now: true });
  expect(
    { calls: fixture.calls(), held: reconciler.held },
    "NOW_ATTEMPTS_AT_ONCE_AND_KEEPS_IT_HELD",
  ).toEqual({ calls: 1, held: 1 });
  await clock.tick();
  expect(clock.delays(), "REFUSED_FIRST_ATTEMPT_RETRIED_FROM_THE_BASE_DELAY").toEqual([10]);
  await clock.tick();
  expect(
    { calls: fixture.calls(), released: fixture.released(), held: reconciler.held },
    "RETRY_AFTER_A_REFUSED_FIRST_ATTEMPT_CONFIRMS_AND_RELEASES_ONCE",
  ).toEqual({ calls: 2, released: 1, held: 0 });
  reconciler.close();
  // Handed over after shutdown: held, logged, and never attempted.
  const late = refusingCleanup(0);
  reconciler.retain(late.cleanup, undefined, { now: true });
  await clock.tick();
  expect(
    { calls: late.calls(), released: late.released(), held: reconciler.held },
    "SHUT_DOWN_RECONCILER_ATTEMPTS_NOTHING_NOW",
  ).toEqual({ calls: 0, released: 0, held: 1 });
  expect(
    logs.some((line) => line.includes("unconfirmed during shutdown")),
    "LATE_HANDOVER_LOGGED_AS_HELD_AT_SHUTDOWN",
  ).toBe(true);
});

/**
 * #5612 item 90 (part L1's review F1): an entry retained for an owner, an
 * app's native manager, stops with that owner's disposal, as all stop at
 * shutdown: a pending retry never runs, a close in flight is told and its
 * confirmation releases nothing, and a later handover for that owner is never
 * attempted. Another owner's entry, and one with no owner, go on.
 */
test("an owner's disposal stops only its own entries: no retry, a close in flight told, no release after it, no later attempt (#5612 item 90)", async () => {
  const clock = manualClock(),
    logs: string[] = [];
  const reconciler = createCleanupReconciler({
    attempts: 5,
    baseDelayMs: 10,
    schedule: clock.schedule,
    log: (message) => {
      logs.push(message);
    },
  });
  const ithaca = {},
    sparta = {};
  // Ithaca's: one awaiting its retry, one whose close is in flight.
  const pending = refusingCleanup(0);
  const gate = Promise.withResolvers<void>();
  let inFlightReleased = 0,
    stopped: AbortSignal | undefined;
  const inFlight: RetainedCleanup = {
    bytes: 2 * MiB,
    turnTempBytes: 0,
    close: (signal) => {
      stopped = signal;
      return gate.promise;
    },
    release: () => {
      inFlightReleased++;
    },
  };
  reconciler.retain(pending.cleanup, refusal(), { owner: ithaca });
  reconciler.retain(inFlight, refusal(), { now: true, owner: ithaca });
  // Sparta's refuses once; another has no owner at all.
  const other = refusingCleanup(1),
    unowned = refusingCleanup(0);
  reconciler.retain(other.cleanup, refusal(), { owner: sparta });
  reconciler.retain(unowned.cleanup, refusal());
  expect(
    { held: reconciler.held, stopped: stopped?.aborted },
    "EVERY_OWNERS_ENTRIES_HELD_CONTROL",
  ).toEqual({ held: 4, stopped: false });
  expect(reconciler.stop(ithaca), "DISPOSAL_STOPS_AND_REPORTS_ONLY_ITS_OWN_ENTRIES").toEqual({
    held: 2,
    bytes: 6 * MiB,
    turnTempBytes: MiB,
  });
  expect(
    { held: reconciler.held, stopped: stopped?.aborted },
    "DISPOSAL_FORGETS_ITS_ENTRIES_AND_TELLS_THE_CLOSE_IN_FLIGHT",
  ).toEqual({ held: 2, stopped: true });
  expect(
    logs.filter((line) => line.includes("owner's disposal")),
    "DISPOSAL_LOGS_WHAT_ITS_ENTRIES_STILL_CHARGE",
  ).toEqual([
    "Worker cleanup reconciliation stopped with its owner's disposal, 2 unconfirmed cleanups still holding 6 MiB of runtime state and 1 MiB of turn temp.",
  ]);
  gate.resolve();
  await clock.tick();
  await clock.tick();
  expect(
    {
      pendingCalls: pending.calls(),
      pendingReleased: pending.released(),
      inFlightReleased,
      otherCalls: other.calls(),
      otherReleased: other.released(),
      unownedReleased: unowned.released(),
      held: reconciler.held,
    },
    "DISPOSED_OWNERS_ENTRIES_STOP_AND_THE_OTHERS_GO_ON",
  ).toEqual({
    pendingCalls: 0,
    pendingReleased: 0,
    inFlightReleased: 0,
    otherCalls: 2,
    otherReleased: 1,
    unownedReleased: 1,
    held: 0,
  });
  // Handed over after its owner's disposal: never held, never attempted.
  const late = refusingCleanup(0);
  reconciler.retain(late.cleanup, refusal(), { now: true, owner: ithaca });
  await clock.tick();
  expect(
    { calls: late.calls(), held: reconciler.held },
    "HANDOVER_AFTER_DISPOSAL_IS_NEVER_ATTEMPTED",
  ).toEqual({ calls: 0, held: 0 });
  expect(
    logs.some((line) => line.includes("unconfirmed after its owner was disposed")),
    "HANDOVER_AFTER_DISPOSAL_LOGGED",
  ).toBe(true);
  expect(reconciler.stop(ithaca), "DISPOSAL_IS_IDEMPOTENT").toEqual({
    held: 0,
    bytes: 0,
    turnTempBytes: 0,
  });
  reconciler.close();
});
