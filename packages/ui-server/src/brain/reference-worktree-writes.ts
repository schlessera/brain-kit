/** Managed worktree database effects; pool and lifetime checks stay with the caller (#2999). */
import type { Database } from "bun:sqlite";
import { codeReceiptTablesExist } from "../db/journal-database.js";

/** A removed worktree's record is kept this long after it was released or expired. */
export const REFERENCE_WORKTREE_RECORD_MS = 30 * 24 * 60 * 60 * 1000;
/** Records one reconciliation deletes at most, so a turn's end stays short. */
const FORGET_BATCH = 100;

/**
 * Terminal worktrees whose every durable reference is settled since before the
 * first parameter (docs/decisions/worktree-record-retention.md). An expired row
 * stores no time of expiry; its removal, which finishes later, stands in. A
 * receipt that cannot be read counts as unsettled.
 */
const settledWorktrees = (db: Database) => `FROM reference_worktrees AS w
  WHERE w.state IN ('released', 'expired') AND w.holder IS NULL AND w.baseline IS NULL
    AND EXISTS (SELECT 1 FROM reference_worktree_cleanups c WHERE c.worktree_id = w.id AND c.state = 'reclaimed'
      AND CASE w.state WHEN 'released' THEN w.released_at ELSE c.finished_at END <= ?1)
    AND NOT EXISTS (SELECT 1 FROM reference_worktree_checkpoints k WHERE k.worktree_id = w.id)
    AND NOT EXISTS (SELECT 1 FROM reference_worktree_findings f WHERE f.worktree_id = w.id AND f.state <> 'resolved')
${
  codeReceiptTablesExist(db)
    ? `    AND NOT EXISTS (SELECT 1 FROM turn_journal_code_receipts r WHERE r.checkout = 'reference-worktree://' || w.id || '/'
      AND CASE WHEN json_valid(r.receipt) THEN json_extract(r.receipt, '$.state') = 'recording' ELSE 1 END)
    AND NOT EXISTS (SELECT 1 FROM turn_journal_code_reverts r WHERE r.checkout = 'reference-worktree://' || w.id || '/'
      AND r.state = 'applying')`
    : ""
}`;

export const settledWorktreeIds = (db: Database, before: number): string[] =>
  (
    db.query(`SELECT w.id ${settledWorktrees(db)} LIMIT ${FORGET_BATCH}`).all(before) as {
      id: string;
    }[]
  ).map((row) => row.id);

export function worktreeWrites(db: Database) {
  return {
    recordCheckpoint(
      id: string,
      worktreeId: string,
      pid: number,
      start: string,
      boot: string,
      pidNamespace: string,
      at: number,
    ) {
      db.query(`INSERT OR IGNORE INTO reference_worktree_checkpoints (id, worktree_id, owner_pid, owner_start, owner_boot, owner_pid_namespace, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, worktreeId, pid, start, boot, pidNamespace, at);
    },
    forgetCheckpoint(id: string) {
      db.query("DELETE FROM reference_worktree_checkpoints WHERE id = ?").run(id);
    },
    assess(facts: string, id: string) {
      db.query("UPDATE reference_worktrees SET cleanup = ? WHERE id = ?").run(facts, id);
    },
    startRemoval(id: string, trigger: string, premise: string, at: number) {
      db.query(`INSERT INTO reference_worktree_cleanups (worktree_id, trigger, state, premise, started_at) VALUES (?, ?, 'started', ?, ?)
      ON CONFLICT (worktree_id) DO UPDATE SET trigger = excluded.trigger, state = 'started', premise = excluded.premise, started_at = excluded.started_at, finished_at = NULL, error = NULL`).run(
        id,
        trigger,
        premise,
        at,
      );
    },
    failRemoval(at: number, reason: string, id: string) {
      db.query(
        "UPDATE reference_worktree_cleanups SET state = 'failed', finished_at = ?, error = ? WHERE worktree_id = ?",
      ).run(at, reason, id);
    },
    finishRemoval(state: string, at: number, id: string) {
      db.query(
        "UPDATE reference_worktree_cleanups SET state = ?, finished_at = ? WHERE worktree_id = ?",
      ).run(state, at, id);
    },
    interruptRemoval(at: number, reason: string, id: string) {
      db.query(
        "UPDATE reference_worktree_cleanups SET state = 'interrupted', finished_at = ?, error = ? WHERE worktree_id = ? AND state = 'started'",
      ).run(at, reason, id);
    },
    observeDeletion(at: number, id: string) {
      db.query(
        "UPDATE reference_worktree_cleanups SET state = 'deleted', finished_at = ? WHERE worktree_id = ? AND state = 'started'",
      ).run(at, id);
    },
    forgetBaseline(id: string, checkpoint: string) {
      db.query("DELETE FROM reference_worktree_checkpoints WHERE id = ?").run(checkpoint);
      db.query("UPDATE reference_worktrees SET baseline = NULL WHERE id = ? AND baseline = ?").run(
        id,
        checkpoint,
      );
    },
    observeReclamation(id: string) {
      db.query(
        "UPDATE reference_worktree_cleanups SET state = 'reclaimed' WHERE worktree_id = ? AND state = 'deleted'",
      ).run(id);
    },
    /** Delete a settled worktree's record and its cleanup receipt; every condition is read again here. */
    forgetSettled(id: string, before: number) {
      db.transaction(() => {
        const settled = db.query(`SELECT 1 ${settledWorktrees(db)} AND w.id = ?2`).get(before, id);
        if (!settled) return;
        db.query("DELETE FROM reference_worktrees WHERE id = ?").run(id);
        db.query("DELETE FROM reference_worktree_cleanups WHERE worktree_id = ?").run(id);
      }).immediate();
    },
    recoverHolder(id: string, holder: string | null) {
      db.query("UPDATE reference_worktrees SET holder = NULL WHERE id = ? AND holder = ?").run(
        id,
        holder,
      );
    },
    allocate(
      id: string,
      principalId: string,
      domain: string,
      repository: string,
      revision: string,
      commit: string,
      sourceRoot: string,
      allowance: number,
      at: number,
      accessedAt: number,
      repositoryUrl?: string,
    ) {
      db.query(`INSERT INTO reference_worktrees (id, principal_id, domain, repository, revision, base_commit, source_root, baseline, allowance, state, created_at, accessed_at, repository_url)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 'creating', ?, ?, ?)`).run(
        id,
        principalId,
        domain,
        repository,
        revision,
        commit,
        sourceRoot,
        allowance,
        at,
        accessedAt,
        repositoryUrl ?? null,
      );
    },
    recordRoot(uuid: string | null, id: string) {
      db.query("UPDATE reference_worktrees SET root_uuid = ? WHERE id = ?").run(uuid, id);
    },
    recordBaseline(baseline: string, id: string) {
      db.query("UPDATE reference_worktrees SET baseline = ? WHERE id = ?").run(baseline, id);
    },
    activate(at: number, id: string) {
      db.query("UPDATE reference_worktrees SET state = 'active', accessed_at = ? WHERE id = ?").run(
        at,
        id,
      );
    },
    discard(id: string, activating = false) {
      db.query(
        "DELETE FROM reference_worktrees WHERE id = ? AND (state = 'creating' OR (? AND state = 'active' AND holder IS NULL))",
      ).run(id, activating);
    },
    openGeneration(
      id: string,
      principalId: string,
      turnId: string,
      profile: string,
      path: string,
      pid: number,
      start: string,
      boot: string,
      pidNamespace: string,
      at: number,
    ) {
      db.query(`INSERT INTO reference_worktree_generations (id, principal_id, turn_id, profile, path, owner_pid, owner_start, owner_boot, owner_pid_namespace, opened_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id,
        principalId,
        turnId,
        profile,
        path,
        pid,
        start,
        boot,
        pidNamespace,
        at,
      );
    },
    grant(generation: string, at: number, id: string) {
      db.query(
        "UPDATE reference_worktrees SET holder = ?, accessed_at = ?, state = 'active', cleanup = NULL WHERE id = ?",
      ).run(generation, at, id);
    },
    renew(at: number, id: string) {
      db.query("UPDATE reference_worktrees SET accessed_at = ? WHERE id = ?").run(at, id);
    },
    release(at: number, id: string) {
      db.query(
        "UPDATE reference_worktrees SET state = 'released', released_at = ? WHERE id = ?",
      ).run(at, id);
    },
    expire(id: string) {
      db.query(
        "UPDATE reference_worktrees SET state = 'expired' WHERE id = ? AND state = 'active'",
      ).run(id);
    },
    adoptRoot(uuid: string, id: string) {
      db.query(
        "UPDATE reference_worktrees SET root_uuid = ? WHERE id = ? AND root_uuid IS NULL",
      ).run(uuid, id);
    },
    closeGeneration(id: string, at: number) {
      db.transaction(() => {
        db.query("UPDATE reference_worktrees SET holder = NULL WHERE holder = ?").run(id);
        db.query(
          "UPDATE reference_worktree_generations SET closed_at = ? WHERE id = ? AND closed_at IS NULL",
        ).run(at, id);
      }).immediate();
    },
  };
}
