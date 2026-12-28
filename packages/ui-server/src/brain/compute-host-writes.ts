/**
 * The compute host's `compute_hosted_jobs` writes, on the shared FULL write
 * connection (#5262): the record of a job core admitted, the last state a
 * visit observed, and the one settlement. Each is the statement that ran on
 * the app connection before; without a writer they run inline, in the same
 * order.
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
      db.query("UPDATE compute_hosted_jobs SET observed = ? WHERE job_id = ?").run(key, jobId);
    },
    /** Marks the job settled once; false when another path already did. */
    settled(jobId: string, at: number): boolean {
      return (
        db
          .query(
            "UPDATE compute_hosted_jobs SET settled_at = ? WHERE job_id = ? AND settled_at IS NULL",
          )
          .run(at, jobId).changes > 0
      );
    },
  };
}
