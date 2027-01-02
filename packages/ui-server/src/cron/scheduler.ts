import type { Database } from "bun:sqlite";

import { checkCronSchedules, type CronScheduleCheck } from "./schedule-check.js";

// Scheduling is owned by the container crontab (config/crontab) — sync at
// 02:00, validate at 03:00, job scrape at 04:00. Its wrapper runs each job
// (cron/run-job.ts) and reports the run via recordCronRun below; this module
// only provides that recorder and the run history for the /api/status
// endpoint, with each expected job's schedule checked against its runs
// (cron/schedule-check.ts, #5714). The jobs' stdout/stderr still goes to syslog.

/** Listed by /api/status before their first run, so a fresh deployment shows them. */
const BASE_JOB_NAMES = ["sync", "validate"];

/** An expected job's schedule as `/api/status` reports it (#5714). */
interface CronJobSchedule {
  expression: string;
  timeZone: string;
  state: "on_schedule" | "missed" | "unchecked";
  /** A missed job's first due time with no run started. */
  firstMissedAt?: number;
  /** A missed job's due times passed since its baseline, at least an hour old. */
  missedCount?: number;
}

type CronJobEntry = {
  name: string;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastDurationMs: number | null;
  lastError: string | null;
  /** Only for a job the crontab was last emitted with. */
  schedule?: CronJobSchedule;
};

interface CronScheduler {
  /**
   * `cronJobs` and `cronScheduleCheck` from one evaluation of one database
   * snapshot, so a crontab replaced meanwhile never mixes two records.
   */
  getCronReport(): {
    cronJobs: CronJobEntry[];
    cronScheduleCheck: { available: boolean; emittedAt: number | null };
  };
  getCronStatus(): Array<{
    name: string;
    lastRunAt: number | null;
    lastStatus: string | null;
    lastDurationMs: number | null;
    lastError: string | null;
    /** Only for a job the crontab was last emitted with. */
    schedule?: CronJobSchedule;
  }>;
  /**
   * Whether schedules can be checked at all: false until `brain-ui-cron
   * crontab` has recorded the jobs it emitted. Never "all on schedule".
   */
  getScheduleCheck(): { available: boolean; emittedAt: number | null };
}

/** One in-flight job run being recorded into `cron_runs`. */
interface CronRunRecord {
  /** Mark the run finished: success without an argument, error with one. */
  finish(error?: string): void;
}

/**
 * Record a job run in the `cron_runs` history that `/api/status` serves
 * (`cronJobs`, via {@link CronScheduler.getCronStatus}).
 *
 * The jobs are executed by the container crontab; its wrapper calls this
 * before the job and `finish()` after. A run whose process died before
 * `finish()` stays in status "running" — itself a signal.
 */
export function recordCronRun(db: Database, jobName: string): CronRunRecord {
  const startedAt = Date.now();
  db.query("INSERT INTO cron_runs (job_name, started_at, status) VALUES (?, ?, 'running')").run(
    jobName,
    startedAt,
  );

  return {
    finish(error?: string) {
      const finishedAt = Date.now();
      const durationMs = finishedAt - startedAt;
      if (error === undefined) {
        db.query(
          "UPDATE cron_runs SET status = 'success', finished_at = ?, duration_ms = ? WHERE job_name = ? AND started_at = ?",
        ).run(finishedAt, durationMs, jobName, startedAt);
      } else {
        db.query(
          "UPDATE cron_runs SET status = 'error', finished_at = ?, duration_ms = ?, error_message = ? WHERE job_name = ? AND started_at = ?",
        ).run(finishedAt, durationMs, error, jobName, startedAt);
      }
    },
  };
}

export function createCronScheduler(deps: { db: Database; now?: () => number }): CronScheduler {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  /**
   * The schedule check, or unavailable when it cannot be read: a failure here
   * must not take the rest of the status down, and is never "on schedule".
   */
  const scheduleCheck = (): CronScheduleCheck => {
    try {
      return checkCronSchedules(db, now());
    } catch {
      return { available: false };
    }
  };

  // A read transaction: every statement of one report sees the same snapshot.
  const getCronReport = () => db.transaction(report).deferred();
  return {
    getCronReport,
    getScheduleCheck: () => getCronReport().cronScheduleCheck,
    getCronStatus: () => getCronReport().cronJobs,
  };

  function report(): ReturnType<CronScheduler["getCronReport"]> {
    // Every job name that ever recorded a run: module jobs and the
    // maintain/digest crontab entries land in cron_runs through the same
    // recorder as sync and validate. Those two are unioned in so a fresh
    // deployment still lists them before their first run. Each job takes one
    // index seek to its name and one to its latest run, never a step per run
    // it ever recorded (#6946); of two started at once, the first recorded.
    const lastRuns = db
      .query(
        `WITH RECURSIVE jobs(name) AS (
           SELECT MIN(job_name) FROM cron_runs
           UNION ALL
           SELECT (SELECT MIN(job_name) FROM cron_runs WHERE job_name > jobs.name)
           FROM jobs WHERE jobs.name IS NOT NULL
         )
         SELECT r.job_name, r.started_at, r.status, r.duration_ms, r.error_message
         FROM jobs JOIN cron_runs r ON r.id = (
           SELECT id FROM cron_runs WHERE job_name = jobs.name ORDER BY started_at DESC, id LIMIT 1
         ) ORDER BY r.job_name`,
      )
      .all() as Array<{
      job_name: string;
      started_at: number;
      status: string;
      duration_ms: number | null;
      error_message: string | null;
    }>;
    const byName = new Map(lastRuns.map((r) => [r.job_name, r]));
    // Expected jobs are listed before their first run too. A job with runs
    // but not in the record (disabled, removed, renamed) is listed as
    // before and never checked.
    const check = scheduleCheck();
    const cronScheduleCheck = check.available
      ? { available: true, emittedAt: check.emittedAt }
      : { available: false, emittedAt: null };
    const expected = new Map(check.available ? check.jobs.map((job) => [job.name, job]) : []);
    const names = [
      ...new Set([...BASE_JOB_NAMES, ...lastRuns.map((r) => r.job_name), ...expected.keys()]),
    ];
    const cronJobs = names.map((name): CronJobEntry => {
      const lastRun = byName.get(name);
      const job = expected.get(name);
      return {
        name,
        lastRunAt: lastRun?.started_at ?? null,
        lastStatus: lastRun?.status ?? null,
        lastDurationMs: lastRun?.duration_ms ?? null,
        lastError: lastRun?.error_message ?? null,
        ...(job
          ? {
              schedule: {
                expression: job.schedule,
                timeZone: job.timeZone,
                state: job.check.state,
                ...(job.check.state === "missed"
                  ? {
                      firstMissedAt: job.check.firstMissedAt,
                      missedCount: job.check.missedCount,
                    }
                  : {}),
              },
            }
          : {}),
      };
    });
    return { cronJobs, cronScheduleCheck };
  }
}
