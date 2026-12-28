import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../db.js";
import { ensureCacheDir, requireCacheDir } from "../indexer/caches.js";
import {
  checkpointBlob,
  checkpointAt,
  MTIME_FILE,
  parseCheckpoint,
  unionOperations,
  validatedOperations,
} from "../mtime-checkpoint.js";
import { mergeOperations, readOperations, type MtimeOperation } from "../mtime-operations.js";
import { inCanonicalDir, writeFileSafely } from "../safe-path.js";
import { applyCommitPlan } from "./commit.js";
import { git, refExists } from "./git.js";

export interface CheckpointReport {
  operations: number;
  boundary: "none" | "local" | "remote";
}

function encode(operations: MtimeOperation[]): string {
  return JSON.stringify({ version: 1, operations }) + "\n";
}

function workingFile(root: string): string | null {
  requireCacheDir(root);
  const path = join(root, MTIME_FILE);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile()) throw new Error(`${MTIME_FILE} must be a regular file`);
  const bytes = readFileSync(path);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`Invalid UTF-8 in ${MTIME_FILE}`);
  }
}

function stagedFile(root: string): string | null {
  const index = git(root, ["ls-files", "-s", "--", MTIME_FILE]);
  if (index.code !== 0) throw new Error(`Cannot read index for ${MTIME_FILE}`);
  if (!index.stdout) return null;
  const entry = /^100(?:644|755) ([a-f0-9]+) 0\s/.exec(index.stdout);
  if (!entry) throw new Error(`Invalid staged ${MTIME_FILE}`);
  return checkpointBlob(root, entry[1]!);
}

function committed(root: string, revision: string): MtimeOperation[] {
  const text = checkpointAt(root, revision);
  return text === null ? [] : parseCheckpoint(text);
}

/** Take the single SQLite snapshot before any commit (including conclusion
 * of an interrupted merge). HEAD may be the only copy on an unindexed clone. */
export function captureOperations(root: string, report?: CheckpointReport): MtimeOperation[] {
  const local = unionOperations(committed(root, "HEAD"));
  const path = indexDbPath(root);
  let snapshot = local;
  if (existsSync(path)) {
    const db = openDatabase(path, { readonly: true });
    try {
      snapshot = unionOperations(local, validatedOperations(readOperations(db)));
    } finally {
      db.close();
    }
  }
  if (report) {
    report.operations = snapshot.length;
    report.boundary = snapshot.length && snapshot.length === local.length ? "local" : "none";
  }
  return snapshot;
}

export interface PullCheckpoint {
  snapshot: MtimeOperation[];
  report: CheckpointReport;
}

/** Validate the fetched history before Git moves any local commit. A pull
 * may stop for unrelated conflicts, so report what the fetch has proved now. */
export function checkIncoming(root: string, run?: PullCheckpoint): MtimeOperation[] {
  const remote = unionOperations(committed(root, "origin/main"));
  if (!run) return unionOperations(captureOperations(root), remote);
  const local = unionOperations(committed(root, "HEAD"));
  const attempted = unionOperations(local, run.snapshot);
  const combined = unionOperations(attempted, remote);
  run.report.operations = attempted.length;
  run.report.boundary =
    combined.length === remote.length
      ? "remote"
      : attempted.length === local.length
        ? "local"
        : "none";
  return combined;
}

/** A file deletion or a replay can look clean to Git while dropping known
 * operations. Treat that semantic conflict as a merge, holding HEAD at the
 * last good commit until the union and the incoming files commit together. */
export function needsCheckpointMerge(root: string, localAhead: number): boolean {
  const head = checkpointAt(root, "HEAD");
  const remote = checkpointAt(root, "origin/main");
  if (head === remote) return false;
  const localOps = unionOperations(head === null ? [] : parseCheckpoint(head));
  const incoming = unionOperations(remote === null ? [] : parseCheckpoint(remote));
  const all = unionOperations(localOps, incoming);
  if (!localAhead) return all.length !== incoming.length;
  const base = git(root, ["merge-base", "HEAD", "origin/main"]);
  if (base.code !== 0) throw new Error(`Cannot find merge base for ${MTIME_FILE}`);
  const common = checkpointAt(root, base.stdout);
  // A one-sided append is safe to rebase as usual.
  if (common === head) return all.length !== incoming.length;
  // A rebase may drop a merge commit's own resolution. Hold on to both
  // parents when only the local history carries some of the operations.
  return true;
}

function parentOperations(root: string, parents: string[]): MtimeOperation[] {
  return unionOperations(
    committed(root, "HEAD"),
    ...parents.map((parent) => committed(root, parent)),
  );
}

/** The incoming diff can omit the checkpoint when only the local history
 * dropped a record. On retry recognize exactly the complete parent union,
 * even if interrupted immediately after git add. */
export function stagedParentUnion(root: string, parents: string[]): boolean {
  try {
    const union = parentOperations(root, parents);
    return union.length > 0 && stagedFile(root) === encode(union);
  } catch {
    return false;
  }
}

/** Called only for a sync-owned merge. Recover the union from its actual
 * parents even when the process stopped before resolving the checkpoint,
 * or the owner staged a resolution for a different conflicting file. */
export function stageCheckpointUnion(
  root: string,
  parents: string[],
  snapshot?: MtimeOperation[],
): void {
  const staged = stagedFile(root);
  const union = unionOperations(
    parentOperations(root, parents),
    staged === null ? [] : parseCheckpoint(staged),
  );
  if (!union.length) return;
  // A prior run or manual resolution may have staged a record that
  // conflicts with a pending local operation. Validate before committing,
  // without publishing uncommitted database writes in a standalone pull.
  unionOperations(union, snapshot ?? captureOperations(root));
  const bytes = encode(union);
  if (staged === bytes) return;
  const working = workingFile(root);
  if (working !== staged && working !== bytes)
    throw new Error(`Cannot replace unstaged changes to ${MTIME_FILE}`);
  stageCheckpoint(root, bytes);
}

function stageCheckpoint(root: string, bytes: string): void {
  ensureCacheDir(root);
  writeFileSafely(inCanonicalDir(join(root, MTIME_FILE)), bytes);
  const added = git(root, ["add", "--", MTIME_FILE]);
  if (added.code !== 0 || stagedFile(root) !== bytes)
    throw new Error(`Cannot stage ${MTIME_FILE}: ${added.stderr}`);
}

/** Also cover an already-ahead clone whose own commit omitted records.
 * Only committed inputs participate in a standalone pull. Pending SQLite
 * operations belong to the next sync, and remain untouched on import. */
export function importPulledOperations(root: string, before: string): void {
  const head = unionOperations(committed(root, "HEAD"));
  const operations = unionOperations(committed(root, before), head, committed(root, "origin/main"));
  if (!operations.length) return;
  if (operations.length !== head.length) {
    if (workingFile(root) !== checkpointAt(root, "HEAD"))
      throw new Error(`Cannot replace local changes to ${MTIME_FILE}`);
    commitCheckpoint(root, operations, { operations: 0, boundary: "none" }, true);
  }
  const path = indexDbPath(root);
  if (!existsSync(path)) return;
  const db = openDatabase(path);
  try {
    mergeOperations(db, operations);
  } finally {
    db.close();
  }
}

/** Use index stages, including the base in a delete/modify conflict. */
export function resolveCheckpoint(root: string, unmerged: string[], resuming = false): boolean {
  if (!unmerged.includes(MTIME_FILE)) return false;
  const list = git(root, ["ls-files", "-u", "--", MTIME_FILE]);
  if (list.code !== 0 || !list.stdout) throw new Error(`Cannot read stages for ${MTIME_FILE}`);
  const sides = list.stdout.split("\n").map((line) => {
    const blob = /^100(?:644|755) ([a-f0-9]+) [123]\s/.exec(line);
    if (!blob) throw new Error(`Invalid stage for ${MTIME_FILE}`);
    return parseCheckpoint(checkpointBlob(root, blob[1]!));
  });
  const bytes = encode(unionOperations(...sides));
  if (resuming) {
    // Only the conflict generated by Git or our interrupted write may be
    // replaced. An edited resolution is the owner's to finish and stage.
    const working = workingFile(root);
    if (
      working !== bytes &&
      (!refExists(root, "AUTO_MERGE") || working !== checkpointAt(root, "AUTO_MERGE"))
    )
      throw new Error(`Cannot replace unstaged changes to ${MTIME_FILE}`);
  }
  stageCheckpoint(root, bytes);
  return true;
}

/** Carry the same snapshot through every integration. A fast-forward or
 * clean Git merge can omit operations just as a conflicted merge can. */
export function commitCheckpoint(
  root: string,
  snapshot: MtimeOperation[],
  report: CheckpointReport,
  fetched: boolean,
): MtimeOperation[] {
  const head = checkpointAt(root, "HEAD");
  const old = workingFile(root);
  // A local commit may have removed the file before this device built an
  // index. Even a clean pull can leave HEAD missing the remote's tombstones.
  const remote = fetched ? checkpointAt(root, "origin/main") : null;
  const local = head === null ? [] : unionOperations(parseCheckpoint(head));
  const upstream =
    remote === null ? [] : remote === head ? local : unionOperations(parseCheckpoint(remote));
  const operations = unionOperations(
    snapshot,
    local,
    upstream,
    old === null || old === head ? [] : parseCheckpoint(old),
  );

  const bytes = encode(operations);
  report.operations = operations.length;
  // Coverage is by immutable operation ID. A peer can have the entire set
  // even if its serialization still needs canonicalizing.
  report.boundary = head !== null && local.length === operations.length ? "local" : "none";
  if (remote !== null && upstream.length === operations.length) report.boundary = "remote";
  const diff = git(root, ["diff", "--cached", "--quiet", "--", MTIME_FILE]);
  // git add may have finished just before an interrupted first commit.
  // Never substitute working bytes for a different staged version.
  if (
    diff.code !== 0 &&
    (diff.code !== 1 || stagedFile(root) !== bytes || old !== bytes || head === bytes)
  )
    throw new Error(`Cannot replace a separately staged ${MTIME_FILE}`);
  if (!operations.length && head === null && old === null) return operations;
  if (head === bytes && old === bytes) return operations;
  ensureCacheDir(root);
  const path = inCanonicalDir(join(root, MTIME_FILE));
  if (old !== bytes) writeFileSafely(path, bytes);
  if (head === bytes) return operations;
  const [result] = applyCommitPlan(
    root,
    {
      commits: [
        {
          domains: ["hygiene"],
          files: [{ path: MTIME_FILE, status: head === null ? "A" : "M" }],
          subject: "Checkpoint mechanical-edit acknowledgements",
          body: "",
        },
      ],
    },
    new Set([MTIME_FILE]),
  );
  if ("error" in result) {
    // Restore only the export we wrote. Never overwrite another writer.
    if (old !== bytes && workingFile(root) === bytes) {
      if (old === null) rmSync(path);
      else writeFileSafely(path, old);
    }
    throw new Error(`Checkpoint commit failed: ${result.error}`);
  }
  if (checkpointAt(root, "HEAD") !== bytes) throw new Error(`Commit did not persist ${MTIME_FILE}`);
  if (report.boundary !== "remote") report.boundary = "local";
  return operations;
}
