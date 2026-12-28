import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../db.js";
import { ensureCacheDir, requireCacheDir } from "../indexer/caches.js";
import {
  checkpointBlob,
  checkpointAt,
  InvalidCheckpoint,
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

/** The file as Git would store it: `core.autocrlf` may have converted its one
 * line ending on checkout. Valid JSON escapes any other carriage return. */
function workingFile(root: string): string | null {
  requireCacheDir(root);
  const path = join(root, MTIME_FILE);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile()) throw new InvalidCheckpoint(`${MTIME_FILE} must be a regular file`);
  const bytes = readFileSync(path);
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.replaceAll("\r\n", "\n");
  } catch {
    throw new InvalidCheckpoint(`Invalid UTF-8 in ${MTIME_FILE}`);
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
  return text === null ? [] : unionOperations(parseCheckpoint(text));
}

/** What `read` returns, or null where a checkpoint is invalid. A failed Git
 * command still throws: it says nothing about the operations. */
function ifValid<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof InvalidCheckpoint) return null;
    throw error;
  }
}

/** Add to `known` every operation of the valid `sources` that agrees with it. */
function withAgreeing(
  known: MtimeOperation[],
  sources: (() => MtimeOperation[])[],
): MtimeOperation[] {
  for (const read of sources) {
    const found = ifValid(read) ?? [];
    const add = (to: MtimeOperation[], operations: MtimeOperation[]) =>
      ifValid(() => unionOperations(to, operations));
    // One contradiction must not lose the other operations of its version.
    known = add(known, found) ?? found.reduce((to, op) => add(to, [op]) ?? to, known);
  }
  return known;
}

/** The nearest valid versions behind `revision`, one for each line of its
 * history. They hold what an invalid or deleted version replaced. */
function ancestors(root: string, revision: string): (() => MtimeOperation[])[] {
  const log = git(root, [
    "rev-list",
    "--full-history",
    "--parents",
    "--end-of-options",
    revision,
    "--",
    MTIME_FILE,
  ]);
  if (log.code !== 0) throw new Error(`Cannot read the history of ${MTIME_FILE}: ${log.stderr}`);
  const parents = new Map(
    log.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [commit, ...rest] = line.split(" ");
        return [commit!, rest] as const;
      }),
  );
  const inner = new Set([...parents.values()].flat());
  const queue = [...parents.keys()].filter((commit) => !inner.has(commit));
  const seen = new Set(queue);
  const found: (() => MtimeOperation[])[] = [];
  for (const commit of queue) {
    const operations = ifValid(() => committed(root, commit));
    if (operations?.length) found.push(() => operations);
    else
      for (const parent of parents.get(commit) ?? [])
        if (!seen.has(parent)) {
          seen.add(parent);
          queue.push(parent);
        }
  }
  return found;
}

/** The operations at `revision`, or those behind it when it is invalid. */
function recoverable(root: string, revision: string): MtimeOperation[] {
  return ifValid(() => committed(root, revision)) ?? withAgreeing([], ancestors(root, revision));
}

/** The checkpoint's tree entry: its mode and blob, or "" when absent. */
function entryAt(root: string, revision: string): string {
  const entry = git(root, ["ls-tree", revision, "--", MTIME_FILE]);
  if (entry.code !== 0) throw new Error(`Cannot inspect ${revision}: ${entry.stderr}`);
  return entry.stdout;
}

function mergeBases(root: string, tip: string): string[] {
  const bases = git(root, ["merge-base", "--all", "HEAD", tip]);
  if (bases.code > 1) throw new Error(`Cannot find merge base for ${MTIME_FILE}`);
  return bases.stdout.split("\n").filter(Boolean);
}

/**
 * Which of HEAD and `tip` still has the version their history shares while
 * the other has replaced it. When that version is invalid, the other one is
 * its correction, and it must not veto that.
 */
function superseded(root: string, tip: string): "HEAD" | "tip" | null {
  const head = entryAt(root, "HEAD");
  const other = entryAt(root, tip);
  if (head === other) return null;
  const shared = mergeBases(root, tip).map((base) => entryAt(root, base));
  if (shared.includes(head)) return "HEAD";
  return shared.includes(other) ? "tip" : null;
}

/**
 * Why HEAD's checkpoint cannot take part in this sync, or null. An invalid
 * one that `tip` does not replace is left exactly as it is: only the owner can
 * say what it was to hold. Content still syncs around it. When both sides
 * changed the file, that is a conflict to decide, and this throws.
 */
export function unusableHead(root: string, tip?: string): string | null {
  if (!refExists(root, "HEAD")) return null;
  try {
    committed(root, "HEAD");
    return null;
  } catch (error) {
    if (!(error instanceof InvalidCheckpoint)) throw error;
    if (tip && entryAt(root, tip) !== entryAt(root, "HEAD")) {
      const older = superseded(root, tip);
      if (older === "HEAD") return null;
      if (!older) throw error;
    }
    return `${error.message} in HEAD. Correct the file, then run \`brain sync\``;
  }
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
 * The tips must be valid and agree, except that an invalid one may have been
 * superseded by the other. An intermediate version may be invalid or
 * contradict them. Neither may block a corrected history forever, so what is
 * invalid is left out, and what an invalid tip had replaced is recovered from
 * behind it.
 */
function operationsAcross(root: string, tips: string[]): MtimeOperation[] {
  if (!refExists(root, "HEAD")) return unionOperations(...tips.map((tip) => committed(root, tip)));
  const older = new Set<string>();
  for (const tip of tips) {
    const side = superseded(root, tip);
    if (side) older.add(side === "HEAD" ? "HEAD" : tip);
  }
  const corrected: string[] = [];
  const valid = ["HEAD", ...tips].map((revision) => {
    if (!older.has(revision)) return committed(root, revision);
    const operations = ifValid(() => committed(root, revision));
    if (!operations) corrected.push(revision);
    return operations ?? [];
  });
  let known = withAgreeing(
    unionOperations(...valid),
    corrected.map((revision) => () => recoverable(root, revision)),
  );
  for (const tip of tips) known = withHistory(root, known, tip);
  return known;
}

function withHistory(root: string, known: MtimeOperation[], tip: string): MtimeOperation[] {
  const versions = versionsIn(root, `HEAD...${tip}`).filter((id) => id !== null);
  return withAgreeing(known, [
    ...versions.map((id) => () => parseCheckpoint(checkpointBlob(root, id))),
    ...mergeBases(root, tip).map((base) => () => recoverable(root, base)),
  ]);
}

/** What is committed here and, when `fetched`, on the main just fetched. An
 * older tracking ref still contributes what it can: a bad version there may
 * be corrected by the next fetch. An invalid HEAD contributes what is behind
 * it (`unusableHead` decides whether to go on). */
function committedOperations(root: string, fetched: boolean): MtimeOperation[] {
  const head = refExists(root, "HEAD");
  if (fetched && !unusableHead(root, ORIGIN_MAIN)) return operationsAcross(root, [ORIGIN_MAIN]);
  if (!head) return [];
  const known = recoverable(root, "HEAD");
  if (!refExists(root, ORIGIN_MAIN)) return known;
  return withAgreeing(withHistory(root, known, ORIGIN_MAIN), [
    () => recoverable(root, ORIGIN_MAIN),
  ]);
}

/**
 * Take the single SQLite snapshot before any commit (including conclusion
 * of an interrupted merge). HEAD may be the only copy on an unindexed clone.
 * It holds every local operation, also those `publishable` withholds.
 *
 * The index is disposable, so one that cannot be read must not hold back the
 * content: the snapshot is then what is committed, and `problem` says that
 * the operations recorded only in the index are missing from it.
 */
export function captureOperations(root: string): {
  operations: MtimeOperation[];
  problem: string | null;
} {
  const local = recoverable(root, "HEAD");
  const path = indexDbPath(root);
  if (!existsSync(path)) return { operations: local, problem: null };
  try {
    const db = openDatabase(path, { readonly: true });
    try {
      const pending = validatedOperations(readOperations(db));
      return { operations: unionOperations(local, pending), problem: null };
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      operations: local,
      problem: `acknowledgements in the index were not exported: ${(error as Error).message}`,
    };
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
    ifValid(() => committed(root, revision))?.length === attempted.length;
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
    const unusable = unusableHead(root);
    // Pushing content past an invalid version the remote also has is safe.
    if (unusable) return entryAt(root, "HEAD") === entryAt(root, ORIGIN_MAIN) ? null : unusable;
    const head = committed(root, "HEAD");
    // An ID the remote gave another meaning is a contradiction to refuse. A
    // remote version that is itself invalid is what this push may correct.
    if (refExists(root, ORIGIN_MAIN))
      unionOperations(head, ifValid(() => committed(root, ORIGIN_MAIN)) ?? []);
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
  return unionOperations(
    snapshot ?? captureOperations(root).operations,
    committedOperations(root, true),
  );
}

/** A file deletion or a replay can look clean to Git while dropping known
 * operations. Treat that semantic conflict as a merge, holding HEAD at the
 * last good commit until the union and the incoming files commit together. */
export function needsCheckpointMerge(root: string, localAhead: number): boolean {
  if (unusableHead(root, ORIGIN_MAIN)) return false;
  const incoming = committed(root, ORIGIN_MAIN);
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
  // None of the parents replaces an invalid HEAD, so the file stays as it is.
  if (parents.length && parents.every((parent) => unusableHead(root, parent))) return;
  const staged = stagedFile(root);
  const union = unionOperations(
    operationsAcross(root, parents),
    staged === null ? [] : parseCheckpoint(staged),
  );
  if (!union.length) return;
  // A prior run or manual resolution may have staged a record that
  // conflicts with a pending local operation. Validate before committing,
  // without publishing uncommitted database writes in a standalone pull.
  unionOperations(union, snapshot ?? captureOperations(root).operations);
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
 * operations belong to the next sync, and remain untouched on import.
 * Returns why the acknowledgements could not follow the content, or null. */
export function importPulledOperations(root: string, before: string): string | null {
  const unusable = unusableHead(root, ORIGIN_MAIN);
  if (unusable) return unusable;
  const head = committed(root, "HEAD");
  const operations = operationsAcross(root, [ORIGIN_MAIN, before]);
  if (!operations.length) return null;
  if (operations.length !== head.length) {
    if (workingFile(root) !== checkpointAt(root, "HEAD"))
      throw new Error(`Cannot replace local changes to ${MTIME_FILE}`);
    commitCheckpoint(root, operations, { operations: 0, boundary: "none" }, true);
  }
  try {
    importOperations(root, operations);
    return null;
  } catch (error) {
    // The commits stand, and an index rebuild imports them.
    return `acknowledgements were not imported into the index: ${(error as Error).message}`;
  }
}

/** Give an existing index what HEAD now holds: an accept recorded before that
 * would not observe the revocations just committed. */
export function importCommittedOperations(root: string): void {
  importOperations(root, committed(root, "HEAD"));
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
  const base: (() => MtimeOperation[])[] = [];
  const sides: MtimeOperation[][] = [];
  for (const line of list.stdout.split("\n")) {
    const blob = /^100(?:644|755) ([a-f0-9]+) ([123])\s/.exec(line);
    if (!blob) throw new Error(`Invalid stage for ${MTIME_FILE}`);
    const read = () => parseCheckpoint(checkpointBlob(root, blob[1]!));
    // Both sides replaced the base, so it need not be valid.
    if (blob[2] === "1") base.push(read);
    else sides.push(read());
  }
  const bytes = encode(withAgreeing(unionOperations(...sides), base));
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
 * committed operations added, for the next call. An invalid checkpoint in HEAD
 * stays as it is until the owner corrects or deletes the working file.
 */
export function commitCheckpoint(
  root: string,
  snapshot: MtimeOperation[],
  report: CheckpointReport,
  fetched: boolean,
): MtimeOperation[] {
  reportCheckpoint(root, snapshot, report, fetched);
  const unedited = () => git(root, ["diff", "--quiet", "HEAD", "--", MTIME_FILE]).code === 0;
  // Undefined for an invalid version: it equals nothing, and is not absent.
  const head = unusableHead(root) ? undefined : checkpointAt(root, "HEAD");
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
  // The owner may have changed only line endings, which `workingFile` ignores.
  if (head === bytes && old === bytes && unedited()) return carried;
  ensureCacheDir(root);
  const path = inCanonicalDir(join(root, MTIME_FILE));
  writeFileSafely(path, bytes);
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
