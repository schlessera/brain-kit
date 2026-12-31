/**
 * The compute host's `compute_hosted_jobs` writes, on the shared FULL write
 * connection (#5262): the record of a job core admitted, the last state a
 * visit observed, and the one settlement. Without a writer they run inline,
 * in the same order.
 */
import type { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import {
  createActivityStore,
  type ActivityStore,
  type EndSpanInput,
  type SpanRow,
  type RunRollupRow,
} from "../activity/store.js";
import { ComputeVerificationError } from "./compute-failure.js";

/** One `compute_hosted_jobs` row as the host records it. */
export interface ComputeJobRecord {
  job_id: string;
  principal_id: string;
  session_id: string;
  turn_id: string;
  tool_use_id: string | null;
  instance: string;
  instance_config: string;
  run_id: string;
  created_at: number;
}

/**
 * A replay is safe only for the same charge, including NULL for unknown.
 * The reservation precedes the host record, so admission failure and orphan
 * recovery can legitimately settle one without a corresponding hosted job.
 */
export function requireSettledReservation(
  db: Database,
  jobId: string,
  actualUsd: number | null,
  reservedUsd: number | null,
) {
  const settled = db
    .query(`SELECT 1 FROM compute_budget_reservations r
      JOIN compute_budget_charges c ON c.job_id = r.job_id
      LEFT JOIN compute_hosted_jobs j ON j.job_id = r.job_id
      WHERE r.job_id = ? AND r.status = 'settled' AND r.actual_usd IS ? AND r.reserved_usd IS ?
        AND r.day_start = c.day_start AND r.reserved_at = c.reserved_at
        AND r.turn_id = c.turn_id AND r.session_id IS c.session_id AND r.reserved_usd IS c.reserved_usd
        AND r.settled_at = c.settled_at AND r.actual_usd IS c.actual_usd
        AND typeof(r.settled_at) = 'integer' AND r.settled_at >= 0
        AND (j.job_id IS NULL OR (j.turn_id = r.turn_id AND j.session_id = r.session_id))`)
    .get(jobId, actualUsd, reservedUsd);
  if (!settled)
    throw new ComputeVerificationError("Missing or inconsistent compute reservation settlement");
}

export const COMPUTE_SPAN_NAME = "compute_job";

/** Retained or pruned evidence of a published run precludes local orphan settlement. */
export function hasComputeActivity(db: Database, runId: string): boolean {
  return !!db
    .query(`SELECT 1 FROM activity_spans WHERE run_id = ?
    UNION ALL SELECT 1 FROM activity_run_rollups WHERE run_id = ? LIMIT 1`)
    .get(runId, runId);
}

/**
 * Validate retained evidence before a retry fills any gap, then again at
 * the host commit. A matching outcome alone cannot prove cleanup or cost.
 * A sweep records the lost writer, so only its later event describes the job.
 */
export function readComputeActivity(
  store: Pick<ActivityStore, "getSpan" | "runRollup">,
  row: ComputeJobRecord,
  end: EndSpanInput,
  phase: "resume" | "finished",
) {
  const span = store.getSpan(row.run_id);
  const rollup = store.runRollup?.(row.run_id);
  const belongs = (run: SpanRow | RunRollupRow) =>
    run.origin === "compute" &&
    run.runId === row.run_id &&
    run.name === COMPUTE_SPAN_NAME &&
    run.startedAt === row.created_at &&
    run.sessionId === row.session_id &&
    run.principalId === row.principal_id &&
    run.jobName === row.instance;
  if (
    span &&
    (!belongs(span) ||
      span.parentSpanId !== null ||
      span.kind !== "tool" ||
      span.attrs["brain.compute.job"] !== row.job_id ||
      span.attrs["brain.compute.turn"] !== row.turn_id ||
      span.attrs["brain.compute.tool_use"] !== (row.tool_use_id || undefined))
  )
    throw new ComputeVerificationError("Inconsistent compute span identity");

  // A provider charge is a direct cost. Compute has no inference billing
  // mode, so even a known charge cannot establish an effective token price.
  // Check this before allowing an unfinished rollup to be filled on retry.
  if (
    span?.attrs["brain.billing_mode"] != null ||
    (rollup &&
      (rollup.effectiveCostUsd !== null ||
        rollup.billingMode !== null ||
        rollup.pricingEstimate !== null))
  )
    throw new ComputeVerificationError("Unexpected inference pricing on compute run");
  // Only a completed job can price its span. After a sweep, a later
  // known amount belongs to the recovery event, never the interruption.
  if (
    span &&
    (span.outcome === null || span.outcome === "interrupted") &&
    span.usage.costUsd != null
  )
    throw new ComputeVerificationError(
      "Unexpected price on unfinished or interrupted compute span",
    );
  const price = end.usage?.costUsd ?? null;
  if (span && span.outcome !== null && span.outcome !== "interrupted") {
    const matches = ["cleanup", "stuck", "cost_coverage", "retained_until"].every((key) => {
      const attr = "brain.compute." + key;
      return span.attrs[attr] === end.attrs?.[attr];
    });
    if (
      !matches ||
      span.outcome !== end.outcome ||
      span.outcomeReason !== (end.reason ?? null) ||
      (span.usage.costUsd ?? null) !== price
    )
      throw new ComputeVerificationError("Inconsistent compute span result");
  }
  if (rollup) {
    // An ignored span end can still have produced an empty rollup. Only
    // this unfinished record can be filled on a subsequent visit.
    if (
      phase === "resume" &&
      span &&
      belongs(rollup) &&
      !rollup.detailPruned &&
      rollup.endedAt === null &&
      rollup.outcome === null &&
      rollup.failureReason === null &&
      rollup.costUsd === null
    )
      return { span, rollup: null };
    const interrupted = rollup.outcome === "interrupted";
    const failure =
      end.outcome === "error" || end.outcome === "timeout" ? (end.reason ?? null) : null;
    // The hard retention ceiling fills only a null failure_reason on
    // uncovered runs (markDigestCoverageGap in activity/sql.ts).
    const digestGap =
      rollup.detailPruned &&
      (rollup.outcome === "success" || rollup.outcome === "cancelled") &&
      rollup.failureReason === "digest coverage gap";
    if (
      !belongs(rollup) ||
      rollup.endedAt === null ||
      rollup.detailPruned !== (span === null) ||
      (span && (span.outcome !== rollup.outcome || span.endedAt !== rollup.endedAt)) ||
      (!interrupted && rollup.outcome !== end.outcome) ||
      (!digestGap && rollup.failureReason !== (interrupted ? "interrupted" : failure)) ||
      rollup.costUsd !== (interrupted ? null : price)
    )
      throw new ComputeVerificationError("Inconsistent compute rollup");
  }
  if (
    phase === "finished" &&
    ((store.runRollup ? !rollup : !span) ||
      (span && (span.endedAt === null || span.outcome === null)))
  )
    throw new ComputeVerificationError("Incomplete compute run");
  return { span, rollup };
}

interface ActivityResult {
  end: EndSpanInput;
  state: string | null;
  cleanup: string | null;
  interrupted: boolean;
}

function verifyActivity(
  db: Database,
  row: ComputeJobRecord,
  result: ActivityResult,
  updated: boolean,
  at: number,
) {
  const store = createActivityStore(db);
  const { end, state, cleanup, interrupted } = result;
  const events = () =>
    db
      .query<{ payload: string }, [string]>(`SELECT payload FROM activity_events
      WHERE span_id = ? AND event_type = 'compute_settlement' LIMIT 2`)
      .all(row.run_id);
  const expected = { outcome: end.outcome, state, cleanup, actualUsd: end.usage?.costUsd ?? null };
  let saved = events();
  if (interrupted && updated && saved.length === 0) {
    store.appendEvent(row.run_id, "compute_settlement", expected, at);
    saved = events();
  }
  // appendEvent returns its inputs. Only the stored, complete event proves
  // what an owner will see, including an explicit null for an unknown price.
  if (
    saved.length !== (interrupted ? 1 : 0) ||
    (interrupted && !isDeepStrictEqual(JSON.parse(saved[0]!.payload), { v: expected }))
  )
    throw new ComputeVerificationError("Missing or inconsistent compute settlement event");
  const { span } = readComputeActivity(store, row, end, "finished");
  if (interrupted !== (span?.outcome === "interrupted"))
    throw new ComputeVerificationError("Compute interruption changed during settlement");
}

/** Whether an outage of this job has a cause no later visit resolved. */
export function hasOpenFailure(db: Database, jobId: string): boolean {
  return !!db
    .query("SELECT 1 FROM compute_settlement_failures WHERE job_id = ? AND resolved_at IS NULL")
    .get(jobId);
}

/** Whether anything still waits for this job's settlement. */
export function hasPendingSettlement(db: Database, jobId: string): boolean {
  return !!db.query("SELECT 1 FROM compute_pending_settlements WHERE job_id = ?").get(jobId);
}

/** Whether the owner accepted that this job's durable record is permanently lost. */
export function hasAcceptedLoss(db: Database, jobId: string): boolean {
  return !!db.query("SELECT 1 FROM compute_accepted_losses WHERE job_id = ?").get(jobId);
}

export const url = import.meta.url;
export function setup(db: Database) {
  return {
    created(row: ComputeJobRecord): void {
      db.query(`INSERT INTO compute_hosted_jobs (job_id, principal_id, session_id, turn_id, tool_use_id, instance, instance_config, run_id, created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(
        row.job_id,
        row.principal_id,
        row.session_id,
        row.turn_id,
        row.tool_use_id,
        row.instance,
        row.instance_config,
        row.run_id,
        row.created_at,
      );
    },
    observed(jobId: string, key: string): void {
      db.transaction(() => {
        db.query(
          "UPDATE compute_hosted_jobs SET observed = ? WHERE job_id = ? AND settled_at IS NULL",
        ).run(key, jobId);
        if (
          !db
            .query(
              "SELECT 1 FROM compute_hosted_jobs WHERE job_id = ? AND observed = ? AND settled_at IS NULL",
            )
            .get(jobId, key)
        )
          throw new ComputeVerificationError("Missing or inconsistent compute observation");
      }).immediate();
    },
    /** First failure of an outage only, even after restart. Never mark an already settled job. */
    recordFailure(
      jobId: string,
      site: string,
      at: number,
      errorClass: string,
      errorCode: string | null,
    ): boolean {
      return db
        .transaction(() => {
          const inserted =
            db
              .query(`INSERT INTO compute_settlement_failures(job_id, site, failed_at, error_class, error_code)
          SELECT job_id, ?, ?, ?, ? FROM compute_pending_settlements WHERE job_id = ?
          ON CONFLICT DO NOTHING RETURNING job_id`)
              .all(site, at, errorClass, errorCode, jobId).length > 0;
          // A suppressed diagnostic must not turn off retries of the diagnostic itself.
          if (
            db
              .query(`SELECT 1 FROM compute_pending_settlements j
          LEFT JOIN compute_settlement_failures f ON f.job_id = j.job_id AND f.resolved_at IS NULL
          WHERE j.job_id = ? AND f.job_id IS NULL`)
              .get(jobId)
          )
            throw new ComputeVerificationError("Missing compute settlement diagnostic");
          return inserted;
        })
        .immediate();
    },
    /**
     * End an outage after a visit proved the job healthy. The cause and the
     * stuck flag clear together or not at all. False when another call moved
     * the job since that visit observed it: the visit no longer describes it.
     * `uncertain` is the reason an uncertain job still needs its owner.
     */
    recovered(
      jobId: string,
      runId: string,
      key: string,
      uncertain: string | null,
      at: number,
    ): boolean {
      return db
        .transaction(() => {
          if (
            !db
              .query(
                "SELECT 1 FROM compute_hosted_jobs WHERE job_id = ? AND observed = ? AND settled_at IS NULL",
              )
              .get(jobId, key)
          )
            return false;
          db.query(
            "UPDATE compute_settlement_failures SET resolved_at = ? WHERE job_id = ? AND resolved_at IS NULL",
          ).run(at, jobId);
          // A completed or interrupted span is immutable, and a pruned one is gone.
          const store = createActivityStore(db);
          const attrs = {
            "brain.compute.stuck": uncertain !== null,
            "brain.compute.uncertain": uncertain,
          };
          if (store.getSpan(runId)?.outcome === null) store.patchSpan(runId, { attrs });
          const span = store.getSpan(runId);
          if (
            hasOpenFailure(db, jobId) ||
            (span?.outcome === null &&
              Object.entries(attrs).some(([name, value]) => span.attrs[name] !== value))
          )
            throw new ComputeVerificationError("Missing or inconsistent compute recovery");
          return true;
        })
        .immediate();
    },
    /** Return the durable stamp, including when another visit settled first. */
    settled(
      row: ComputeJobRecord & { observed: string | null },
      at: number,
      actualUsd: number | null,
      reservedUsd: number | null,
      activity?: ActivityResult,
    ): number {
      return db
        .transaction(() => {
          // Count only the outer update. Bun 1.4.2 includes trigger writes in run().changes.
          const updated =
            db
              .query(
                "UPDATE compute_hosted_jobs SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL RETURNING job_id",
              )
              .all(at, row.job_id).length > 0;
          db.query("DELETE FROM compute_unfinished_jobs WHERE job_id = ?").run(row.job_id);
          if (activity) verifyActivity(db, row, activity, updated, at);
          // Check the final state in the same transaction so a partial write
          // cannot remove the only retry signal. The job id alone is not proof.
          const saved = db
            .query(`SELECT settled_at FROM compute_hosted_jobs
          WHERE job_id = ? AND run_id = ? AND principal_id = ? AND session_id = ? AND turn_id = ?
            AND tool_use_id IS ? AND instance = ? AND instance_config = ? AND created_at = ? AND observed IS ?
            AND NOT EXISTS (SELECT 1 FROM compute_unfinished_jobs WHERE job_id = compute_hosted_jobs.job_id)`)
            .get(
              row.job_id,
              row.run_id,
              row.principal_id,
              row.session_id,
              row.turn_id,
              row.tool_use_id,
              row.instance,
              row.instance_config,
              row.created_at,
              row.observed,
            ) as { settled_at: number | null } | null;
          const stamp = saved?.settled_at;
          if (
            stamp == null ||
            !Number.isSafeInteger(stamp) ||
            stamp < 0 ||
            (updated && stamp !== at)
          )
            throw new ComputeVerificationError("Missing or inconsistent hosted compute settlement");
          requireSettledReservation(db, row.job_id, actualUsd, reservedUsd);
          return stamp;
        })
        .immediate();
    },
    /**
     * Remember a job without a hosted row until its settlement commits. Its
     * ledger can commit first, and that alone must not end the retries.
     */
    unfinished(jobId: string): void {
      db.query("INSERT INTO compute_unfinished_jobs(job_id) VALUES (?) ON CONFLICT DO NOTHING").run(
        jobId,
      );
      if (!db.query("SELECT 1 FROM compute_unfinished_jobs WHERE job_id = ?").get(jobId))
        throw new ComputeVerificationError("Missing unfinished compute job");
    },
    /** Keep the owner's decision for a job still in recovery. False when it no longer is. */
    acceptLoss(jobId: string, at: number): boolean {
      return db
        .transaction(() => {
          if (!hasPendingSettlement(db, jobId) || !hasOpenFailure(db, jobId)) return false;
          db.query(
            "INSERT INTO compute_accepted_losses(job_id, accepted_at) VALUES (?,?) ON CONFLICT DO NOTHING",
          ).run(jobId, at);
          if (!hasAcceptedLoss(db, jobId))
            throw new ComputeVerificationError("Missing accepted compute loss");
          return true;
        })
        .immediate();
    },
    /** The record came back, so the acceptance of its loss no longer describes the job. */
    withdrawLoss(jobId: string): void {
      db.query("DELETE FROM compute_accepted_losses WHERE job_id = ?").run(jobId);
      if (hasAcceptedLoss(db, jobId))
        throw new ComputeVerificationError("Accepted compute loss was not withdrawn");
    },
    /**
     * Finish a job that has no hosted row, from its verified terminal record
     * or the owner's acceptance. `row` is the identity its Activity run was
     * checked against, or null when no run exists. A row that appears
     * meanwhile owns the settlement instead.
     */
    settledUnbound(
      jobId: string,
      row: ComputeJobRecord | null,
      at: number,
      actualUsd: number | null,
      reservedUsd: number | null,
      activity?: ActivityResult,
    ): number {
      return db
        .transaction(() => {
          db.query("DELETE FROM compute_unfinished_jobs WHERE job_id = ?").run(jobId);
          if (row && activity) verifyActivity(db, row, activity, true, at);
          requireSettledReservation(db, jobId, actualUsd, reservedUsd);
          if (
            db.query("SELECT 1 FROM compute_hosted_jobs WHERE job_id = ?").get(jobId) ||
            hasPendingSettlement(db, jobId)
          )
            throw new ComputeVerificationError("Hosted compute job is still pending");
          return at;
        })
        .immediate();
    },
  };
}
