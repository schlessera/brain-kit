import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { createHash } from "node:crypto";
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
import { git, ORIGIN_MAIN, refExists } from "./git.js";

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

/** Every version of the checkpoint that the commits in `range` wrote. Each
 * parent of a merge is compared, so a merge's own resolution is listed. A
 * deletion is listed as null. */
function versionsIn(root: string, range: string): (string | null)[] {
  const log = git(root, [
    "-c",
    "log.showRoot=true",
    "-c",
    "log.follow=false",
    // `-m` alone follows the owner's format, which can hide a merge's changes.
    "-c",
    "log.diffMerges=separate",
    "log",
    "--no-show-signature",
    "--format=",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--full-history",
    "-m",
    range,
    "--",
    MTIME_FILE,
  ]);
  if (log.code !== 0) throw new Error(`Cannot read the history of ${MTIME_FILE}: ${log.stderr}`);
  const versions = new Set<string | null>();
  for (const line of log.stdout.split("\n")) {
    const entry = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) /.exec(line);
    if (entry) versions.add(entry[1]!.startsWith("100") ? entry[2]! : null);
  }
  return [...versions];
}

/**
 * The operations HEAD, `tips` and the commits between them hold. Comparing
 * the tips alone misses a loss: both can carry the same stale copy of what
 * their common base held, and a merge can be the only commit with a complete
 * union. So the merge bases and every version since them take part.
 *
 * The tips must be valid and agree. An intermediate version that is not, or
 * that contradicts them, was superseded and is left out: it must not block a
 * corrected history forever.
 */
function operationsAcross(root: string, tips: string[]): MtimeOperation[] {
  let known = unionOperations(committed(root, "HEAD"), ...tips.map((tip) => committed(root, tip)));
  if (!refExists(root, "HEAD")) return known;
  for (const tip of tips) known = withHistory(root, known, tip);
  return known;
}

function withHistory(root: string, known: MtimeOperation[], tip: string): MtimeOperation[] {
  const superseded: (() => MtimeOperation[])[] = [];
  const bases = git(root, ["merge-base", "--all", "HEAD", tip]);
  if (bases.code > 1) throw new Error(`Cannot find merge base for ${MTIME_FILE}`);
  for (const id of versionsIn(root, `HEAD...${tip}`))
    if (id) superseded.push(() => parseCheckpoint(checkpointBlob(root, id)));
  for (const base of bases.stdout.split("\n").filter(Boolean))
    superseded.push(() => committed(root, base));
  for (const read of superseded) {
    try {
      known = unionOperations(known, read());
    } catch {
      // Superseded, see `operationsAcross`.
    }
  }
  return known;
}

/** What is committed here and, when `fetched`, on the main just fetched. An
 * older tracking ref still contributes what it can: a bad version there may
 * be corrected by the next fetch. */
function committedOperations(root: string, fetched: boolean): MtimeOperation[] {
  if (fetched) return operationsAcross(root, [ORIGIN_MAIN]);
  const known = operationsAcross(root, []);
  if (!refExists(root, "HEAD") || !refExists(root, ORIGIN_MAIN)) return known;
  const history = withHistory(root, known, ORIGIN_MAIN);
  try {
    return unionOperations(history, committed(root, ORIGIN_MAIN));
  } catch {
    return history;
  }
}

/** Take the single SQLite snapshot before any commit (including conclusion
 * of an interrupted merge). HEAD may be the only copy on an unindexed clone.
 * It holds every local operation, also those `publishable` withholds. */
export function captureOperations(root: string): MtimeOperation[] {
  const local = unionOperations(committed(root, "HEAD"));
  const path = indexDbPath(root);
  if (!existsSync(path)) return local;
  const db = openDatabase(path, { readonly: true });
  try {
    return unionOperations(local, validatedOperations(readOperations(db)));
  } finally {
    db.close();
  }
}

const identity = (op: MtimeOperation) => JSON.stringify([op.path, op.hash]);

/**
 * The operations of `snapshot` that may enter a commit. The index also covers
 * Markdown that Git ignores or has not committed, and a path or a content
 * hash alone can reveal it. So an operation is published only when HEAD
 * tracks that path with that exact content, or `known` already names the
 * pair: a revocation always follows the acceptance it withdraws. The others
 * stay in the local index, and a later sync publishes them once this holds.
 */
function publishable(
  root: string,
  snapshot: MtimeOperation[],
  known: MtimeOperation[],
): MtimeOperation[] {
  const public_ = new Set(known.map(identity));
  if (snapshot.every((op) => public_.has(identity(op)))) return snapshot;
  const tracked = trackedFiles(root);
  return snapshot.filter((op) => {
    const key = identity(op);
    if (public_.has(key)) return true;
    const blob = tracked.get(op.path);
    if (!blob || !holdsContent(root, op, blob)) return false;
    public_.add(key);
    return true;
  });
}

/** The blob of each regular file HEAD tracks. */
function trackedFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  if (!refExists(root, "HEAD")) return files;
  const tree = git(root, ["ls-tree", "-r", "-z", "HEAD"], true);
  if (tree.code !== 0) throw new Error(`Cannot list the files of HEAD: ${tree.stderr}`);
  for (const record of tree.stdout.split("\0")) {
    const entry = /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (entry) files.set(entry[2]!, entry[1]!);
  }
  return files;
}

/** Whether `blob` is the committed form of the content `op` names. */
function holdsContent(root: string, op: MtimeOperation, blob: string): boolean {
  const sha256 = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
  const path = join(root, op.path);
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    const bytes = readFileSync(path);
    if (sha256(bytes) === op.hash) {
      const id = createHash(blob.length === 64 ? "sha256" : "sha1")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
      if (id === blob) return true;
      // Git may store another form of the file, such as other line endings.
      const filtered = git(root, ["hash-object", "--stdin", `--path=${op.path}`], {
        stdin: bytes,
      });
      return filtered.code === 0 && filtered.stdout === blob;
    }
  }
  // Edited since, while HEAD still has the acknowledged content.
  try {
    const stored = git(root, ["cat-file", "blob", blob], { raw: true, strictUtf8: true });
    return stored.code === 0 && sha256(stored.stdout) === op.hash;
  } catch (error) {
    if (error instanceof TypeError) return false; // Not UTF-8: no other proof.
    throw error;
  }
}

/** Describe every operation this sync would publish, and the best commit
 * that alone holds them all. */
export function reportCheckpoint(
  root: string,
  snapshot: MtimeOperation[],
  report: CheckpointReport,
  fetched: boolean,
): void {
  const known = committedOperations(root, fetched);
  const attempted = unionOperations(known, publishable(root, snapshot, known));
  const holdsAll = (revision: string) =>
    unionOperations(committed(root, revision)).length === attempted.length;
  report.operations = attempted.length;
  report.boundary = !attempted.length
    ? "none"
    : fetched && holdsAll(ORIGIN_MAIN)
      ? "remote"
      : holdsAll("HEAD")
        ? "local"
        : "none";
}

/** Why HEAD must not be pushed as it is, or null. A commit made outside sync
 * can drop operations that this clone's history still holds. */
export function droppedOperations(root: string): string | null {
  try {
    const head = unionOperations(committed(root, "HEAD"));
    const missing = committedOperations(root, false).length - head.length;
    return missing > 0
      ? `HEAD lacks ${missing} committed operation(s) of ${MTIME_FILE}; run \`brain sync\` to restore them`
      : null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Validate the fetched history before Git moves any local commit. */
export function checkIncoming(root: string, snapshot?: MtimeOperation[]): MtimeOperation[] {
  return unionOperations(snapshot ?? captureOperations(root), committedOperations(root, true));
}

/** A file deletion or a replay can look clean to Git while dropping known
 * operations. Treat that semantic conflict as a merge, holding HEAD at the
 * last good commit until the union and the incoming files commit together. */
export function needsCheckpointMerge(root: string, localAhead: number): boolean {
  const incoming = unionOperations(committed(root, ORIGIN_MAIN));
  if (committedOperations(root, true).length !== incoming.length) return true;
  // The remote has everything. A fast-forward keeps it, and so does a rebase
  // of commits that leave the checkpoint alone. Replaying one that wrote it
  // can repeat an omission, and drops the merge that had repaired it.
  return localAhead > 0 && versionsIn(root, `${ORIGIN_MAIN}..HEAD`).length > 0;
}

/** The incoming diff can omit the checkpoint when only the local history
 * dropped a record. On retry recognize exactly the complete parent union,
 * even if interrupted immediately after git add. */
export function stagedParentUnion(root: string, parents: string[]): boolean {
  try {
    const union = operationsAcross(root, parents);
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
    operationsAcross(root, parents),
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
  const operations = operationsAcross(root, [ORIGIN_MAIN, before]);
  if (!operations.length) return;
  if (operations.length !== head.length) {
    if (workingFile(root) !== checkpointAt(root, "HEAD"))
      throw new Error(`Cannot replace local changes to ${MTIME_FILE}`);
    commitCheckpoint(root, operations, { operations: 0, boundary: "none" }, true);
  }
  importOperations(root, operations);
}

/** Give an existing index what HEAD now holds: an accept recorded before that
 * would not observe the revocations just committed. */
export function importCommittedOperations(root: string): void {
  importOperations(root, unionOperations(committed(root, "HEAD")));
}

function importOperations(root: string, operations: MtimeOperation[]): void {
  const path = indexDbPath(root);
  if (!operations.length || !existsSync(path)) return;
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

/**
 * Commit the union of what is committed, what the working file adds and what
 * of `snapshot` may be published. A fast-forward or a clean Git merge can omit
 * operations just as a conflicted merge can. Returns the snapshot with the
 * committed operations added, for the next call.
 */
export function commitCheckpoint(
  root: string,
  snapshot: MtimeOperation[],
  report: CheckpointReport,
  fetched: boolean,
): MtimeOperation[] {
  reportCheckpoint(root, snapshot, report, fetched);
  const head = checkpointAt(root, "HEAD");
  // The owner keeps the file out of Git, so its operations stay local too.
  if (head === null && git(root, ["check-ignore", "-q", "--", MTIME_FILE]).code === 0)
    return snapshot;
  const old = workingFile(root);
  const known = committedOperations(root, fetched);
  const operations = unionOperations(
    known,
    publishable(root, snapshot, known),
    old === null || old === head ? [] : parseCheckpoint(old),
  );
  const carried = unionOperations(snapshot, operations);
  const bytes = encode(operations);
  if (operations.length !== report.operations) {
    report.operations = operations.length;
    report.boundary = "none";
  }
  const diff = git(root, ["diff", "--cached", "--quiet", "--", MTIME_FILE]);
  // git add may have finished just before an interrupted first commit.
  // Never substitute working bytes for a different staged version.
  if (
    diff.code !== 0 &&
    (diff.code !== 1 || stagedFile(root) !== bytes || old !== bytes || head === bytes)
  )
    throw new Error(`Cannot replace a separately staged ${MTIME_FILE}`);
  if (!operations.length && head === null && old === null) return carried;
  if (head === bytes && old === bytes) return carried;
  ensureCacheDir(root);
  const path = inCanonicalDir(join(root, MTIME_FILE));
  if (old !== bytes) writeFileSafely(path, bytes);
  if (head === bytes) return carried;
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
  return carried;
}
