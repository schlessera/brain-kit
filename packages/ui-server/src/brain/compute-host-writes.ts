/**
 * The compute host's `compute_hosted_jobs` writes, on the shared FULL write
 * connection (#5262): the record of a job core admitted, the last state a
 * visit observed, and the one settlement. Without a writer they run inline,
 * in the same order.
 */
import type { Database } from "bun:sqlite";
import { createActivityStore, type SpanOutcome } from "../activity/store.js";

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
  if (!settled) throw new Error("Missing or inconsistent compute reservation settlement");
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
          throw new Error("Missing or inconsistent compute observation");
      }).immediate();
    },
    /** First failure only, even after restart. Never mark an already settled job. */
    recordFailure(jobId: string, site: string, at: number): boolean {
      return db
        .transaction(() => {
          const inserted =
            db
              .query(`INSERT INTO compute_settlement_failures(job_id, site, failed_at)
          SELECT job_id, ?, ? FROM compute_hosted_jobs WHERE job_id = ? AND settled_at IS NULL
          ON CONFLICT(job_id) DO NOTHING RETURNING job_id`)
              .all(site, at, jobId).length > 0;
          // A suppressed diagnostic must not turn off retries of the diagnostic itself.
          if (
            db
              .query(`SELECT 1 FROM compute_hosted_jobs j
          LEFT JOIN compute_settlement_failures f ON f.job_id = j.job_id
          WHERE j.job_id = ? AND j.settled_at IS NULL AND f.job_id IS NULL`)
              .get(jobId)
          )
            throw new Error("Missing compute settlement diagnostic");
          return inserted;
        })
        .immediate();
    },
    /** Return the durable stamp, including when another visit settled first. */
    settled(
      row: ComputeJobRecord,
      at: number,
      actualUsd: number | null,
      reservedUsd: number | null,
      interrupted?: { outcome: SpanOutcome; state: string | null; cleanup: string | null },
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
          // A sweep's historical outcome is immutable. Append the actual job
          // result exactly once, in the same commit as the retry marker.
          if (interrupted) {
            if (updated)
              createActivityStore(db).appendEvent(
                row.run_id,
                "compute_settlement",
                { ...interrupted, actualUsd },
                at,
              );
            if (
              !db
                .query(`SELECT 1 FROM activity_events
              WHERE span_id = ? AND event_type = 'compute_settlement'`)
                .get(row.run_id)
            )
              throw new Error("Missing compute settlement event");
          }
          // Check the final state in the same transaction so a partial write
          // cannot remove the only retry signal. The job id alone is not proof.
          const saved = db
            .query(`SELECT settled_at FROM compute_hosted_jobs
          WHERE job_id = ? AND run_id = ? AND principal_id = ? AND session_id = ? AND turn_id = ?
            AND tool_use_id IS ? AND instance = ? AND instance_config = ? AND created_at = ?`)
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
            ) as { settled_at: number | null } | null;
          const stamp = saved?.settled_at;
          if (
            stamp == null ||
            !Number.isSafeInteger(stamp) ||
            stamp < 0 ||
            (updated && stamp !== at)
          )
            throw new Error("Missing or inconsistent hosted compute settlement");
          requireSettledReservation(db, row.job_id, actualUsd, reservedUsd);
          return stamp;
        })
        .immediate();
    },
  };
}
