import type { Every } from "../cron/scratch-prune.js";
import { googleFailureClass } from "./call-log.js";
import { GOOGLE_HOST_LEASE_RENEW_MS, type GoogleHostLease } from "./host-lease.js";
import type { createGoogleStateWrites } from "./state-writes.js";

/** How often a running host prunes expired inverses (plan §7, "pruned hourly"; #5128). */
const GOOGLE_INVERSE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function interrupted(undo: boolean, calendar: boolean) {
  if (calendar) return undo ? "Calendar compensating change" : "Calendar write";
  return undo ? "Gmail undo" : "Gmail write";
}

function settledCount(count: number, action: string) {
  return count > 0 ? `${count} interrupted ${action}${count === 1 ? "" : "s"}` : null;
}

/** Failed startup cleanup restricts only Google writes. Mechanical recovery is
 * retried with capped backoff; the owner's host log retains each cause. It
 * first writes this host's lease (`lease`, #5604), then clears send locks,
 * settles every write a stopped host left (#5520, #5577), then prunes expired
 * inverses, all before writes are ready: no write of this process can have a
 * row the settlement touches, and an expired one is settled before the prune,
 * which keeps it (#5577). Another host sharing the database keeps its rows:
 * the cleanup and the settlement take only the rows whose host's lease has
 * lapsed or is absent (`leaseLapsed`, `packages/ui-server/src/google/host-lease.ts`).
 * Once the lease is held, and never before, `clearOldReads` removes the read
 * grants and the read answers still waiting to be chosen that a stopped host
 * left (#5604 item 29). Nothing reads or shows them, so its failure restricts
 * nothing: it is logged, and a retry of the start runs it again.
 * The host log gets one line with the count settled, when there is one,
 * naming interrupted writes and interrupted undos apart (#5599 item 48), and
 * one line with the id of each write, or undo, whose record was unreadable,
 * settled as stored, naming which it was (#5592, #5599); the row keeps why and
 * when (#5604).
 *
 * The lease is renewed every 30 seconds (`GOOGLE_HOST_LEASE_RENEW_MS`) and
 * expired by `close`. A failed renewal restricts nothing on this host: a lease
 * that lapses only lets another host's start settle or drop this host's rows,
 * which ends a write still running unknown or its card refused, never
 * repeated. The first failure of a run of them is logged, and so is a renewal
 * that finds the lease had lapsed.
 *
 * A running host prunes again every hour (#5128), so an expired inverse and
 * its snapshot are gone within an hour of their expiry however long the host
 * runs; an `unknown` one stays until disconnect (#5577), and the row of a
 * write or an undo still in flight (`prepared`, `undoing`) until it settles,
 * each with its snapshot (`pruneExpiredInverses`). No hourly pass runs
 * before start-up has settled what a stopped process left, so the prune never
 * reaches a row before its settlement keeps it. A failed pass restricts
 * nothing: an expired inverse never executes. It is logged, and the next pass
 * tries again. `every` and `now` are the scheduler and clock, a test's own. */
export async function initializeGoogleWrites(
  state: ReturnType<typeof createGoogleStateWrites>,
  report: (message: string) => void,
  clearOldAllowances: () => Promise<void> = async () => {},
  options: {
    every?: Every;
    now?: () => number;
    lease?: GoogleHostLease;
    clearOldReads?: () => Promise<void>;
  } = {},
) {
  const now = options.now ?? Date.now;
  const lease = options.lease;
  let ready = false,
    closed = false,
    delay = 1_000,
    // Whether this host's lease was written: only then can a renewal find it lapsed, and `close` expire it.
    leased = false,
    renewalFailed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pass: Promise<void> | undefined,
    attempt: Promise<void> | undefined,
    renewal: Promise<void> | undefined;
  /** A report that fails changes nothing. */
  const tell = (message: string) => {
    try {
      report(message);
    } catch {
      /* Logging cannot stop boot/recovery. */
    }
  };
  const initialize = async () => {
    try {
      if (lease) {
        await lease.acquire(now());
        leased = true;
      }
      if (options.clearOldReads)
        await options
          .clearOldReads()
          .catch((cause: unknown) =>
            tell(
              `Google reads: the read grants and pending read answers of stopped hosts could not be removed (${googleFailureClass(cause)}); they stay unusable and unshown.`,
            ),
          );
      await clearOldAllowances();
      await state.clearSendLocksAtHostStart(now());
      const {
        settled,
        settledUndos,
        unreadable,
        unreadableUndos,
        calendar,
        unreadableOperations = [],
      } = await state.settleInterruptedInversesAtHostStart(now());
      const calendarWrites = calendar?.writes ?? 0,
        compensations = calendar?.compensations ?? 0;
      const undos = new Set(unreadableUndos);
      const unidentified = new Set(unreadableOperations);
      const unidentifiedUndos = unreadableOperations.filter((index) => undos.has(index)).length;
      const unidentifiedWrites = unidentified.size - unidentifiedUndos;
      const counts = [
        settledCount(settled - settledUndos - calendarWrites - unidentifiedWrites, "Gmail write"),
        settledCount(settledUndos - compensations - unidentifiedUndos, "Gmail undo"),
        settledCount(calendarWrites, "Calendar write"),
        settledCount(compensations, "Calendar compensating change"),
        settledCount(unidentified.size, "unidentified Google change"),
      ]
        .filter(Boolean)
        .join(" and ");
      if (counts) tell(`Google writes: host start settled ${counts} as unknown.`);
      const calendarRecords = new Set(calendar?.unreadable);
      for (const [place, id] of unreadable.entries()) {
        const action = unidentified.has(place)
          ? "unidentified Google change"
          : interrupted(undos.has(place), calendarRecords.has(place));
        tell(
          `Google writes: interrupted ${action} ${id} has an unreadable record; it was settled unknown with its record kept as stored.`,
        );
      }
      await state.pruneExpiredInverses(now());
      ready = !closed;
    } catch (cause) {
      try {
        report(`Google writes unavailable (state_unavailable): ${googleFailureClass(cause)}`);
      } catch {
        /* Logging cannot stop boot/recovery. */
      }
      if (!closed) {
        timer = setTimeout(() => {
          attempt = initialize();
        }, delay);
        timer.unref?.();
        delay = Math.min(30_000, delay * 2);
      }
    }
  };
  await initialize();
  /** One hourly pass; one still running when the next is due is left to finish. Never rejects. */
  const prune = (): Promise<void> => {
    if (closed || !ready) return Promise.resolve();
    pass ??= Promise.resolve()
      .then(() => state.pruneExpiredInverses(now()))
      .then(
        () => undefined,
        (cause: unknown) => {
          try {
            report(
              `Google writes: the hourly prune of expired undo records failed (${googleFailureClass(cause)}); the next pass is in an hour.`,
            );
          } catch {
            /* Logging cannot stop the next pass. */
          }
        },
      )
      .finally(() => {
        pass = undefined;
      });
    return pass;
  };
  const every: Every =
    options.every ??
    ((check, ms) => {
      const interval = setInterval(check, ms);
      // A closed test app must not be kept alive by it.
      interval.unref?.();
      return () => clearInterval(interval);
    });
  // The check answers with its pass, so a caller can wait for it.
  const cancel = every(() => prune(), GOOGLE_INVERSE_PRUNE_INTERVAL_MS);
  /** One renewal; one still running when the next is due is left to finish. Never rejects. */
  const renew = (): Promise<void> => {
    if (closed || !lease) return Promise.resolve();
    renewal ??= Promise.resolve()
      .then(() => {
        const at = now();
        return lease.renew(at).then((held) => {
          if (leased && (held === null || held <= at))
            tell(
              "Google writes: this host's lease had lapsed before it was renewed; a host that started meanwhile may have settled this host's running writes unknown or dropped its send locks, allowances and read grants.",
            );
          leased = true;
          renewalFailed = false;
        });
      })
      .catch((cause: unknown) => {
        if (!renewalFailed)
          tell(
            `Google writes: this host's lease could not be renewed (${googleFailureClass(cause)}); it is tried again every ${GOOGLE_HOST_LEASE_RENEW_MS / 1000} seconds.`,
          );
        renewalFailed = true;
      })
      .finally(() => {
        renewal = undefined;
      });
    return renewal;
  };
  const cancelRenewal = lease ? every(() => renew(), GOOGLE_HOST_LEASE_RENEW_MS) : () => {};
  return {
    ready: () => ready,
    /**
     * Stops the passes and, once a start or renewal still running has
     * settled, expires this host's lease, so the next host start settles what
     * it left. Never rejects; a failed release is logged, and the lease then
     * lapses on its own.
     */
    close: async (): Promise<void> => {
      closed = true;
      ready = false;
      clearTimeout(timer);
      cancel();
      cancelRenewal();
      await attempt;
      await renewal;
      if (!lease || !leased) return;
      try {
        await lease.release(now());
      } catch (cause) {
        tell(
          `Google writes: this host's lease could not be released (${googleFailureClass(cause)}); it lapses on its own.`,
        );
      }
    },
  };
}
