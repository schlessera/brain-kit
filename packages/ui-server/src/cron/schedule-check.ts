/**
 * A scheduled job that silently stops running (#5714).
 *
 * The container crontab owns scheduling, and a job it never starts leaves no
 * `cron_runs` row, no span and no failure: it looks like a job that is not
 * configured. `brain-ui-cron crontab` therefore records the jobs it emitted
 * (`cron_expected_jobs`), and the server compares each one's schedule with its
 * run history.
 *
 * A job is missed when at least two of its due times fall after its baseline
 * and at least an hour before now, with no run started since. The baseline is
 * the later of its last recorded start and the emit time, so a job that never
 * runs after a fresh start is still caught, and due times that passed while
 * the container was down do not count. Without a record nothing is missed:
 * checking is unavailable, never "on schedule". A schedule or zone the parser
 * rejects leaves that job unchecked.
 */
import type { Database } from "bun:sqlite";

import {
  canonicalTimeZone,
  cronInstantsBetween,
  nextCronInstant,
  parseCron,
} from "../schedules/time.js";
import type { EmittedCronJob } from "./emit.js";
import { MODULE_DISCOVERY_JOB_NAME, writeCronRecord, type CronRecordTarget } from "./record.js";

/** A due time counts only once it is this old: a run may start a little late. */
const MISSED_GRACE_MS = 60 * 60 * 1000;
/** Due times missed in a row before a job is reported: one alone may be a restart. */
const MISSED_AFTER_DUE_TIMES = 2;

/** One expected job's schedule state, as `/api/status` and the notifier read it. */
export type CronScheduleState =
  | { state: "on_schedule" }
  | {
      state: "missed";
      /** The first due time after the baseline with no run started. */
      firstMissedAt: number;
      /** The latest due time that counts (at least an hour old). */
      lastMissedAt: number;
      /** How many due times have passed since the baseline, the first one included. */
      missedCount: number;
    }
  /** Its schedule, zone or own history cannot be evaluated: never missed, never on schedule. */
  | { state: "unchecked" };

/** One job of the emit record, with its evaluated state. */
export interface ExpectedCronJobCheck {
  name: string;
  schedule: string;
  timeZone: string;
  check: CronScheduleState;
}

/** The whole check: unavailable without an emit record. */
export type CronScheduleCheck =
  | { available: false }
  | { available: true; emittedAt: number; jobs: ExpectedCronJobCheck[] };

/**
 * The zone exactly as named, or null: libc reads zone names case-sensitively
 * from its zone files, so a name the parser accepts only by changing it (a
 * different case, an alias) may mean another zone, or none, to cron.
 */
function exactZone(zone: string): string | null {
  return canonicalTimeZone(zone) === zone ? zone : null;
}

/** The zone this process resolves, which a crontab without `CRON_TZ` is evaluated in. */
export function systemTimeZone(): string {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * The zone to record for a crontab emitted under this `TZ`. Cron reads `TZ`
 * through libc, which also takes POSIX rules (`UTC-3` is three hours east);
 * this process's own resolution falls back to UTC for those. So a `TZ` that is
 * not an IANA name is recorded as given, and its jobs stay unchecked rather
 * than being evaluated hours off. Without `TZ`, both read `/etc/localtime`.
 */
export function emitTimeZone(tz: string | undefined): string {
  if (tz === undefined || tz === "") return systemTimeZone();
  return exactZone(tz.startsWith(":") ? tz.slice(1) : tz) ?? tz;
}

/**
 * Replace the emit record with this set, in one transaction. A crontab is
 * emitted whether or not this lands; the caller logs a failure.
 */
function recordExpectedJobs(
  db: Database,
  jobs: readonly EmittedCronJob[],
  timeZone: string,
  emittedAt: number,
): void {
  db.transaction(() => {
    db.query("DELETE FROM cron_expected_jobs").run();
    const insert = db.query(
      "INSERT INTO cron_expected_jobs (job_name, schedule, time_zone, emitted_at) VALUES (?, ?, ?, ?)",
    );
    for (const job of jobs) insert.run(job.name, job.schedule, timeZone, emittedAt);
  }).immediate();
}

/**
 * Why a job's schedule cannot be checked, or null when it can: a schedule
 * outside the numeric five-field grammar, or a zone that is not a valid IANA
 * name.
 */
function uncheckableSchedule(schedule: string, timeZone: string): string | null {
  try {
    parseCron(schedule);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return exactZone(timeZone) === null ? `unknown time zone ${timeZone}` : null;
}

/** One job's state against its baseline (the later of its last start and the emit time). */
function checkJobSchedule(
  schedule: string,
  timeZone: string,
  baseline: number,
  now: number,
): CronScheduleState {
  let spec: ReturnType<typeof parseCron>;
  try {
    spec = parseCron(schedule);
  } catch {
    return { state: "unchecked" };
  }
  const zone = exactZone(timeZone);
  if (zone === null) return { state: "unchecked" };
  const end = now - MISSED_GRACE_MS;
  // The common case, a job on schedule, is decided by its next due times alone:
  // the one that would make it missed is still in the future or within the hour.
  const first = nextCronInstant(spec, zone, baseline);
  let deciding = first;
  for (let n = 1; n < MISSED_AFTER_DUE_TIMES && deciding !== null && deciding <= end; n++)
    deciding = nextCronInstant(spec, zone, deciding);
  if (first === null || deciding === null || deciding > end) return { state: "on_schedule" };
  const due = cronInstantsBetween(spec, zone, first, end);
  return {
    state: "missed",
    firstMissedAt: due[0]!,
    lastMissedAt: due.at(-1)!,
    missedCount: due.length,
  };
}

/**
 * Every expected job's state at `now`, from the emit record and `cron_runs`.
 *
 * Unavailable without a record, and with a stale one: each crontab emit
 * records its module discovery outcome just before this record, so a
 * discovery run newer than the record means the latest emit could not
 * replace it, and the jobs cron now runs are unknown.
 *
 * Two crontab lines under one job name run the same wrapper job on two
 * schedules; its runs cannot be told apart, so the job is unchecked.
 */
export function checkCronSchedules(db: Database, now: number): CronScheduleCheck {
  const rows = db
    .query(
      `SELECT e.job_name, e.schedule, e.time_zone, e.emitted_at,
              (SELECT MAX(started_at) FROM cron_runs WHERE job_name = e.job_name) AS last_start
       FROM cron_expected_jobs e ORDER BY e.job_name, e.rowid`,
    )
    .all() as Array<{
    job_name: string;
    schedule: string;
    time_zone: string;
    emitted_at: number;
    last_start: number | null;
  }>;
  if (rows.length === 0) return { available: false };
  const emittedAt = Math.max(...rows.map((row) => row.emitted_at));
  // The record itself unreadable: the whole check is unknown.
  if (Number.isNaN(new Date(emittedAt).getTime()))
    throw new Error(`the emit record holds an invalid emit time ${emittedAt}`);
  const discovered = (
    db
      .query("SELECT MAX(started_at) AS at FROM cron_runs WHERE job_name = ?")
      .get(MODULE_DISCOVERY_JOB_NAME) as { at: number | null }
  ).at;
  if (discovered !== null && discovered > emittedAt) return { available: false };
  const byName = new Map<string, typeof rows>();
  for (const row of rows) byName.set(row.job_name, [...(byName.get(row.job_name) ?? []), row]);
  return {
    available: true,
    emittedAt,
    jobs: [...byName.values()].map((lines) => {
      const row = lines[0]!;
      const schedules = [...new Set(lines.map((line) => line.schedule))];
      return {
        name: row.job_name,
        schedule: schedules.join("; "),
        timeZone: row.time_zone,
        check: schedules.length > 1 ? { state: "unchecked" as const } : checkJob(row, now),
      };
    }),
  };
}

/** One job's state; a failure on its own history stays that job's. */
function checkJob(
  row: { schedule: string; time_zone: string; emitted_at: number; last_start: number | null },
  now: number,
): CronScheduleState {
  try {
    return checkJobSchedule(
      row.schedule,
      row.time_zone,
      Math.max(row.emitted_at, row.last_start ?? -Infinity),
      now,
    );
  } catch {
    return { state: "unchecked" };
  }
}

/**
 * Record the emitted job set for `brain-ui-cron crontab` (#5714), where module
 * discovery records its outcome and under the same rules. A schedule the
 * check cannot evaluate is reported here, once per container start; the
 * server lists that job as unchecked.
 */
export function persistExpectedJobs(
  target: CronRecordTarget,
  jobs: readonly EmittedCronJob[],
  options: { timeZone?: string; emittedAt?: number } = {},
): boolean {
  const timeZone = options.timeZone ?? systemTimeZone();
  const reported = new Set<string>();
  for (const job of jobs) {
    const cause = uncheckableSchedule(job.schedule, timeZone);
    const line = `schedule of ${job.name} cannot be checked for missed runs: ${cause}`;
    if (cause !== null && !reported.has(line)) {
      reported.add(line);
      target.report(line);
    }
  }
  for (const name of new Set(jobs.map((job) => job.name))) {
    const schedules = new Set(jobs.filter((job) => job.name === name).map((job) => job.schedule));
    if (schedules.size > 1)
      target.report(
        `schedule of ${name} cannot be checked for missed runs: ${schedules.size} crontab lines run it on different schedules`,
      );
  }
  return writeCronRecord(target, "expected cron jobs", (db) =>
    recordExpectedJobs(db, jobs, timeZone, options.emittedAt ?? Date.now()),
  );
}
