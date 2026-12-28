/**
 * The compute host's `compute_hosted_jobs` writes, on the shared FULL write
 * connection (#5262): the record of a job core admitted, the last state a
 * visit observed, and the one settlement. Without a writer they run inline,
 * in the same order.
 */
import type { Database } from "bun:sqlite";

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
export function requireSettledReservation(db: Database, jobId: string, actualUsd: number | null) {
  const settled = db
    .query(`SELECT 1 FROM compute_budget_reservations r
      LEFT JOIN compute_hosted_jobs j ON j.job_id = r.job_id
      WHERE r.job_id = ? AND r.status = 'settled' AND r.actual_usd IS ?
        AND typeof(r.settled_at) = 'integer' AND r.settled_at >= 0
        AND (j.job_id IS NULL OR (j.turn_id = r.turn_id AND j.session_id = r.session_id))`)
    .get(jobId, actualUsd);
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
      db.query(
        "UPDATE compute_hosted_jobs SET observed = ? WHERE job_id = ? AND settled_at IS NULL",
      ).run(key, jobId);
    },
    /** Return the durable stamp, including when another visit settled first. */
    settled(row: ComputeJobRecord, at: number, actualUsd: number | null): number {
      return db
        .transaction(() => {
          const { changes } = db
            .query(
              "UPDATE compute_hosted_jobs SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL",
            )
            .run(at, row.job_id);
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
            (changes && stamp !== at)
          )
            throw new Error("Missing or inconsistent hosted compute settlement");
          requireSettledReservation(db, row.job_id, actualUsd);
          return stamp;
        })
        .immediate();
    },
  };
}
