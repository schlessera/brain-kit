/** Status settling for the reference pool proof only; product release is allowed to retain unknown work. */
import { expect } from "bun:test";
import { existsSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type {
  NativePoolRecord,
  NativePoolStatus,
} from "../../packages/host-runtime/src/server/native-brain-manager-protocol.js";
import {
  referenceWorktreeDependents,
  type createReferenceWorktrees,
  type ReferenceWorktree,
  type ReferenceWorktreeRow,
} from "../../packages/ui-server/src/brain/reference-worktrees.js";

export const CHANGING_POOL =
  "Reference pool allocation changed between consistent reads; retry once writers settle.";
const identity = ({
  id,
  purpose,
  from,
  allowanceBytes,
  root,
  path,
  view,
  access,
}: NativePoolRecord) => ({ id, purpose, from, allowanceBytes, root, path, view, access });
const ownership = ({
  id,
  principal_id,
  domain,
  repository,
  revision,
  base_commit,
  source_root,
  baseline,
  allowance,
  root_uuid,
}: ReferenceWorktreeRow) => ({
  id,
  principal_id,
  domain,
  repository,
  revision,
  base_commit,
  source_root,
  baseline,
  allowance,
  root_uuid,
});

/**
 * Case 17's status read after a restart (#4047): the initial read plus at most
 * three more, only while the pool reports exactly the transient `changing`
 * refusal. Any other refusal, and `changing` on the last read, fails `label`.
 */
export async function expectSettledPool(
  status: () => Promise<Pick<NativePoolStatus, "refusal">>,
  note: (kind: string, facts: Record<string, unknown>) => void,
  label: string,
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const { refusal } = await status();
    note("pool-status-assessed", { label, attempt, refusal });
    if (attempt < 3 && refusal?.code === "changing" && refusal.message === CHANGING_POOL) continue;
    expect(refusal, label).toBeNull();
    return;
  }
}

export type FinalPoolSample = Pick<
  NativePoolStatus,
  "fsid" | "qualified" | "refusal" | "counts" | "identities"
> & {
  accounting: Pick<
    NonNullable<NativePoolStatus["accounting"]>,
    "chargedBytes" | "pendingBytes"
  > | null;
};

/** Global space can still be charged after every root is reclaimed. Only repeat the measurement. */
export async function expectPoolReclaimed(
  fsid: string,
  baseline: number,
  measure: () => Promise<FinalPoolSample>,
  note: (kind: string, facts: Record<string, unknown>) => void,
  pause: (ms: number) => Promise<void> = Bun.sleep,
): Promise<void> {
  const limit = 4 * 1024 ** 2;
  const start = performance.now();
  let firstDelta: number | undefined;
  for (let attempt = 1; ; attempt++) {
    const status = await measure();
    const { accounting, counts } = status;
    const charge = accounting?.chargedBytes;
    const delta = charge === undefined ? null : charge - baseline;
    note("final-observation", { attempt, elapsedMs: performance.now() - start, delta, status });
    expect(status.refusal, "REFERENCE_POOL_QUALIFIED_DURING_CASE").toBeNull();
    expect(status.qualified, "REFERENCE_POOL_FINAL_QUALIFIED").toBe(true);
    expect(status.fsid, "REFERENCE_POOL_FINAL_IDENTITY").toBe(fsid);
    if (delta === null || !Number.isSafeInteger(charge))
      throw Error("REFERENCE_POOL_FINAL_ACCOUNTING");
    expect(accounting?.pendingBytes, "REFERENCE_POOL_FINAL_NO_PENDING").toBe(0);
    expect(counts, "REFERENCE_POOL_FINAL_ROOTS").toEqual({
      reserved: 0,
      writable: 0,
      sealed: 0,
      deleting: 0,
      deleted: 0,
      reclaimed: status.identities,
    });
    firstDelta ??= delta;
    if (delta > limit && attempt <= 20) {
      await pause(250);
      continue;
    }
    note("final", {
      baseline,
      final: charge,
      counts,
      attempts: attempt,
      firstDelta,
    });
    expect(Math.abs(delta), "REFERENCE_POOL_ALL_RECLAIMED").toBeLessThanOrEqual(limit);
    return;
  }
}

/** No clock/observation barrier: each explicit same-ID assessment must establish its own evidence. */
export async function settledWorktreeRelease(
  input: {
    db: Database;
    worktrees: ReturnType<typeof createReferenceWorktrees>;
    records: () => Promise<NativePoolRecord[]>;
    note: (kind: string, facts: Record<string, unknown>) => void;
  },
  before: { record: NativePoolRecord; row: ReferenceWorktreeRow },
  cleanup: ReferenceWorktree["cleanup"],
  label: string,
): Promise<ReferenceWorktree["cleanup"]> {
  const { db, worktrees, records, note } = input,
    id = before.record.id;
  note("worktree-release-assessed", { id, label, cleanup });
  // managed-worktrees.md#cleanup-eligibility-facts and reference-pool-accounting.md#consistent-observation.
  for (let attempt = 0; cleanup?.work === "unknown"; attempt++) {
    note("worktree-release-deferred", { id, label, attempt, cleanup });
    expect(cleanup, `${label}_DEFERRED_TRUTHFULLY`).toMatchObject({
      reason: "released",
      owner: "none",
      work: "unknown",
      changedPaths: null,
      unverifiedPaths: null,
      sample: [],
      digest: null,
      eligible: false,
      error: CHANGING_POOL,
    });
    const all = await records(),
      record = all.find((value) => value.id === id),
      entry = worktrees.inventory().find((value) => value.row.id === id);
    expect(
      {
        state: record?.state,
        present: record?.path ? existsSync(record.path) : false,
        receipt: entry?.cleanup,
        assessments: db
          .query("SELECT count(*) AS n FROM reference_worktree_checkpoints WHERE worktree_id = ?")
          .get(id),
        sourceHeld: referenceWorktreeDependents(db, before.row.source_root),
        sourceState: all.find((value) => value.id === before.row.source_root)?.state,
      },
      `${label}_DEFERRED_RETAINED`,
    ).toEqual({
      state: "writable",
      present: true,
      receipt: null,
      assessments: { n: 0 },
      sourceHeld: true,
      sourceState: "sealed",
    });
    expect(record && identity(record), `${label}_DEFERRED_IDENTITY`).toEqual(
      identity(before.record),
    );
    expect(entry && ownership(entry.row), `${label}_DEFERRED_OWNERSHIP`).toEqual(
      ownership(before.row),
    );
    // Initial release plus at most three operations. Exhaustion still leaves the original worktree kept and charged.
    expect(attempt, `${label}_REASSESS_BOUND`).toBeLessThan(3);
    await worktrees.reassess(id, { remove: false });
    cleanup = worktrees.inventory().find((value) => value.row.id === id)!.view.cleanup;
    note("worktree-release-reassessed", { id, label, attempt: attempt + 1, cleanup });
  }
  return cleanup;
}
