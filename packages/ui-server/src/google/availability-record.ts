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
 * or against a baseline it never set. A refusal because another change holds
 * its dedupe key is tried again under a fresh key (#5612 item 72). Past
 * `GOOGLE_AVAILABILITY_QUEUE_LIMIT` queued changes, those between the head and
 * the newest collapse into one change from the head to the newest, with one
 * WARN (#5612 item 80).
 *
 * The baseline is read from the database at the first change. A read that
 * fails leaves it unknown, never none (#5612 item 74): the first change is
 * then judged once a read succeeds, which is tried again at each later change
 * and on the backoff timer. Until then a change that begins a refusal is
 * recorded without the one before it, which may repeat a begin recorded
 * before this start, and any other change waits, since the refusal it may end
 * is unknown; the record WARNs once when the baseline becomes unknown and once
 * when it is known again. A stop drops what is still queued with a WARN that
 * names it, and the host log already holds each change; the newest event
 * outlives the unbound retention (`insertGovernanceEvent`,
 * `packages/ui-server/src/governance/events.ts`), so the next start compares
 * with it.
 */
import type { Database } from "bun:sqlite";
import {
  GOOGLE_AVAILABILITY_KEY_CONFLICT,
  type GovernanceEventInput,
} from "../governance/events.js";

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
   * with a WARN naming it, and nothing is tried again. A write already handed
   * to the writer may still land.
   */
  close(): void;
}

/** A change not yet committed: the event that keeps it, and how its tries went. */
interface Pending {
  event: GovernanceEventInput<"google_availability">;
  /** The home reason it leaves Google unavailable for, or null: the baseline once it commits. */
  home: string | null;
  /**
   * Whether its `previous` still waits for a baseline that could not be read:
   * only a change queued while nothing was queued and the baseline was unknown.
   */
  unjudged: boolean;
  /**
   * Whether a write of it was handed out: it may have committed under its key,
   * so its event is never rewritten, only retried as written or found recorded.
   */
  handedOut: boolean;
  /** Its failed tries, refused writes or failed reads of the baseline it waits for: the backoff's exponent. */
  tries: number;
  /** Whether a refused write of it WARNed. */
  warned: boolean;
}

/** The longest wait before a refused change is tried again. */
const RETRY_MAX_MS = 5 * 60 * 1000;

/**
 * The most changes the record keeps queued (#5612 item 80). A refused change
 * is tried again at the next change and at most five minutes later, so a
 * writer that recovers empties the queue within minutes; a home whose check
 * changes its answer more often than this behind one refused write is
 * flapping, and the changes between the first and the latest add nothing the
 * owner can act on that the host log does not already hold. Each change is a
 * few hundred bytes, so the queue stays within a few kilobytes for the life
 * of the process however long the writer refuses.
 */
export const GOOGLE_AVAILABILITY_QUEUE_LIMIT = 32;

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

/** A queued change as a WARN names it: `available`, or the reason Google is unavailable for. */
const label = (pending: Pending): string =>
  pending.event.payload.state === "available" ? "available" : String(pending.event.payload.reason);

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
  /** The brain's UI database, where the last recorded change is read at the first change, and again until a read succeeds. */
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
  /**
   * The home reason the last committed change left Google unavailable for, or
   * null; undefined while it is unknown: not read yet, or its read failed.
   */
  let committed: string | null | undefined;
  /** Whether a failed read WARNed the baseline unknown, and its return is still to be said. */
  let unknownWarned = false;
  /** Whether a cut WARNed since a write last committed. */
  let cutWarned = false;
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

  /** The baseline is known: says so once if a failed read WARNed it unknown. */
  function know(home: string | null): void {
    committed = home;
    if (!unknownWarned) return;
    unknownWarned = false;
    warn("Google availability changes are compared with the last one this brain recorded again.");
  }

  /** The baseline, read unless it is known; undefined while it cannot be read. */
  function baseline(): string | null | undefined {
    if (committed !== undefined) return committed;
    try {
      know(lastRecorded(options.db));
    } catch (error) {
      if (!unknownWarned) {
        unknownWarned = true;
        warn(
          `The last Google availability change this brain recorded could not be read (${error instanceof Error ? error.name : "Error"}): ` +
            "until it can, a change that begins a home check refusal is recorded without the one before it and may repeat a begin recorded before this start, " +
            "and any other change waits, since the refusal it may end is unknown. The read is tried again at each change and after a growing wait.",
        );
      }
    }
    return committed;
  }

  /** Tries the head again after a wait that doubles with each failed try, up to five minutes. */
  function retryLater(head: Pending): void {
    timer = setTimeout(
      () => {
        timer = undefined;
        drain();
      },
      Math.min(retryMs * 2 ** (head.tries - 1), RETRY_MAX_MS),
    );
    timer.unref?.();
  }

  /**
   * Past the limit, keeps the head and the newest change, the newest as the
   * change from the head: those between are collapsed into it (#5612 item 80).
   */
  function cut(): void {
    if (queue.length <= GOOGLE_AVAILABILITY_QUEUE_LIMIT) return;
    const head = queue[0]!,
      newest = queue[queue.length - 1]!;
    const between = queue.length - 2;
    queue.length = 1;
    // A newest change that leaves Google as the head does is no change from it.
    if (newest.home !== head.home)
      queue.push({
        ...newest,
        event: { ...newest.event, payload: { ...newest.event.payload, previous: head.home } },
      });
    if (cutWarned) return;
    cutWarned = true;
    warn(
      `More than ${GOOGLE_AVAILABILITY_QUEUE_LIMIT} Google availability changes wait behind one that could not be kept as a governance event ` +
        `(${label(head)}): the ${between} between it and the newest (${label(newest)}) are collapsed into one change from it to the newest. ` +
        "The host log above records each.",
    );
  }

  /** Writes the head of the queue, unless a write is running: one at a time, in order. */
  function drain(): void {
    if (closed || writing || queue.length === 0) return;
    stopTimer();
    const head = queue[0]!;
    if (head.unjudged) {
      // Read at each try until it can be (#5612 item 74), a begin already handed out included.
      const last = baseline();
      if (last !== undefined) {
        head.unjudged = false;
        // Judged against the baseline read: a change it already records is none, a handed-out
        // begin that committed though its answer was lost included.
        if (head.home === last) {
          queue.shift();
          drain();
          return;
        }
        // A begin handed out keeps its event, so a retry of a write that committed stays one row.
        if (!head.handedOut)
          head.event = { ...head.event, payload: { ...head.event.payload, previous: last } };
      } else if (head.home === null) {
        // The refusal it may end is unknown: it waits for a read, and every change behind it with it.
        head.tries++;
        retryLater(head);
        return;
      }
      // Otherwise a refusal begins, recorded without the one before it (`previous` null).
    }
    head.handedOut = true;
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
        if (closed) return;
        // The baseline moves only once its change committed.
        if (queue[0] === head) queue.shift();
        cutWarned = false;
        know(head.home);
        drain();
      },
      (error: unknown) => {
        writing = false;
        head.tries++;
        // Another change holds its key, under which it can never be kept: it takes a fresh one (#5612 item 72).
        if (error instanceof Error && error.message === GOOGLE_AVAILABILITY_KEY_CONFLICT)
          head.event = { ...head.event, dedupeKey: crypto.randomUUID() };
        if (!head.warned) {
          head.warned = true;
          warn(
            `Google availability (${label(head)}) could not be kept as a governance event ` +
              `(${error instanceof Error ? error.name : "Error"}); the host log above still records it, and it is tried again.`,
          );
        }
        if (closed) return;
        retryLater(head);
      },
    );
  }

  return {
    observe(change) {
      if (closed) return;
      const home = homeReason(change);
      // The newest change queued or committed: undefined while nothing is queued and the baseline is unknown.
      const newest = queue.length > 0 ? queue[queue.length - 1]!.home : committed;
      if (home !== newest) {
        queue.push({
          home,
          unjudged: newest === undefined,
          handedOut: false,
          tries: 0,
          warned: false,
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
              previous: newest ?? null,
            },
          },
        });
        cut();
      }
      // Any change, new or not, tries a refused head again at once, and reads a baseline the head waits for.
      drain();
    },
    close() {
      if (closed) return;
      closed = true;
      stopTimer();
      if (queue.length > 0) {
        const count = queue.length;
        warn(
          `${count === 1 ? "1 Google availability change was not kept as a governance event" : `${count} Google availability changes were not kept as governance events`} ` +
            `when the record stopped (${queue.map(label).join(", ")})` +
            `${writing ? "; the first was being written and may still be kept" : ""}. ` +
            "The host log above records each, and the next start compares with the last one kept.",
        );
      }
      queue.length = 0;
    },
  };
}
