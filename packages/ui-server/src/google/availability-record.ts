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
}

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
}): GoogleAvailabilityRecord {
  /** The home reason the last change recorded left Google unavailable for; undefined until read. */
  let last: string | null | undefined;
  const warn = (body: string) => {
    try {
      options.report(body);
    } catch {
      /* A failing log changes nothing. */
    }
  };
  return {
    observe(change) {
      if (last === undefined) {
        try {
          last = lastRecorded(options.db);
        } catch (error) {
          last = null;
          warn(
            `The last Google availability change this brain recorded could not be read (${error instanceof Error ? error.name : "Error"}): ` +
              "a home check refusal recorded before this start may get no record of its end.",
          );
        }
      }
      const home = homeReason(change);
      if (home === last) return;
      const previous = last;
      last = home;
      const fail = (error: unknown) =>
        warn(
          `Google availability (${change.state === "available" ? "available" : change.reason}) could not be kept as a governance event ` +
            `(${error instanceof Error ? error.name : "Error"}); the host log above still records it.`,
        );
      try {
        void options
          .record({
            kind: "google_availability",
            actor: "server",
            sessionId: null,
            turnId: null,
            model: null,
            profile: null,
            payload: {
              state: change.state,
              reason: change.state === "available" ? null : change.reason,
              previous,
            },
          })
          .catch(fail);
      } catch (error) {
        fail(error);
      }
    },
  };
}
