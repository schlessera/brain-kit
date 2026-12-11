/**
 * Fences on the writers of governance rows (#5604 review F1), held per write connection. A writer that a purge
 * empties behind, the Google tools host's `google_call` audit, names each row it records with its generation: the
 * writer and the fence epoch the work behind the row was admitted in. The purge raises the writer's fence to the
 * epoch it purged in, in the same procedure as its deletion, and from then on the governance `record` procedure
 * refuses every row of an earlier epoch in the procedure that would insert it. A line still on its way when its
 * store was emptied is dropped, never written behind the purge, however long it took.
 *
 * In memory on purpose: a generation names work this process admitted, so no row of an earlier one outlives a
 * restart. The write worker runs one procedure at a time, so nothing runs between a check and its insert, nor between
 * a fence and its deletion. One entry per writer and connection.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";

/** The work a governance row came from: its writer, and the fence epoch that work was admitted in. */
export interface GovernanceWriterGeneration {
  /** The writer's own opaque id. */
  writer: string;
  epoch: number;
}

const generation = z.strictObject({
  writer: z.string().min(1).max(200),
  epoch: z.number().int().nonnegative(),
});
const fences = new WeakMap<Database, Map<string, number>>();

/** Raises the writer's fence on this write connection to `fence.epoch`; it is never lowered. */
export function raiseWriterFence(db: Database, fence: GovernanceWriterGeneration): void {
  const { writer, epoch } = generation.parse(fence);
  let raised = fences.get(db);
  if (!raised) fences.set(db, (raised = new Map()));
  raised.set(writer, Math.max(raised.get(writer) ?? 0, epoch));
}

/** Whether a purge fenced this generation: its writer's fence stands past the epoch its work was admitted in. */
export function writerFenced(db: Database, row: GovernanceWriterGeneration): boolean {
  const { writer, epoch } = generation.parse(row);
  return epoch < (fences.get(db)?.get(writer) ?? 0);
}
