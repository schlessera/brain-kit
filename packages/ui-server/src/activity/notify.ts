/**
 * Notification intents: the at-least-once layer between the activity record
 * and every delivery channel.
 *
 * An intent is persisted when the triggering condition is DETECTED (a
 * terminal failure span, a stuck run) and carries its own lifecycle:
 * pending -> sent | send_failed | suppressed. The in-app inbox is the
 * guaranteed tier — it lists unacknowledged intents regardless of delivery
 * status — and web push (the accelerator) marks sent/send_failed on top.
 * Undelivered intents survive restarts by construction; the boot/tick sweep
 * simply finds them still pending.
 *
 * Detection runs on the server's always-on tick with its OWN change-log
 * cursor (the live stream's cursor only advances for subscribers), so a
 * foreign writer's failure — the cron wrapper recording an error while
 * nobody watches — is noticed within one tick, not at the next app open.
 *
 * Storm safety: a tag deduplicates (one live intent per tag), repeats of the
 * same tag inside a quiet window coalesce onto it, and a global creation rate
 * cap stops one bad API key from paging for every job at once. The window is
 * a debounce, not a mute: a tag's next failure after it raises a fresh intent
 * that supersedes the unacknowledged one (#3354). Opening a push notification
 * does not acknowledge it; acknowledgement stays an explicit inbox action.
 *
 * A scheduled job is different (#5699): it gets ONE durable failure item,
 * updated in place on every failing run and resolved by its next success. Its
 * streak is read from `cron_runs`, which outlives activity detail, and the
 * item carries the redacted error tail for the authenticated inbox. It pushes
 * on an escalating cadence instead of every day: the first failure, a changed
 * error signature (at most once a day), the third failure, then weekly.
 *
 * A scheduled job that stops running at all (#5714) gets the same kind of
 * item under its own tag, `missed:<job>`: raised once two of its due times
 * have passed with no run started (`cron/schedule-check.ts`), on the same
 * cadence, and cleared when the job next starts.
 */
import type { Database } from "bun:sqlite";
import type { Logger } from "@opentelemetry/api-logs";
import { isFailureOutcome } from "@schlessera/brain-ui-sdk/protocol";

import { MODULE_DISCOVERY_JOB_NAME } from "../cron/record.js";
import {
  checkCronSchedules,
  type CronScheduleState,
  type ExpectedCronJobCheck,
} from "../cron/schedule-check.js";
import { getSetting, setSetting } from "../db/settings.js";
import { LABEL_RUN_NAME } from "../labels/labeller.js";
import { redactCredentials } from "./runtime-status.js";
import {
  ACTIVITY_DETAIL_RETENTION_DAYS,
  type AwaitableActivityStore,
  type SpanRow,
} from "./store.js";
import {
  nullable,
  number,
  oneOf,
  rowShape,
  text,
} from "@schlessera/brain-common/internal/sqlite-rows";
import { leaveOut, readablePage, skippedRows } from "../db/skipped-rows.js";

const changeCursorRow = rowShape("change cursor", { hi: number });
const latestAtRow = rowShape("latest time", { at: nullable(number) });
const countRow = rowShape("count", { n: number });
const jobSpanRow = rowShape("job run", {
  outcome: text,
  outcome_reason: nullable(text),
  started_at: number,
});
const sinceRow = rowShape("last success", { at: number });
const cronStreakRow = rowShape("cron streak", { n: number, first: nullable(number) });
const cronStartRow = rowShape("cron run", { started_at: number });
const cronErrorRow = rowShape("cron run", {
  started_at: number,
  error_message: nullable(text),
});
const intentRow = rowShape<IntentDbRow>("notification", {
  id: number,
  run_id: text,
  span_id: nullable(text),
  kind: oneOf("failure", "completion", "stuck", "question"),
  tag: text,
  title: text,
  body: text,
  status: oneOf("pending", "sent", "send_failed", "suppressed"),
  acknowledged: number,
  created_at: number,
  updated_at: number,
  send_attempts: number,
  first_failed_at: nullable(number),
  failures: nullable(number),
  last_failed_at: nullable(number),
  signature: nullable(text),
  last_error: nullable(text),
  last_pushed_at: nullable(number),
  last_changed_at: nullable(number),
  push_count: number,
  resolved_at: nullable(number),
  push_run_id: nullable(text),
  push_title: nullable(text),
  acknowledged_through: nullable(number),
  push_body: nullable(text),
  session_id: nullable(text),
});
const jobCadenceRow = rowShape("job cadence", {
  changed: nullable(number),
  pushed: nullable(number),
});
const countedRunRow = rowShape("counted run", {
  run_id: text,
  span_id: nullable(text),
  outcome: nullable(text),
});
const legacyNoticeRow = rowShape("notification", {
  acknowledged: number,
  created_at: number,
  updated_at: number,
  run_started_at: number,
});
const emitRecordRow = rowShape("schedule emit", {
  emitted: nullable(number),
  discovered: nullable(number),
});

type IntentKind = "failure" | "completion" | "stuck" | "question";

interface NotificationIntent {
  id: number;
  runId: string;
  spanId: string | null;
  kind: IntentKind;
  tag: string;
  title: string;
  body: string;
  status: "pending" | "sent" | "send_failed" | "suppressed";
  acknowledged: boolean;
  createdAt: number;
  /** A scheduled job's failure item: when its streak began (#5699). */
  firstFailedAt?: number;
  /** A scheduled job's failure item: how many runs failed in a row. */
  failures?: number;
  /** A scheduled job's failure item: the redacted error tail, owner-only, never pushed. */
  lastError?: string;
  /** A scheduled job's failure item: changes at each push point; acknowledge names it. */
  version?: number;
  /** A scheduled job's failure item: when its latest failing run started. */
  lastFailedAt?: number;
  /** A question waiting for its answer (#6495): the chat that asked, which its push opens. */
  sessionId?: string;
  /**
   * The pending queue's delivery version. A push point since this read makes
   * a `markDelivered` that passes it a no-op, so the newer push stays queued.
   */
  pushCount?: number;
}

interface ActivityNotifierDeps {
  db: Database;
  store: AwaitableActivityStore;
  /** Was anyone watching this run/session when the event was recorded? */
  isWatched: (scope: { runId?: string; sessionId?: string }) => boolean;
  log?: Logger;
  /** The clock the inbox and the push queue confirm missed jobs against (#5714). */
  now?: () => number;
}

export interface ActivityNotifier {
  /**
   * Detect new terminal failures + stuck runs; create intents. Off the event
   * loop (#2850), each write below settles once it has committed.
   */
  tick(now?: number): void | Promise<void>;
  /** Unacknowledged intents, newest first (the inbox). */
  inbox(limit?: number): NotificationIntent[];
  /** Intents awaiting delivery (the push sender's queue). */
  pending(limit?: number): NotificationIntent[];
  markDelivered(
    id: number,
    status: "sent" | "send_failed",
    pushCount?: number,
  ): void | Promise<void>;
  /**
   * Dismiss one inbox item. With `version` (the item's as read), a job item
   * raised again since is left standing and this answers false.
   */
  acknowledge(id: number, version?: number): boolean | Promise<boolean>;
  acknowledgeAll(): number | Promise<number>;
  /** Retention: delete acknowledged intents untouched for longer than this. */
  pruneAcknowledged(olderThanMs: number): number | Promise<number>;
  /**
   * A question in chat `sessionId` was not answered within its grace window
   * (#6495): raise its "Question waiting" intent. Every ask that turn `turnId`
   * deferred shares one intent, and the chat keeps one live intent, its
   * latest. Suppressed for delivery while someone watches the chat. Settles
   * once committed; never throws for a failed write, which is logged.
   */
  questionWaiting(input: { sessionId: string; turnId: string }, now?: number): void | Promise<void>;
  /** @internal How many still-stuck runs this notifier remembers flagging (#5263). */
  flaggedStuckRuns?(): number;
}

/** Global cap on intents CREATED per hour — failure-storm circuit. */
const MAX_INTENTS_PER_HOUR = 20;
/** A send_failed intent is retried this many times before push is forfeited
 *  (the inbox — the guaranteed tier — has it regardless). */
const MAX_SEND_ATTEMPTS = 3;
/** Backoff between retry attempts, so a transient push-service outage longer
 *  than one tick still gets fresh attempts spread over ~15 minutes. */
const SEND_RETRY_BACKOFF_MS = 5 * 60 * 1000;
/** Quiet window per tag: a repeat inside it coalesces onto the live intent;
 *  a repeat after it supersedes that intent with a fresh deliverable one,
 *  acknowledged or not. Short enough that a daily job pages every day. */
const REPEAT_AFTER_MS = 12 * 60 * 60 * 1000;
/** Watchdog default: a live root run older than this is flagged as stuck. */
const DEFAULT_STUCK_THRESHOLD_MS = 45 * 60 * 1000;
/** A failing job's reminder: its first failing run this long after its previous push. */
const JOB_REMINDER_MS = 7 * 24 * 60 * 60 * 1000;
/** A failing job pushes "failing differently" at most once in this long. */
const JOB_CHANGE_QUIET_MS = 24 * 60 * 60 * 1000;
/** The failure that turns a blip into an outage worth a second push. */
const JOB_ESCALATE_AT = 3;
/**
 * How long before its span the wrapper writes a run's `cron_runs` row, at
 * most: generous, because opening the span can stall under load, and the run
 * id already tells the wrapper's runs from another producer's.
 */
const CRON_SPAN_SLACK_MS = 60 * 1000;
/** The error tail an item keeps, in characters, after redaction. */
const JOB_ERROR_TAIL_CHARS = 500;
/** How often the tick compares expected jobs' schedules with their runs (#5714). */
const SCHEDULE_CHECK_MS = 15 * 60 * 1000;
/** A missed job's item tag, and the synthetic run id it carries: it has no run to open. */
const MISSED_TAG = "missed:";
/** The first tag after every missed job's: `;` follows `:`. A range searches the tag index, a prefix test does not. */
const MISSED_TAG_END = "missed;";
/** A waiting question's tag, by the chat that asked (#6495): the chat keeps one live intent. */
const QUESTION_TAG = "question:";
/**
 * What a waiting question's push says. Fixed words: lock screens show them
 * outside the app's auth, so they quote nothing the model or the owner wrote.
 */
export const QUESTION_WAITING_TITLE = "Question waiting";
export const QUESTION_WAITING_BODY = "Open the chat to answer it.";

export function createActivityNotifier(deps: ActivityNotifierDeps): ActivityNotifier {
  const { db, store, isWatched, log } = deps;
  const clock = deps.now ?? Date.now;
  const cursorKey = "activity.notify.cursor";
  /**
   * Runs flagged as stuck that are still stuck (tag also guards). A run that
   * leaves the stuck scan has ended and is forgotten (#5263); the stored
   * intent still refuses a second stuck notice for it.
   */
  const stuckFlagged = new Set<string>();
  /** When this notifier last compared schedules with runs; the first tick always does. */
  let lastScheduleCheck = -Infinity;
  /** The emit record that check read: a new one is checked on the next tick. */
  let lastRecordKey: string | undefined;

  const skipped = skippedRows(log);
  /**
   * One subject's notice, all of it or none. A damaged row of one job's record
   * loses that job's notice; the other jobs' and the cursor go on.
   */
  function contained(subject: string, raise: () => void): void {
    try {
      db.transaction(raise)();
    } catch (error) {
      leaveOut(error, skipped, { "notification.subject": subject });
    }
  }

  function latestCursor(database: Database): number {
    const row = changeCursorRow.one(
      database.query("SELECT COALESCE(MAX(change_id), 0) AS hi FROM activity_changes").get(),
    );
    return row.hi;
  }

  /**
   * Whether the hour before `now` already holds every intent the global rate
   * cap lets it create, whatever their kind, tag, status or acknowledgement.
   * It counts to the cap and no further, through an index on `created_at`
   * (#6945): neither the kept history nor a storm adds work.
   */
  const hourIsFull = (now: number): boolean =>
    countRow.one(
      db
        .query(
          `SELECT COUNT(*) AS n FROM
             (SELECT 1 FROM notification_intents WHERE created_at > ? LIMIT ?)`,
        )
        .get(now - 60 * 60 * 1000, MAX_INTENTS_PER_HOUR),
    ).n >= MAX_INTENTS_PER_HOUR;

  function createIntent(
    input: {
      runId: string;
      spanId?: string;
      kind: IntentKind;
      tag: string;
      title: string;
      body: string;
      suppressed?: boolean;
    },
    now: number,
  ): void {
    // Replay on first upgrade must not resurrect an acknowledged notification.
    if (
      db
        .query("SELECT id FROM notification_intents WHERE run_id = ? AND kind = ? LIMIT 1")
        .get(input.runId, input.kind)
    )
      return;
    // Tag dedupe: one live (unacknowledged) intent per tag. A repeat inside
    // the quiet window coalesces onto it; a later one supersedes it, so an
    // intent nobody acknowledged never mutes the tag for good (#3354).
    // A scheduled job's item may share the tag (a compute job named like a
    // cron job); it is never this intent's to coalesce onto or supersede.
    const live = latestAtRow.one(
      db
        .query(
          `SELECT MAX(created_at) AS at FROM notification_intents
         WHERE tag = ? AND acknowledged = 0 AND first_failed_at IS NULL
           AND NOT ${LEGACY_CRON_RUN}`,
        )
        .get(input.tag),
    );
    if (live.at !== null && now - live.at < REPEAT_AFTER_MS) return;
    if (live.at !== null) {
      db.query(
        `UPDATE notification_intents SET acknowledged = 1, updated_at = ?
         WHERE tag = ? AND acknowledged = 0 AND first_failed_at IS NULL
           AND NOT ${LEGACY_CRON_RUN}`,
      ).run(now, input.tag);
    }
    const status = input.suppressed || hourIsFull(now) ? "suppressed" : "pending";
    db.query(
      `INSERT INTO notification_intents
         (run_id, span_id, kind, tag, title, body, status, acknowledged, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    ).run(
      input.runId,
      input.spanId ?? null,
      input.kind,
      input.tag,
      input.title,
      input.body,
      status,
      now,
      now,
    );
    log?.emit({
      severityText: "INFO",
      body: "notification intent created",
      attributes: { kind: input.kind, tag: input.tag, status },
    });
  }

  /**
   * A pill label call (#1083) is recorded so its cost shows, not to page
   * anyone: a failed label leaves the pill on its fallback, and its
   * session-scoped failure tag would swallow that session's next real turn
   * failure.
   */
  const isPillLabel = (span: SpanRow) => span.name === LABEL_RUN_NAME && span.origin === "session";

  /**
   * How long a job has been failing: its root runs of the same origin since
   * its last success, up to this one, as far back as activity detail is
   * retained. A compute job named like a cron job is neither's streak.
   *
   * Here and in the other lookups by job, the `+` keeps SQLite from finding a
   * root by its origin, which reads every other job's runs in the same time;
   * the job's own index does (#6973). Runs that started together are taken in
   * the order they were recorded, whichever index finds them.
   */
  function spanStreak(span: SpanRow & { jobName: string }): JobStreak {
    const rows = jobSpanRow.all(
      db
        .query(
          `SELECT outcome, outcome_reason, started_at FROM activity_spans
         WHERE job_name = ? AND +origin = ? AND parent_span_id IS NULL AND outcome IS NOT NULL
           AND started_at <= ?
           AND started_at > COALESCE((SELECT MAX(at) FROM (
             SELECT started_at AS at FROM activity_spans
               WHERE job_name = ? AND +origin = ? AND parent_span_id IS NULL AND outcome = 'success'
                 AND started_at <= ?
             UNION ALL
             SELECT started_at FROM activity_run_rollups
               WHERE job_name = ? AND origin = ? AND outcome = 'success' AND started_at <= ?)), -1)
         ORDER BY started_at, rowid`,
        )
        .all(
          span.jobName,
          span.origin,
          span.startedAt,
          span.jobName,
          span.origin,
          span.startedAt,
          span.jobName,
          span.origin,
          span.startedAt,
        ),
    );
    const failures = rows.filter((r) => isFailureOutcome(r.outcome));
    const earlier = failures.filter((r) => r.started_at < span.startedAt);
    return {
      failures: Math.max(1, failures.length),
      firstFailedAt: Math.min(span.startedAt, ...failures.map((r) => r.started_at)),
      runAt: span.startedAt,
      counted: true,
      lastError: span.outcomeReason,
      previousError: earlier.at(-1)?.outcome_reason ?? null,
      limited: true,
    };
  }

  /**
   * The same streak from `cron_runs`, which is never pruned, so the count and
   * age cover the whole outage (#5699). A `running` row the job has moved
   * past died without finishing and counts as a failure; the job's latest
   * row, while running, is in progress and counts as neither. Null when the
   * job has no `cron_runs` history at all: the caller falls back to spans.
   * Otherwise `counted` says whether this run (the job's latest row by `at`)
   * is one of the streak's failures, and `runAt` is when the streak's latest
   * failure started by its row: the span opens a moment later, and the
   * cadence follows the job's schedule.
   */
  function cronStreak(jobName: string, at: number): JobStreak | null {
    if (!db.query("SELECT 1 FROM cron_runs WHERE job_name = ? LIMIT 1").get(jobName)) return null;
    // Aggregates and a few rows: an outage can hold thousands of runs, each
    // with an error tail, and this runs under the write lock.
    const since = sinceRow.one(
      db
        .query(
          `SELECT COALESCE(MAX(started_at), -1) AS at FROM cron_runs
           WHERE job_name = ? AND status = 'success' AND started_at <= ?`,
        )
        .get(jobName, at),
    ).at;
    const latest = latestAtRow.one(
      db.query("SELECT MAX(started_at) AS at FROM cron_runs WHERE job_name = ?").get(jobName),
    ).at;
    const range = "job_name = ? AND started_at <= ? AND started_at > ?";
    const failing = `${range} AND (status = 'error' OR (status = 'running' AND started_at != ?))`;
    // Counted from the (job_name, status, started_at) index alone; the job's
    // latest row, while running, is taken back out below.
    const agg = cronStreakRow.one(
      db
        .query(
          `SELECT COUNT(*) AS n, MIN(started_at) AS first FROM cron_runs
         WHERE job_name = ? AND status IN ('error', 'running') AND started_at <= ? AND started_at > ?`,
        )
        .get(jobName, at, since),
    );
    const latestRunning =
      latest !== null &&
      latest <= at &&
      latest > since &&
      db
        .query(
          "SELECT 1 FROM cron_runs WHERE job_name = ? AND started_at = ? AND status = 'running'",
        )
        .get(jobName, latest) !== null;
    const current = cronStartRow.maybe(
      db
        .query(`SELECT started_at FROM cron_runs WHERE ${range} ORDER BY started_at DESC LIMIT 1`)
        .get(jobName, at, since),
    );
    const last = cronStartRow.maybe(
      db
        .query(`SELECT started_at FROM cron_runs WHERE ${failing} ORDER BY started_at DESC LIMIT 1`)
        .get(jobName, at, since, latest ?? -1),
    );
    const errors = cronErrorRow.all(
      db
        .query(
          `SELECT started_at, error_message FROM cron_runs
         WHERE ${range} AND status = 'error' ORDER BY started_at DESC LIMIT 2`,
        )
        .all(jobName, at, since),
    );
    const counted = current !== null && last !== null && last.started_at === current.started_at;
    const previous = errors.find((r) => r.started_at !== last?.started_at);
    const failures = agg.n - (latestRunning ? 1 : 0);
    // The latest row is the newest, so it is the first only when it is alone.
    const first = failures === 0 ? null : agg.first;
    return {
      failures,
      firstFailedAt: first ?? at,
      // An uncounted run's streak ends at the failure before it.
      runAt: (counted ? current : last)?.started_at ?? at,
      counted,
      lastError: errors[0]?.error_message ?? null,
      previousError: previous?.error_message ?? null,
      limited: false,
    };
  }

  /** Whether the scheduled job succeeded in a run that started after `at`. */
  function recoveredSince(jobName: string, at: number): boolean {
    return Boolean(
      db
        .query(
          "SELECT 1 FROM cron_runs WHERE job_name = ? AND status = 'success' AND started_at > ? LIMIT 1",
        )
        .get(jobName, at) ||
      db
        .query(
          `SELECT 1 FROM activity_spans WHERE job_name = ? AND +origin = 'cron'
               AND parent_span_id IS NULL AND outcome = 'success' AND started_at > ? LIMIT 1`,
        )
        .get(jobName, at) ||
      db
        .query(
          `SELECT 1 FROM activity_run_rollups WHERE job_name = ? AND origin = 'cron'
               AND outcome = 'success' AND started_at > ? LIMIT 1`,
        )
        .get(jobName, at),
    );
  }

  /**
   * A scheduled job's failure (#5699): one durable item per job, updated in
   * place on every failing run, pushed on the escalating cadence. The payload
   * stays the name, an outcome word and the streak's count and age; the error
   * tail lives on the item for the authenticated inbox only.
   */
  function jobFailure(
    span: SpanRow & { jobName: string },
    now: number,
    watchedRun: (runId: string) => boolean,
  ): void {
    const tag = `failure:${span.jobName}`;
    // Replay (a lost cursor, a first upgrade) must neither resurrect an
    // acknowledged item nor roll an item back to an older run.
    if (
      db
        .query(
          `SELECT id FROM notification_intents WHERE kind = 'failure'
             AND (run_id = ?
                  OR (tag = ? AND first_failed_at IS NOT NULL AND last_failed_at >= ?)) LIMIT 1`,
        )
        .get(span.runId, tag, span.startedAt)
    )
      return;
    // A run that ended after a later run succeeded (an orphan closed late) is
    // history: the job has recovered since.
    if (recoveredSince(span.jobName, span.startedAt)) return;
    // A run counts from `cron_runs` only when it is the cron wrapper's own
    // (`startCronSpan` names it `cron-<job>-…`) and has a row there, written a
    // moment before its span. A run of another kind under the same name, such
    // as the UI's own sync beside a module job named ui-sync, keeps the span
    // streak.
    const ownRow =
      span.runId.startsWith(`cron-${span.jobName}-`) &&
      db
        .query(
          "SELECT 1 FROM cron_runs WHERE job_name = ? AND started_at <= ? AND started_at >= ? LIMIT 1",
        )
        .get(span.jobName, span.startedAt, span.startedAt - CRON_SPAN_SLACK_MS);
    const streak = (ownRow ? cronStreak(span.jobName, span.startedAt) : null) ?? spanStreak(span);
    const open = intentRow.maybe(
      db
        .query(
          `SELECT * FROM notification_intents
         WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NOT NULL
           AND resolved_at IS NULL ORDER BY id DESC LIMIT 1`,
        )
        .get(tag),
    );
    // In `cron_runs` this run is still in progress, not a failure. The runs
    // before it may be failures nothing raised yet (processes that died, each
    // swept before the next began): those count, this one does not.
    // An open item older than this streak missed the success between them:
    // one recorded anywhere (`cron_runs`, a span, a rollup that outlived its
    // span), or a `cron_runs` streak that starts after the item's last
    // failure. A span streak alone can start late because older detail was
    // pruned, so it cannot tell.
    const restarted =
      open !== null &&
      (recoveredSince(span.jobName, open.last_failed_at ?? open.created_at) ||
        (!streak.limited && streak.firstFailedAt > (open.first_failed_at ?? open.created_at)));
    // An outage that ended since starts the count over.
    if (!streak.counted && streak.failures <= (open && !restarted ? (open.failures ?? 0) : 0))
      return;
    const at = streak.runAt;
    const redacted = streak.lastError ? redactCredentials(streak.lastError) : null;
    const lastError = redacted ? redacted.slice(-JOB_ERROR_TAIL_CHARS) : null;
    const signature = errorSignature(streak.lastError);
    const previousSignature = errorSignature(streak.previousError);
    // The run the item opens: this one, or, for a run still in progress, the
    // failure before it that the streak counted.
    const target = (!streak.counted && countedRun(span.jobName, at, span)) || {
      runId: span.runId,
      spanId: span.spanId,
      outcome: span.outcome,
    };
    const failedTitle = `${span.jobName} ${
      target.outcome === "interrupted" ? "was interrupted" : "failed"
    }`;
    // Watched is asked of the run the item opens.
    const watched = watchedRun(target.runId);
    if (open && restarted) {
      db.query(
        "UPDATE notification_intents SET resolved_at = ?, acknowledged = 1, updated_at = ? WHERE id = ?",
      ).run(now, now, open.id);
    }
    // The job's cadence state, across its items: a success between them
    // resets neither the daily limit on "failing differently" nor the weekly
    // anchor.
    const job = jobCadenceRow.one(
      db
        .query(
          `SELECT MAX(last_changed_at) AS changed, MAX(last_pushed_at) AS pushed
         FROM notification_intents
         WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NOT NULL`,
        )
        .get(tag),
    );
    const changeAllowed = (changed: boolean) =>
      changed && (job.changed === null || at - job.changed >= JOB_CHANGE_QUIET_MS);
    if (open && !restarted) {
      // Within one item a span count only grows: retention may prune the
      // failures it already counted, never the item's own record of them.
      const merged = streak.limited
        ? {
            ...streak,
            failures: (open.failures ?? 1) + 1,
            firstFailedAt: Math.min(open.first_failed_at ?? at, streak.firstFailedAt),
          }
        : streak;
      const body = streakBody(merged, at);
      const acknowledged = open.acknowledged === 1;
      const before = open.signature ?? previousSignature;
      const changePush = changeAllowed(
        before !== null && signature !== null && signature !== before,
      );
      const anchor = job.pushed ?? open.first_failed_at ?? open.created_at;
      const reminder = at - anchor >= JOB_REMINDER_MS;
      const escalation =
        !acknowledged &&
        (open.failures ?? 1) < JOB_ESCALATE_AT &&
        merged.failures >= JOB_ESCALATE_AT;
      // A failure the owner watched happen updates the item, but is no push;
      // so does a run that started before the job's last push or dismissal
      // (one replayed late).
      const push =
        !watched &&
        (job.pushed === null || at > job.pushed) &&
        // A dismissal covers every run already started when it was given.
        !(acknowledged && open.acknowledged_through !== null && at <= open.acknowledged_through) &&
        (changePush || reminder || escalation);
      // The inbox always shows the latest failure; a queued push keeps the
      // run and words that earned it (push_run_id, push_title, push_body).
      db.query(
        `UPDATE notification_intents SET
           run_id = ?, span_id = ?, title = ?, body = ?, first_failed_at = ?, failures = ?,
           last_failed_at = ?, signature = ?, last_error = ?,
           updated_at = CASE WHEN status = 'send_failed' THEN updated_at ELSE ? END
         WHERE id = ?`,
      ).run(
        target.runId,
        target.spanId,
        failedTitle,
        body,
        merged.firstFailedAt,
        merged.failures,
        at,
        signature,
        lastError,
        now,
        open.id,
      );
      if (push) {
        const pushTitle = changePush ? `${span.jobName} is failing differently` : failedTitle;
        db.query(
          `UPDATE notification_intents SET
             title = ?, status = 'pending', send_attempts = 0, acknowledged = 0,
             push_run_id = ?, push_title = ?, push_body = ?,
             last_pushed_at = ?, push_count = push_count + 1,
             last_changed_at = CASE WHEN ? THEN ? ELSE last_changed_at END
           WHERE id = ?`,
        ).run(pushTitle, target.runId, pushTitle, body, at, changePush ? 1 : 0, at, open.id);
        log?.emit({
          severityText: "INFO",
          body: "notification intent raised again",
          attributes: {
            kind: "failure",
            tag,
            reason: changePush ? "changed" : reminder ? "reminder" : "escalated",
          },
        });
      }
      return;
    }
    const body = streakBody(streak, at);
    // A new item takes over from the notices the notifier wrote before items
    // existed (one per notice): it supersedes a live one, and an outage the
    // owner already dismissed stays dismissed unless its error changed or the
    // job recovered since. Once the job has recovered, they no longer matter.
    const notice = legacyNotice(tag);
    if (notice) {
      db.query(
        `UPDATE notification_intents SET acknowledged = 1, updated_at = ?
         WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NULL AND acknowledged = 0
           AND ${LEGACY_CRON_RUN}`,
      ).run(now, tag);
    }
    // A dismissed notice covers every run that started before the owner
    // dismissed it, and its weekly reminder counts from the dismissal. A
    // changed error after it, or that reminder, reopens the outage.
    const dismissed =
      notice !== null &&
      notice.acknowledged === 1 &&
      !recoveredSince(span.jobName, notice.run_started_at);
    const reopenChange =
      dismissed &&
      at > notice!.updated_at &&
      changeAllowed(
        previousSignature !== null && signature !== null && signature !== previousSignature,
      );
    const quiet = dismissed && !reopenChange && at - notice!.updated_at < JOB_REMINDER_MS;
    const push = !watched && !quiet && !hourIsFull(now);
    const title = reopenChange ? `${span.jobName} is failing differently` : failedTitle;
    db.query(
      `INSERT INTO notification_intents
         (run_id, span_id, kind, tag, title, body, status, acknowledged, created_at, updated_at,
          first_failed_at, failures, last_failed_at, signature, last_error, last_pushed_at,
          push_count, push_run_id, push_title, push_body, last_changed_at)
       VALUES (?, ?, 'failure', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      target.runId,
      target.spanId,
      tag,
      title,
      body,
      push ? "pending" : "suppressed",
      quiet ? 1 : 0,
      now,
      now,
      streak.firstFailedAt,
      streak.failures,
      at,
      signature,
      lastError,
      // A dismissed outage reminds a week after the owner dismissed it.
      push ? at : quiet ? notice!.updated_at : null,
      push ? 1 : 0,
      push ? target.runId : null,
      push ? title : null,
      push ? body : null,
      push && reopenChange ? at : null,
    );
    log?.emit({
      severityText: "INFO",
      body: "notification intent created",
      attributes: {
        kind: "failure",
        tag,
        status: push ? "pending" : "suppressed",
      },
    });
  }

  /**
   * The job's scheduled run whose `cron_runs` row started at `at`, before the
   * run in progress: its span opens a moment later, and its rollup outlives a
   * pruned span. Of runs that started together, one with its span comes first,
   * then the one recorded first.
   */
  function countedRun(
    jobName: string,
    at: number,
    current: SpanRow,
  ): { runId: string; spanId: string | null; outcome: string | null } | null {
    const row = countedRunRow.maybe(
      db
        .query(
          `SELECT run_id, span_id, outcome FROM (
           SELECT run_id, span_id, outcome, started_at, 0 AS pruned, rowid AS recorded
             FROM activity_spans
             WHERE job_name = ? AND +origin = 'cron' AND parent_span_id IS NULL
               AND started_at >= ? AND started_at < ? AND run_id != ?
           UNION ALL
           SELECT run_id, NULL, outcome, started_at, 1, rowid FROM activity_run_rollups
             WHERE job_name = ? AND origin = 'cron'
               AND started_at >= ? AND started_at < ? AND run_id != ?)
         ORDER BY started_at, pruned, recorded LIMIT 1`,
        )
        .get(
          jobName,
          at,
          current.startedAt,
          current.runId,
          jobName,
          at,
          current.startedAt,
          current.runId,
        ),
    );
    return row && { runId: row.run_id, spanId: row.span_id, outcome: row.outcome };
  }

  /**
   * The newest failure notice the notifier wrote for this job before items
   * existed, from one of its scheduled runs; a compute job with the same name
   * wrote its own.
   */
  function legacyNotice(tag: string): {
    acknowledged: number;
    created_at: number;
    updated_at: number;
    run_started_at: number;
  } | null {
    return legacyNoticeRow.maybe(
      db
        .query(
          `SELECT acknowledged, created_at, updated_at, ${LEGACY_RUN_START} AS run_started_at
         FROM notification_intents
         WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NULL AND ${LEGACY_CRON_RUN}
         ORDER BY id DESC LIMIT 1`,
        )
        .get(tag),
    );
  }

  /** A scheduled job's success resolves its open failure item, acknowledged or not. */
  function jobSuccess(span: SpanRow & { jobName: string }, now: number): void {
    db.query(
      `UPDATE notification_intents SET resolved_at = ?, acknowledged = 1, updated_at = ?
       WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NOT NULL
         AND resolved_at IS NULL AND COALESCE(last_failed_at, created_at) < ?`,
    ).run(now, now, `failure:${span.jobName}`, span.startedAt);
    // The job's notices from before items, too.
    db.query(
      `UPDATE notification_intents SET acknowledged = 1, updated_at = ?
       WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NULL AND acknowledged = 0
         AND ${LEGACY_RUN_START} < ? AND ${LEGACY_CRON_RUN}`,
    ).run(now, `failure:${span.jobName}`, span.startedAt);
  }

  /**
   * Missed scheduled jobs (#5714): one item per job, under `missed:<job>`,
   * raised and updated from the schedule check and resolved once the job is
   * no longer missed. Without a current emit record nothing is known, so
   * nothing is raised and no item still says a job is missed.
   */
  function missedJobs(now: number): void {
    // Unknown (no record, a stale one, or a check that cannot run) changes
    // nothing here: the inbox and the push queue hide every missed item
    // meanwhile (`confirmedMissed`), and its dismissal survives.
    let check: ReturnType<typeof checkCronSchedules>;
    try {
      check = checkCronSchedules(db, now);
    } catch (error) {
      log?.emit({
        severityText: "WARN",
        body: "missed schedule check failed",
        attributes: { error: error instanceof Error ? error.message : String(error) },
      });
      return;
    }
    if (!check.available) return;
    const expected = new Map(check.jobs.map((job) => [job.name, job]));
    const open = intentRow.readable(
      db
        .query(
          `SELECT * FROM notification_intents
         WHERE kind = 'failure' AND first_failed_at IS NOT NULL AND resolved_at IS NULL
           AND tag >= ? AND tag < ?`,
        )
        .all(MISSED_TAG, MISSED_TAG_END),
      skipped,
    );
    for (const item of open) {
      const job = expected.get(item.tag.slice(MISSED_TAG.length));
      // Not expected any more (disabled, removed, renamed), or no longer
      // missed: a start, a restart whose emit time moved its baseline, or a
      // schedule that can no longer be checked. Status then says which.
      if (!job || job.check.state !== "missed") {
        db.query(
          "UPDATE notification_intents SET resolved_at = ?, acknowledged = 1, updated_at = ? WHERE id = ?",
        ).run(now, now, item.id);
      }
    }
    for (const job of expected.values()) {
      if (job.check.state === "missed") {
        const { check } = job;
        contained(job.name, () => jobMissed(job, check, now));
      }
    }
  }

  /**
   * Which missed jobs' items may be shown or pushed now: only those the
   * current check still finds missed from the same first due time. A start,
   * a new emit, a removal, or a check that is unavailable or cannot run hides
   * the item at once, between the notifier's checks, without resolving it.
   * Evaluated once per read, at the first missed item it meets.
   */
  function confirmedMissed(): (row: IntentDbRow) => boolean {
    let missed: Map<string, number> | undefined;
    const current = () => {
      const found = new Map<string, number>();
      try {
        const check = checkCronSchedules(db, clock());
        if (check.available)
          for (const job of check.jobs)
            if (job.check.state === "missed") found.set(job.name, job.check.firstMissedAt);
      } catch {
        found.clear();
      }
      return found;
    };
    return (row) =>
      !row.tag.startsWith(MISSED_TAG) ||
      (missed ??= current()).get(row.tag.slice(MISSED_TAG.length)) === row.first_failed_at;
  }

  /** Rows for the inbox or the push queue: `limit` of them, however many damaged or hidden ones come first. */
  function shown(sql: string, params: Array<string | number>, limit: number): IntentDbRow[] {
    return readablePage(
      db,
      intentRow,
      limit,
      skipped,
      (size, offset) => db.query(`${sql} LIMIT ? OFFSET ?`).all(...params, size, offset),
      confirmedMissed(),
    );
  }

  /**
   * What identifies the emit record the last check read: its emit time and
   * the latest crontab emit's discovery run. A new emit (a restart, or a
   * failed one that leaves the record stale) changes it.
   */
  function recordKey(): string {
    try {
      const row = emitRecordRow.one(
        db
          .query(
            `SELECT (SELECT MAX(emitted_at) FROM cron_expected_jobs) AS emitted,
                  (SELECT MAX(started_at) FROM cron_runs WHERE job_name = ?) AS discovered`,
          )
          .get(MODULE_DISCOVERY_JOB_NAME),
      );
      return `${row.emitted}:${row.discovered}`;
    } catch {
      return "unreadable";
    }
  }

  /**
   * A missed job's item, on #5699's cadence: pushed when created, at the third
   * missed due time unless acknowledged, then weekly. Times are due times, so
   * the cadence follows the job's schedule. An acknowledgement covers every
   * due time the item had counted when it was given.
   */
  function jobMissed(
    job: ExpectedCronJobCheck,
    missed: Extract<CronScheduleState, { state: "missed" }>,
    now: number,
  ): void {
    const tag = `${MISSED_TAG}${job.name}`;
    const at = missed.lastMissedAt;
    const title = `${job.name} missed its schedule`;
    const body = missedBody(job, missed);
    // Payload minimisation (#3354): the job, an outcome word, count and age.
    const pushBody = `No run started for ${missed.missedCount} due times in a row over ${ageLabel(
      at - missed.firstMissedAt,
    )}. Open to see it.`;
    const open = intentRow.maybe(
      db
        .query(
          `SELECT * FROM notification_intents
         WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NOT NULL
           AND resolved_at IS NULL ORDER BY id DESC LIMIT 1`,
        )
        .get(tag),
    );
    const pushed = latestAtRow.one(
      db
        .query(
          `SELECT MAX(last_pushed_at) AS at FROM notification_intents
           WHERE tag = ? AND kind = 'failure' AND first_failed_at IS NOT NULL`,
        )
        .get(tag),
    ).at;
    // Another first missed due time is another outage: the job started or
    // was re-emitted since, even if no check saw it in between. Its item,
    // and any dismissal of it, ends there.
    if (open && open.first_failed_at !== missed.firstMissedAt) {
      db.query(
        "UPDATE notification_intents SET resolved_at = ?, acknowledged = 1, updated_at = ? WHERE id = ?",
      ).run(now, now, open.id);
    }
    if (open && open.first_failed_at === missed.firstMissedAt) {
      // Nothing new since the last check: no write.
      if (open.failures === missed.missedCount) return;
      const acknowledged = open.acknowledged === 1;
      const reminder = at - (pushed ?? open.first_failed_at ?? open.created_at) >= JOB_REMINDER_MS;
      const escalation =
        !acknowledged &&
        (open.failures ?? 0) < JOB_ESCALATE_AT &&
        missed.missedCount >= JOB_ESCALATE_AT;
      const push =
        (pushed === null || at > pushed) &&
        !(acknowledged && open.acknowledged_through !== null && at <= open.acknowledged_through) &&
        (reminder || escalation);
      db.query(
        `UPDATE notification_intents SET
           title = ?, body = ?, first_failed_at = ?, failures = ?, last_failed_at = ?,
           updated_at = CASE WHEN status = 'send_failed' THEN updated_at ELSE ? END
         WHERE id = ?`,
      ).run(title, body, missed.firstMissedAt, missed.missedCount, at, now, open.id);
      if (push) {
        db.query(
          `UPDATE notification_intents SET
             status = 'pending', send_attempts = 0, acknowledged = 0,
             push_run_id = run_id, push_title = ?, push_body = ?,
             last_pushed_at = ?, push_count = push_count + 1
           WHERE id = ?`,
        ).run(title, pushBody, at, open.id);
        log?.emit({
          severityText: "INFO",
          body: "notification intent raised again",
          attributes: { kind: "failure", tag, reason: reminder ? "reminder" : "escalated" },
        });
      }
      return;
    }
    const push = !hourIsFull(now);
    db.query(
      `INSERT INTO notification_intents
         (run_id, span_id, kind, tag, title, body, status, acknowledged, created_at, updated_at,
          first_failed_at, failures, last_failed_at, last_pushed_at,
          push_count, push_run_id, push_title, push_body)
       VALUES (?, NULL, 'failure', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tag,
      tag,
      title,
      body,
      push ? "pending" : "suppressed",
      now,
      now,
      missed.firstMissedAt,
      missed.missedCount,
      at,
      push ? at : null,
      push ? 1 : 0,
      push ? tag : null,
      push ? title : null,
      push ? pushBody : null,
    );
    log?.emit({
      severityText: "INFO",
      body: "notification intent created",
      attributes: { kind: "failure", tag, status: push ? "pending" : "suppressed" },
    });
  }

  /**
   * A question in a chat waits for its answer (#6495). The asking turn's
   * other deferred asks share its one intent, keyed by the turn's run; a
   * later turn's question replaces the chat's live one, so the inbox keeps
   * the latest and a new question pushes again. Watched means the owner has
   * the chat open: it lands suppressed for delivery, as a failure does.
   */
  function raiseQuestion(
    input: { sessionId: string; turnId: string },
    watched: boolean,
    now: number,
  ): void {
    if (
      db
        .query("SELECT 1 FROM notification_intents WHERE run_id = ? AND kind = 'question' LIMIT 1")
        .get(input.turnId)
    )
      return;
    const tag = `${QUESTION_TAG}${input.sessionId}`;
    db.query(
      `UPDATE notification_intents SET acknowledged = 1, updated_at = ?
       WHERE tag = ? AND kind = 'question' AND acknowledged = 0`,
    ).run(now, tag);
    const status = watched || hourIsFull(now) ? "suppressed" : "pending";
    db.query(
      `INSERT INTO notification_intents
         (run_id, span_id, kind, tag, title, body, status, acknowledged, created_at, updated_at,
          session_id)
       VALUES (?, NULL, 'question', ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      input.turnId,
      tag,
      QUESTION_WAITING_TITLE,
      QUESTION_WAITING_BODY,
      status,
      now,
      now,
      input.sessionId,
    );
    log?.emit({
      severityText: "INFO",
      body: "notification intent created",
      attributes: { kind: "question", tag, status },
    });
  }

  function intentForSpan(span: SpanRow, now: number): void {
    if (span.parentSpanId || isPillLabel(span)) return;
    // A scheduled job: cron runs and the jobs that record like one (ui-sync,
    // the journal scrub). Compute jobs, sessions and one-off runs keep the
    // tag's quiet window below.
    const job =
      span.origin === "cron" && span.jobName ? (span as SpanRow & { jobName: string }) : null;
    if (isFailureOutcome(span.outcome)) {
      // "Unwatched" is evaluated when the failure is NOTICED — a live
      // subscription to the run or its session means the user saw it happen,
      // so the intent lands acknowledged-free but suppressed for delivery.
      const watched = isWatched({
        runId: span.runId,
        ...(span.sessionId ? { sessionId: span.sessionId } : {}),
      });
      if (job) {
        jobFailure(job, now, (runId) => (runId === span.runId ? watched : isWatched({ runId })));
        return;
      }
      const label = span.jobName ?? span.name;
      // Payload minimization: name + outcome word, plus the streak's count
      // and age for a repeat. Lock screens render this outside the app's
      // auth; detail is behind the tap-through.
      const streak = span.jobName ? spanStreak(span as SpanRow & { jobName: string }) : null;
      createIntent(
        {
          runId: span.runId,
          spanId: span.spanId,
          kind: "failure",
          tag: `failure:${span.jobName ?? span.sessionId ?? span.runId}`,
          title: `${label} ${span.outcome === "interrupted" ? "was interrupted" : "failed"}`,
          body:
            streak && streak.failures >= 2
              ? `Failed ${streak.failures} times in a row over ${ageLabel(
                  span.startedAt - streak.firstFailedAt,
                )}. Open to see the run.`
              : "Open to see the run.",
          suppressed: watched,
        },
        now,
      );
      return;
    }
    if (span.outcome === "success" && job) jobSuccess(job, now);
    if (span.outcome === "success" && span.jobName) {
      // Completion notifications are opt-in per job.
      const optIn = getSetting<string[]>(db, "activity.notify.completions", [], log);
      if (optIn.includes(span.jobName)) {
        createIntent(
          {
            runId: span.runId,
            spanId: span.spanId,
            kind: "completion",
            tag: `completion:${span.jobName}:${span.runId}`,
            title: `${span.jobName} completed`,
            body: "Open to see the run.",
          },
          now,
        );
      }
    }
  }

  return {
    flaggedStuckRuns: () => stuckFlagged.size,
    tick(tickAt) {
      const now = tickAt ?? Date.now();
      try {
        // New committed changes since our own cursor: terminal root spans
        // among them become intents (SQL-side filter + join in the store).
        // The head is read BEFORE the detection query so advancing past
        // non-terminal changes can never skip a terminal write committed
        // in between; a change seen twice is absorbed by the tag dedupe.
        db.transaction(() => {
          const saved = getSetting<unknown>(db, cursorKey, 0, log);
          const cursor =
            typeof saved === "number" && Number.isSafeInteger(saved) && saved >= 0 ? saved : 0;
          const head = latestCursor(db);
          const rows = store.terminalRootChangesSince(cursor, 500);
          for (const { span } of rows)
            contained(span.jobName ?? span.runId, () => intentForSpan(span, now));
          // A success recorded only in `cron_runs` (its span never closed),
          // or only in a rollup (its span pruned before it was seen), still
          // resolves the job's item.
          db.query(
            `UPDATE notification_intents SET resolved_at = ?, acknowledged = 1, updated_at = ?
             WHERE kind = 'failure' AND first_failed_at IS NOT NULL AND resolved_at IS NULL
               AND tag >= 'failure:' AND tag < 'failure;'
               AND (EXISTS (SELECT 1 FROM cron_runs
                   WHERE job_name = substr(notification_intents.tag, ${"failure:".length + 1})
                     AND status = 'success' AND started_at > notification_intents.last_failed_at)
                 OR EXISTS (SELECT 1 FROM activity_run_rollups
                   WHERE job_name = substr(notification_intents.tag, ${"failure:".length + 1})
                     AND origin = 'cron' AND outcome = 'success'
                     AND started_at > notification_intents.last_failed_at))`,
          ).run(now, now);
          // A missed job's item clears as soon as the job starts again (#5714):
          // any run recorded since its first missed due time.
          db.query(
            `UPDATE notification_intents SET resolved_at = ?, acknowledged = 1, updated_at = ?
             WHERE kind = 'failure' AND first_failed_at IS NOT NULL AND resolved_at IS NULL
               AND tag >= '${MISSED_TAG}' AND tag < '${MISSED_TAG_END}'
               AND EXISTS (SELECT 1 FROM cron_runs
                 WHERE job_name = substr(notification_intents.tag, ${MISSED_TAG.length + 1})
                   AND started_at >= notification_intents.first_failed_at)`,
          ).run(now, now);
          // And the job's live notices from before items.
          db.query(
            `UPDATE notification_intents SET acknowledged = 1, updated_at = ?
             WHERE kind = 'failure' AND first_failed_at IS NULL AND acknowledged = 0
               AND ${LEGACY_CRON_RUN}
               AND (EXISTS (SELECT 1 FROM cron_runs
                   WHERE job_name = substr(notification_intents.tag, ${"failure:".length + 1})
                     AND status = 'success' AND started_at > ${LEGACY_RUN_START})
                 OR EXISTS (SELECT 1 FROM activity_run_rollups
                   WHERE job_name = substr(notification_intents.tag, ${"failure:".length + 1})
                     AND origin = 'cron' AND outcome = 'success'
                     AND started_at > ${LEGACY_RUN_START}))`,
          ).run(now);
          const lastSeen = rows.length > 0 ? rows[rows.length - 1]!.changeId : cursor;
          // Commit intents and progress together. A crash retries the entire
          // batch; another notifier reads the committed cursor under this lock.
          setSetting(db, cursorKey, rows.length === 500 ? lastSeen : Math.max(head, lastSeen));
        }).immediate();

        // Watchdog: an over-threshold LIVE root run is stuck — a signal, not
        // an outcome. Threshold from settings, per-job override supported.
        const defaultThreshold = getSetting<number>(
          db,
          "activity.watchdog.thresholdMs",
          DEFAULT_STUCK_THRESHOLD_MS,
          log,
        );
        const overrides = getSetting<Record<string, number>>(
          db,
          "activity.watchdog.perJobMs",
          {},
          log,
        );
        // Scan with the SMALLEST effective threshold: findStuck pre-filters
        // by age, so a per-job override below the default would otherwise
        // never see its candidates. The per-span check below still applies
        // each job's own threshold.
        const overrideValues = Object.values(overrides).filter(
          (v): v is number => typeof v === "number" && v > 0,
        );
        const scanThreshold = Math.min(defaultThreshold, ...overrideValues);
        const stuck = store.findStuck(scanThreshold, now);
        const stillStuck = new Set(stuck.map((span) => span.runId));
        for (const runId of stuckFlagged) if (!stillStuck.has(runId)) stuckFlagged.delete(runId);
        for (const span of stuck) {
          if (stuckFlagged.has(span.runId) || isPillLabel(span)) continue;
          const threshold = span.jobName
            ? (overrides[span.jobName] ?? defaultThreshold)
            : defaultThreshold;
          if (now - span.startedAt < threshold) continue;
          stuckFlagged.add(span.runId);
          createIntent(
            {
              runId: span.runId,
              spanId: span.spanId,
              kind: "stuck",
              tag: `stuck:${span.runId}`,
              title: `${span.jobName ?? span.name} is taking unusually long`,
              body: "Still running. Open to check on it.",
            },
            now,
          );
        }
      } catch (err) {
        log?.emit({
          severityText: "WARN",
          body: "notifier tick failed",
          attributes: { error: err instanceof Error ? err.message : String(err) },
        });
      }
      // Missed schedules (#5714), every 15 minutes and on the first tick after
      // a new crontab emit: their own transaction, so a failure here holds
      // back neither detection nor the watchdog.
      const key = recordKey();
      if (now - lastScheduleCheck >= SCHEDULE_CHECK_MS || key !== lastRecordKey) {
        lastScheduleCheck = now;
        lastRecordKey = key;
        try {
          db.transaction(() => missedJobs(now)).immediate();
        } catch (err) {
          log?.emit({
            severityText: "WARN",
            body: "missed schedule check failed",
            attributes: { error: err instanceof Error ? err.message : String(err) },
          });
        }
      }
    },

    questionWaiting(input, at) {
      try {
        db.transaction(() =>
          raiseQuestion(input, isWatched({ sessionId: input.sessionId }), at ?? clock()),
        ).immediate();
      } catch (err) {
        log?.emit({
          severityText: "WARN",
          body: "question notification failed",
          attributes: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    },

    inbox(limit = 50) {
      return shown(
        // An item raised again lists by its latest push, not its creation.
        // Equal times list the newer row first (#6883).
        `SELECT * FROM notification_intents WHERE acknowledged = 0
         ORDER BY MAX(created_at, COALESCE(last_pushed_at, 0)) DESC, id DESC`,
        [],
        limit,
      ).map(rowToIntent);
    },

    pending(limit = 20) {
      // Acknowledged means dismissed in the inbox — never push it later.
      // send_failed is retried with backoff until the attempt budget is
      // spent: one transient push-service failure must not forfeit push.
      // A missed job's push waits while the current check does not confirm
      // it (#5714): the push sender reads this again before each send.
      return shown(
        `SELECT * FROM notification_intents
         WHERE acknowledged = 0
           AND (status = 'pending'
                OR (status = 'send_failed' AND send_attempts < ? AND updated_at < ?))
         ORDER BY created_at, id`,
        [MAX_SEND_ATTEMPTS, Date.now() - SEND_RETRY_BACKOFF_MS],
        limit,
      ).map((r) => ({
        ...rowToIntent(r),
        // A job item delivers what its push point earned (#5699).
        runId: r.push_run_id ?? r.run_id,
        title: r.push_title ?? r.title,
        body: r.push_body ?? r.body,
        pushCount: r.push_count,
      }));
    },

    markDelivered(id, status, pushCount) {
      // A failed pass spends one attempt from the retry budget. A job item
      // raised again while this delivery was in flight keeps its newer push.
      db.query(
        `UPDATE notification_intents
         SET status = ?, updated_at = ?,
             send_attempts = send_attempts + (CASE WHEN ? = 'send_failed' THEN 1 ELSE 0 END)
         WHERE id = ? AND (? IS NULL OR push_count = ?)`,
      ).run(status, Date.now(), status, id, pushCount ?? null, pushCount ?? null);
    },

    acknowledge(id, version) {
      // A job item raised again since the card was read keeps its newer push.
      const res = db
        .query(
          `UPDATE notification_intents SET acknowledged = 1, updated_at = ?,
             acknowledged_through = ${ACKNOWLEDGED_THROUGH}
           WHERE id = ? AND (? IS NULL OR push_count = ?)`,
        )
        .run(Date.now(), id, version ?? null, version ?? null);
      return res.changes > 0;
    },

    acknowledgeAll() {
      // Only what the inbox shows, named row by row: a missed item it hides
      // meanwhile (#5714) and a damaged row it leaves out were never seen, so
      // neither is dismissed with the rest.
      const live = intentRow.readable(
        db.query("SELECT * FROM notification_intents WHERE acknowledged = 0").all(),
        skipped,
      );
      const seen = live.filter(confirmedMissed()).map((row) => row.id);
      const res = db
        .query(
          `UPDATE notification_intents SET acknowledged = 1, updated_at = ?,
             acknowledged_through = ${ACKNOWLEDGED_THROUGH}
           WHERE acknowledged = 0 AND id IN (SELECT value FROM json_each(?))`,
        )
        .run(Date.now(), JSON.stringify(seen));
      return res.changes;
    },

    pruneAcknowledged(olderThanMs) {
      const res = db
        // An acknowledged job item whose outage is still open is kept: its
        // next failure updates it rather than starting over. So is one whose
        // end cannot be read: it may still be open.
        .query(
          `DELETE FROM notification_intents WHERE acknowledged = 1 AND updated_at < ?
             AND (first_failed_at IS NULL OR typeof(resolved_at) IN ('integer', 'real'))`,
        )
        .run(Date.now() - olderThanMs);
      return res.changes;
    },
  };
}

/**
 * When a pre-item failure intent's run started, by its rollup or its retained
 * root span: the old notifier may have written it long after.
 * @internal Exported for its query-plan test.
 */
export const LEGACY_RUN_START = `COALESCE(
  (SELECT started_at FROM activity_run_rollups WHERE run_id = notification_intents.run_id),
  (SELECT started_at FROM activity_spans
    WHERE run_id = notification_intents.run_id AND parent_span_id IS NULL),
  notification_intents.created_at)`;

/**
 * A pre-item failure intent's run was a scheduled run, by its rollup or its
 * retained root span; each looked up by the intent's run. The `+` keeps SQLite
 * from looking the root up by its origin instead, which reads every scheduled
 * run Activity retains, for each intent and on every tick (#6970).
 * @internal Exported for its query-plan test.
 */
export const LEGACY_CRON_RUN = `(EXISTS (SELECT 1 FROM activity_run_rollups
    WHERE activity_run_rollups.run_id = notification_intents.run_id
      AND activity_run_rollups.origin = 'cron')
  OR EXISTS (SELECT 1 FROM activity_spans
    WHERE activity_spans.run_id = notification_intents.run_id
      AND activity_spans.parent_span_id IS NULL AND +activity_spans.origin = 'cron'))`;

/**
 * For a job's item, the start of the job's latest run already recorded when
 * the owner dismissed it: the dismissal covers that run and every one before.
 * For a missed job's item (#5714), its latest missed due time when dismissed:
 * the dismissal covers that due time and every one before. The `+` has the
 * job's own index find its latest run (#6973), as in `spanStreak`.
 */
const ACKNOWLEDGED_THROUGH = `CASE WHEN first_failed_at IS NULL THEN NULL
  WHEN substr(tag, 1, ${MISSED_TAG.length}) = '${MISSED_TAG}' THEN last_failed_at ELSE (
  SELECT MAX(at) FROM (
    SELECT MAX(started_at) AS at FROM cron_runs
      WHERE job_name = substr(notification_intents.tag, ${"failure:".length + 1})
    UNION ALL
    SELECT MAX(started_at) FROM activity_spans
      WHERE job_name = substr(notification_intents.tag, ${"failure:".length + 1})
        AND +origin = 'cron' AND parent_span_id IS NULL)) END`;

/** How long a job has been failing, as far as `cron_runs` or retained activity shows. */
interface JobStreak {
  failures: number;
  firstFailedAt: number;
  /** When this run started: its `cron_runs` row, or its span without one. */
  runAt: number;
  /** Whether this run is one of the streak's failures. */
  counted: boolean;
  /** The latest failing run's error, unredacted. */
  lastError: string | null;
  /** The error of the failing run before this one, unredacted. */
  previousError: string | null;
  /** Counted from activity spans, so only as far back as detail retention. */
  limited: boolean;
}

/** Count and age only — never error text, because lock screens show the body. */
function streakBody(streak: JobStreak, at: number): string {
  const limit = streak.limited
    ? ` Activity keeps ${ACTIVITY_DETAIL_RETENTION_DAYS} days of detail, so older failures may be missing.`
    : "";
  if (streak.failures < 2)
    return streak.limited ? `Failed once.${limit} Open to see the run.` : "Open to see the run.";
  return `Failed ${streak.failures} times in a row over ${ageLabel(
    at - streak.firstFailedAt,
  )}.${limit} Open to see the run.`;
}

/**
 * A missed job's inbox text (#5714): the job's schedule and zone, the first
 * due time with no run started, and how many have passed since.
 */
function missedBody(
  job: ExpectedCronJobCheck,
  missed: Extract<CronScheduleState, { state: "missed" }>,
): string {
  return `Scheduled "${job.schedule}" (${job.timeZone}). No run has started since the one due ${wallTime(
    missed.firstMissedAt,
    job.timeZone,
  )}; ${missed.missedCount} due times have passed. Open to see it.`;
}

/** `YYYY-MM-DD HH:MM` in the zone, falling back to UTC for a zone it cannot format. */
function wallTime(ms: number, zone: string): string {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

const ISO_TIME =
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/**
 * A hex id: `0x` and hex digits; seven or more hex characters with at least
 * one digit and one letter; or eight or more hex letters alone.
 */
const HEX_ID = /\b(?:0x[0-9a-f]+|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}|[a-f]{8,})\b/gi;
/** An absolute path in quotes, which may hold spaces. */
const QUOTED_PATH = /(['"`])(\/[^'"`\n]*)\1/g;
const ABSOLUTE_PATH = /(?<![\w.~-])\/[^\s:'"`,;]+/g;

/** Whether `path` ends in more closing brackets than it opened. */
function unbalanced(path: string): boolean {
  const count = (re: RegExp) => path.match(re)?.length ?? 0;
  return count(/\)/g) > count(/\(/g) || count(/\]/g) > count(/\[/g);
}
/** A path through a temporary area: `/tmp`, a turn's private temp, a checkpoint. */
const TEMP_SEGMENT = /(?:^|\/)(?:tmp|temp|turn-temp[^/]*|checkpoints?[^/]*)(?:\/|$)/i;

/**
 * What a job's failure looks like, for telling a new failure from the same
 * one again (#5699): the first line of the error, credentials redacted, with
 * the parts that change from run to run replaced. Timestamps, hex ids and digit runs of
 * four or more (pids, run ids, epochs) become placeholders while short
 * numbers such as exit codes stay; a path through a temporary area becomes
 * one placeholder; whitespace collapses.
 */
export function errorSignature(error: string | null): string | null {
  const line = error
    ?.split("\n")
    .find((l) => l.trim())
    ?.trim();
  if (!line) return null;
  // Temp paths go first, whole, before redaction can cut a long name out of
  // one; credentials are then redacted from the rest.
  const paths = line
    .replace(ISO_TIME, "<time>")
    .replace(QUOTED_PATH, (quoted, _q, path: string) =>
      TEMP_SEGMENT.test(path) ? "<path>" : quoted,
    )
    .replace(ABSOLUTE_PATH, (match: string) => {
      // A closing bracket the path did not open belongs to the text around it.
      let path = match;
      let tail = "";
      while (/[)\]]$/.test(path) && unbalanced(path)) {
        tail = path.slice(-1) + tail;
        path = path.slice(0, -1);
      }
      return (TEMP_SEGMENT.test(path) ? "<path>" : path) + tail;
    });
  return redactCredentials(paths)
    .replace(/\[redacted\]/g, "<redacted>")
    .replace(ISO_TIME, "<time>")
    .replace(UUID, "<id>")
    .replace(HEX_ID, "<id>")
    .replace(/\d{4,}(?:[.,]\d+)?/g, "<id>")
    .replace(/\s+/g, " ");
}

/** A streak's age in whole days, or whole hours under a day. */
function ageLabel(ms: number): string {
  const hours = Math.max(1, Math.round(ms / (60 * 60 * 1000)));
  if (hours < 24) return hours === 1 ? "1 hour" : `${hours} hours`;
  const days = Math.round(hours / 24);
  return days === 1 ? "1 day" : `${days} days`;
}

/** One `notification_intents` row. */
interface IntentDbRow {
  id: number;
  run_id: string;
  span_id: string | null;
  kind: IntentKind;
  tag: string;
  title: string;
  body: string;
  status: NotificationIntent["status"];
  acknowledged: number;
  created_at: number;
  updated_at: number;
  send_attempts: number;
  first_failed_at: number | null;
  failures: number | null;
  last_failed_at: number | null;
  signature: string | null;
  last_error: string | null;
  last_pushed_at: number | null;
  last_changed_at: number | null;
  push_count: number;
  resolved_at: number | null;
  push_run_id: string | null;
  push_title: string | null;
  acknowledged_through: number | null;
  push_body: string | null;
  session_id: string | null;
}

function rowToIntent(r: IntentDbRow): NotificationIntent {
  return {
    id: r.id,
    runId: r.run_id,
    spanId: r.span_id,
    kind: r.kind,
    tag: r.tag,
    title: r.title,
    body: r.body,
    status: r.status,
    acknowledged: r.acknowledged === 1,
    createdAt: r.created_at,
    ...(r.first_failed_at !== null ? { firstFailedAt: r.first_failed_at } : {}),
    ...(r.failures !== null ? { failures: r.failures } : {}),
    ...(r.last_error !== null ? { lastError: r.last_error } : {}),
    ...(r.first_failed_at !== null ? { version: r.push_count } : {}),
    ...(r.last_failed_at !== null ? { lastFailedAt: r.last_failed_at } : {}),
    ...(r.session_id !== null ? { sessionId: r.session_id } : {}),
  };
}
