/**
 * The durable record of the Google home check's refusals (#5612 item 60).
 * The host's Google availability (`GoogleAvailabilityStatus`,
 * `packages/ui-server/src/google/credential.ts`) reaches `/api/status` and a
 * host-log line per change, and neither outlives the cause being fixed or the
 * host restarting. Each change into a refusal by the Google home's check (a
 * `home_*` reason but `home_unset`), and each change out of one, is kept here as the
 * governance event `google_availability`, where the owner reads the other
 * causes the host records: once per change, compared with the last change
 * this brain recorded, so a restart that finds the home as it was records
 * nothing, and one that finds it fixed records that the refusal ended.
 *
 * It is an audit trail, not a guard: nothing waits on it, and a write it
 * cannot commit changes no answer. Its baseline (#5612 item 67) is the last
 * change that committed: each change that differs from the newest one queued
 * or committed joins an ordered queue in memory, and the queue is written
 * head first, one write at a time. A refused write keeps its change at the
 * head, WARNs once for it and is tried again at the next change or on a
 * backoff timer, whichever comes first, so no later change is kept before it
 * or against a baseline it never set. A restart loses only what is still
 * queued, which the host log already holds; the newest event outlives the
 * unbound retention (`insertGovernanceEvent`,
 * `packages/ui-server/src/governance/events.ts`), so the next start compares
 * with it.
 */
import type { Database } from "bun:sqlite";
import type { GovernanceEventInput } from "../governance/events.js";

/** An availability change as the credential reports it: what Google is now, and why it is unavailable. */
interface GoogleAvailabilityChange {
  state: "available" | "unavailable";
  reason: string | null;
}

interface GoogleAvailabilityRecord {
  /** Told each availability change; records one event where the home check's refusal begins, changes or ends. Never throws. */
  observe(change: GoogleAvailabilityChange): void;
  /**
   * Stops the record: what is still queued is dropped, as a restart drops it,
   * and nothing is tried again. A write already handed to the writer may still land.
   */
  close(): void;
}

/** A change not yet committed: the event that keeps it, and how often its write was refused. */
interface Pending {
  event: GovernanceEventInput<"google_availability">;
  /** The home reason it leaves Google unavailable for, or null: the baseline once it commits. */
  home: string | null;
  refusals: number;
}

/** The longest wait before a refused change is tried again. */
const RETRY_MAX_MS = 5 * 60 * 1000;

/**
 * The home check's refusal a change names, or null. `home_unset` is not one:
 * no home is configured, so no check ran, and a host that does not use Google
 * keeps no record of it.
 */
const homeReason = (change: GoogleAvailabilityChange): string | null =>
  change.state === "unavailable" &&
  change.reason?.startsWith("home_") &&
  change.reason !== "home_unset"
    ? change.reason
    : null;

/**
 * The home reason this brain's last recorded change left Google unavailable
 * for, or null: none recorded, or the last one ended a refusal.
 */
function lastRecorded(db: Database): string | null {
  const row = db
    .query(
      "SELECT payload FROM governance_events WHERE kind = 'google_availability' ORDER BY id DESC LIMIT 1",
    )
    .get() as { payload: string } | null;
  if (!row) return null;
  const last = JSON.parse(row.payload) as GoogleAvailabilityChange;
  return homeReason(last);
}

export function createGoogleAvailabilityRecord(options: {
  /** The brain's UI database, where the last recorded change is read once, at the first change. */
  db: Database;
  /** Commits one event: the host's governance writer. */
  record: (event: GovernanceEventInput<"google_availability">) => Promise<unknown>;
  /** A host-log WARN for a change that could not be kept. */
  report: (body: string) => void;
  /** The clock a change is stamped with when it is seen. Default `Date.now`. */
  now?: () => number;
  /** The wait before a refused change is tried again, doubled at each further refusal up to five minutes. Default 1 s. */
  retryMs?: number;
}): GoogleAvailabilityRecord {
  const now = options.now ?? Date.now;
  const retryMs = options.retryMs ?? 1000;
  /** The home reason the last committed change left Google unavailable for; read at the first change. */
  let committed: string | null = null;
  let read = false;
  const queue: Pending[] = [];
  let writing = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const warn = (body: string) => {
    try {
      options.report(body);
    } catch {
      /* A failing log changes nothing. */
    }
  };
  const stopTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  /** Writes the head of the queue, unless a write is running: one at a time, in order. */
  function drain(): void {
    if (closed || writing || queue.length === 0) return;
    stopTimer();
    const head = queue[0]!;
    writing = true;
    let written: Promise<unknown>;
    try {
      written = Promise.resolve(options.record(head.event));
    } catch (error) {
      written = Promise.reject(error);
    }
    written.then(
      () => {
        writing = false;
        // The baseline moves only once its change committed.
        if (queue[0] === head) queue.shift();
        committed = head.home;
        drain();
      },
      (error: unknown) => {
        writing = false;
        head.refusals++;
        if (head.refusals === 1) {
          const { state, reason } = head.event.payload;
          warn(
            `Google availability (${state === "available" ? "available" : reason}) could not be kept as a governance event ` +
              `(${error instanceof Error ? error.name : "Error"}); the host log above still records it, and it is tried again.`,
          );
        }
        if (closed) return;
        timer = setTimeout(
          () => {
            timer = undefined;
            drain();
          },
          Math.min(retryMs * 2 ** (head.refusals - 1), RETRY_MAX_MS),
        );
        timer.unref?.();
      },
    );
  }

  return {
    observe(change) {
      if (closed) return;
      if (!read) {
        read = true;
        try {
          committed = lastRecorded(options.db);
        } catch (error) {
          warn(
            `The last Google availability change this brain recorded could not be read (${error instanceof Error ? error.name : "Error"}): ` +
              "a home check refusal recorded before this start may get no record of its end.",
          );
        }
      }
      const home = homeReason(change);
      const newest = queue.length > 0 ? queue[queue.length - 1]!.home : committed;
      if (home !== newest)
        queue.push({
          home,
          refusals: 0,
          event: {
            kind: "google_availability",
            actor: "server",
            sessionId: null,
            turnId: null,
            model: null,
            profile: null,
            at: now(),
            // A retry of a write that committed but whose answer was lost keeps one row.
            dedupeKey: crypto.randomUUID(),
            payload: {
              state: change.state,
              reason: change.state === "available" ? null : change.reason,
              previous: newest,
            },
          },
        });
      // Any change, new or not, tries a refused head again at once.
      drain();
    },
    close() {
      closed = true;
      stopTimer();
      queue.length = 0;
    },
  };
}
