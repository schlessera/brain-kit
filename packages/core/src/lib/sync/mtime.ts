import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openDatabase } from "../db.js";
import { ensureCacheDir, requireCacheDir } from "../indexer/caches.js";
import {
  checkpointBlob,
  checkpointAt,
  InvalidCheckpoint,
  MTIME_FILE,
  parseCheckpoint,
  unionOperations,
} from "../mtime-checkpoint.js";
import {
  malformedOperations,
  mergeOperations,
  readOperations,
  type MtimeOperation,
} from "../mtime-operations.js";
import { inCanonicalDir, writeFileSafely } from "../safe-path.js";
import { applyCommitPlan } from "./commit.js";
import {
  blobHashes,
  checkoutForm,
  git,
  oneReading,
  ORIGIN_MAIN,
  readGit,
  refExists,
} from "./git.js";
import { checkpointEntry, stageCheckpointEntry } from "./kept-checkpoint.js";

export interface CheckpointReport {
  operations: number;
  boundary: "none" | "local" | "remote";
  /** Set when the run failed only because acknowledgements were withheld. */
  contentSynced?: true;
}

function encode(operations: MtimeOperation[]): string {
  return JSON.stringify({ version: 1, operations }) + "\n";
}

/** Never read or write through a link, or over a file, at `.brain-cache`. The
 * content has no use for it, so it holds back only acknowledgements. */
export function cacheDirProblem(root: string): string | null {
  try {
    requireCacheDir(root);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** The first of the blobs `ids` for which Git itself wrote `bytes`. A filter or
 * an encoding of the owner can give a version another form on checkout, and
 * that form stays when a later commit exempts the file. So earlier attributes
 * count too, and only the exact bytes: anything else is an edit. */
export function writtenByGit(root: string, bytes: Uint8Array, ids: string[]): string | undefined {
  const writes = (source?: string) =>
    ids.find((id) => {
      const form = checkoutForm(root, id, MTIME_FILE, source);
      return form !== null && Buffer.compare(form, bytes) === 0;
    });
  const now = writes();
  if (now || !refExists(root, "HEAD")) return now;
  const rules = [".gitattributes", join(dirname(MTIME_FILE), ".gitattributes")];
  const log = readGit(root, ["rev-list", "--full-history", "HEAD", "--", ...rules]);
  for (const commit of log.stdout.split("\n").filter(Boolean)) {
    const then = writes(commit);
    if (then) return then;
  }
  return undefined;
}

/** The versions Git can have written to the working tree: the index's and
 * HEAD's. Where an exemption was committed together with the converted file,
 * HEAD has that form instead, and the last valid version is where it came from. */
function writtenVersions(root: string): string[] {
  const valid = (id: string | null) =>
    !!id && ifValid(() => parseCheckpoint(checkpointBlob(root, id))) !== null;
  const ids = [":0", "HEAD"].map(
    (name) => git(root, ["rev-parse", "-q", "--verify", `${name}:${MTIME_FILE}`]).stdout,
  );
  const found = [...new Set(ids)].filter(valid);
  if (found.length || !refExists(root, "HEAD")) return found;
  return versionsIn(root, "HEAD")
    .filter((id) => id !== null)
    .filter(valid)
    .slice(0, 1);
}

/** The file as Git would store it: `core.autocrlf` may have converted its one
 * line ending on checkout. Valid JSON escapes any other carriage return. What
 * only a filter or an encoding makes unreadable is the version it came from. */
function workingFile(root: string): string | null {
  const bytes = workingCheckpoint(root);
  if (bytes === null) return null;
  const read = () => {
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      return text.replaceAll("\r\n", "\n");
    } catch {
      throw new InvalidCheckpoint(`Invalid UTF-8 in ${MTIME_FILE}`);
    }
  };
  if (ifValid(() => parseCheckpoint(read()))) return read();
  const id = writtenByGit(root, bytes, writtenVersions(root));
  return id ? checkpointBlob(root, id) : read();
}

function workingCheckpoint(root: string): Uint8Array | null {
  const problem = cacheDirProblem(root);
  if (problem) throw new InvalidCheckpoint(problem);
  const path = join(root, MTIME_FILE);
  try {
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) return null;
    if (!entry.isFile()) throw new Error("it must be a regular file");
    return readFileSync(path);
  } catch (error) {
    throw new InvalidCheckpoint(`Cannot read ${MTIME_FILE}: ${(error as Error).message}`);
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
  const log = readGit(root, [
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
  const entry = readGit(root, ["ls-tree", revision, "--", MTIME_FILE]);
  if (entry.code !== 0) throw new Error(`Cannot inspect ${revision}: ${entry.stderr}`);
  return entry.stdout;
}

function mergeBases(root: string, tip: string, head: string): string[] {
  const bases = readGit(root, ["merge-base", "--all", head, tip]);
  if (bases.code > 1) throw new Error(`Cannot find merge base for ${MTIME_FILE}`);
  return bases.stdout.split("\n").filter(Boolean);
}

/**
 * Which of `head` and `tip` still has the version their history shares while
 * the other has replaced it. When that version is invalid, the other one is
 * its correction, and it must not veto that.
 */
function superseded(root: string, tip: string, head = "HEAD"): "head" | "tip" | null {
  const own = entryAt(root, head);
  const other = entryAt(root, tip);
  if (own === other) return null;
  const shared = mergeBases(root, tip, head).map((base) => entryAt(root, base));
  if (shared.includes(own)) return "head";
  return shared.includes(other) ? "tip" : null;
}

/** Whether the ignore rules at `revision` cover the checkpoint. For the commit
 * checked out they are read from the working tree, where the owner edits them. */
function ignoredAt(root: string, revision: string): boolean {
  const commit = (name: string) =>
    readGit(root, ["rev-parse", "-q", "--verify", `${name}^{commit}`]);
  if (commit(revision).stdout === commit("HEAD").stdout) {
    const { code } = git(root, ["check-ignore", "--no-index", "-q", "--", MTIME_FILE]);
    if (code <= 1) return code === 0;
    // Git does not look behind a link.
  }
  const rules = mkdtempSync(join(tmpdir(), "brain-ignore-"));
  try {
    for (const path of [".gitignore", join(dirname(MTIME_FILE), ".gitignore")]) {
      const text = readGit(root, ["cat-file", "blob", `${revision}:${path}`], { raw: true });
      if (text.code !== 0) continue;
      mkdirSync(dirname(join(rules, path)), { recursive: true });
      writeFileSafely(inCanonicalDir(join(rules, path)), text.stdout);
    }
    const repository = git(root, ["rev-parse", "--absolute-git-dir"]).stdout;
    const args = [`--git-dir=${repository}`, `--work-tree=${rules}`, "-C", rules];
    return git(root, [...args, "check-ignore", "--no-index", "-q", "--", MTIME_FILE]).code === 0;
  } finally {
    rmSync(rules, { recursive: true, force: true });
  }
}

/** Whether `revision` keeps the checkpoint out of Git: absent and ignored. A
 * deletion alone is a loss to repair, and so is an ignore rule alone. */
function optedOut(root: string, revision: string): boolean {
  return entryAt(root, revision) === "" && ignoredAt(root, revision);
}

/** Whether joining `head` and `tip` must leave the checkpoint out of Git: one
 * side took out what both had, and ignores it. A side that never had it takes
 * what the other introduces. */
function optedOutBetween(root: string, tip: string, head = "HEAD"): boolean {
  return oneReading(() => {
    if (!refExists(root, head) || !refExists(root, tip)) return false;
    const own = entryAt(root, head);
    const other = entryAt(root, tip);
    if (own && other) return false;
    if (!own && !other && optedOut(root, head)) return true;
    return (
      mergeBases(root, tip, head).some((base) => entryAt(root, base)) &&
      optedOut(root, other ? head : tip)
    );
  });
}

/**
 * Why HEAD's checkpoint cannot take part in this sync, or null. An invalid
 * one that `tip` does not replace is left exactly as it is: only the owner can
 * say what it was to hold. Content still syncs around it. When both sides
 * changed the file, that is a conflict to decide, and this throws.
 */
export function unusableHead(root: string, tip?: string, head = "HEAD"): string | null {
  return oneReading(() => {
    if (!refExists(root, head)) return null;
    try {
      committed(root, head);
      return null;
    } catch (error) {
      if (!(error instanceof InvalidCheckpoint)) throw error;
      if (tip && entryAt(root, tip) !== entryAt(root, head)) {
        const older = superseded(root, tip, head);
        if (older === "head") return null;
        if (!older) throw error;
      }
      return `${error.message} in ${head === "HEAD" ? head : "main"}. Correct the file, then run \`brain sync\``;
    }
  });
}

/** Every version of the checkpoint that the commits in `range` wrote. Each
 * parent of a merge is compared, so a merge's own resolution is listed. A
 * deletion is listed as null. */
function versionsIn(root: string, range: string): (string | null)[] {
  const log = readGit(root, [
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
  return oneReading(() => {
    if (!refExists(root, "HEAD"))
      return unionOperations(...tips.map((tip) => committed(root, tip)));
    const older = new Set<string>();
    for (const tip of tips) {
      const side = superseded(root, tip);
      if (side) older.add(side === "head" ? "HEAD" : tip);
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
  });
}

function withHistory(
  root: string,
  known: MtimeOperation[],
  tip: string,
  head = "HEAD",
): MtimeOperation[] {
  const versions = versionsIn(root, `${head}...${tip}`).filter((id) => id !== null);
  return withAgreeing(known, [
    ...versions.map((id) => () => parseCheckpoint(checkpointBlob(root, id))),
    ...mergeBases(root, tip, head).map((base) => () => recoverable(root, base)),
  ]);
}

/** What is committed here and, when `fetched`, on the main just fetched. An
 * older tracking ref still contributes what it can: a bad version there may
 * be corrected by the next fetch. An invalid HEAD contributes what is behind
 * it (`unusableHead` decides whether to go on). */
function committedOperations(root: string, fetched: boolean): MtimeOperation[] {
  if (fetched && !unusableHead(root, ORIGIN_MAIN)) return operationsAcross(root, [ORIGIN_MAIN]);
  return reachableOperations(root, "HEAD");
}

/** What `head` and the main last fetched hold between them, as far as it can
 * be read. */
function reachableOperations(root: string, head: string): MtimeOperation[] {
  return oneReading(() => {
    if (!refExists(root, head)) return [];
    const known = recoverable(root, head);
    if (!refExists(root, ORIGIN_MAIN)) return known;
    return withAgreeing(withHistory(root, known, ORIGIN_MAIN, head), [
      () => recoverable(root, ORIGIN_MAIN),
    ]);
  });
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
  const without = (problem: string) => ({
    operations: local,
    problem: `acknowledgements in the index were not exported: ${problem}`,
  });
  try {
    const db = openDatabase(path, { readonly: true });
    try {
      if (malformedOperations(db).length)
        return without(
          `Invalid operations for ${MTIME_FILE}; \`brain index --force\` discards them`,
        );
      return { operations: unionOperations(local, readOperations(db)), problem: null };
    } finally {
      db.close();
    }
  } catch (error) {
    const { message } = error as Error;
    // Which side is right is the owner's to say: either may hold a revocation.
    return without(
      error instanceof InvalidCheckpoint
        ? `${message}: the index and the committed file disagree. Delete the index database and run \`brain index\` to take the file, then repeat what it lacks`
        : message,
    );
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
  const pending = snapshot.filter((op) => !public_.has(identity(op)));
  const held = heldContent(root, pending, trackedFiles(root));
  return snapshot.filter((op) => public_.has(identity(op)) || held.has(identity(op)));
}

/** The blob of each regular file HEAD tracks. */
function trackedFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  if (!refExists(root, "HEAD")) return files;
  const tree = readGit(root, ["ls-tree", "-r", "-z", "HEAD"], { raw: true });
  if (tree.code !== 0) throw new Error(`Cannot list the files of HEAD: ${tree.stderr}`);
  for (const record of tree.stdout.split("\0")) {
    const entry = /^100(?:644|755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (entry) files.set(entry[2]!, entry[1]!);
  }
  return files;
}

/** The ID Git gives a blob of `bytes`, in the object format of the ID `like`. */
export const blobId = (bytes: Uint8Array, like: string) =>
  createHash(like.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

function workingBytes(root: string, path: string): Uint8Array | null {
  const full = join(root, path);
  return lstatSync(full, { throwIfNoEntry: false })?.isFile() ? readFileSync(full) : null;
}

/**
 * The `identity` of each operation whose content is what HEAD tracks at its
 * path. Those withheld are asked about again on every sync, for good, so the
 * number of Git processes does not depend on how many there are.
 */
function heldContent(
  root: string,
  operations: MtimeOperation[],
  tracked: Map<string, string>,
): Set<string> {
  const held = new Set<string>();
  const byPath = Map.groupBy(
    operations.filter((op) => tracked.has(op.path)),
    (op) => op.path,
  );
  const converted: MtimeOperation[] = [];
  const edited: MtimeOperation[] = [];
  for (const [path, ops] of byPath) {
    const blob = tracked.get(path)!;
    const bytes = workingBytes(root, path);
    const hash = bytes && sha256(bytes);
    const same = bytes && blobId(bytes, blob) === blob;
    for (const op of ops) {
      if (op.hash !== hash) edited.push(op);
      else if (same) held.add(identity(op));
      // Git may store another form of the file, such as other line endings.
      else converted.push(op);
    }
  }
  const stored = storedForms(root, new Set(converted.map((op) => op.path)));
  for (const op of converted) {
    if (stored.get(op.path) !== tracked.get(op.path)) continue;
    // Git read the file after this did, so it must still be the same.
    const bytes = workingBytes(root, op.path);
    if (bytes && sha256(bytes) === op.hash) held.add(identity(op));
  }
  // Edited since, while HEAD can still have the acknowledged content.
  const hashes = blobHashes(
    root,
    edited.map((op) => tracked.get(op.path)!),
  );
  for (const op of edited)
    if (hashes.get(tracked.get(op.path)!) === op.hash) held.add(identity(op));
  return held;
}

/** The blob Git would store for each working file, after its filters. */
function storedForms(root: string, paths: Set<string>): Map<string, string> {
  const forms = new Map<string, string>();
  // One path a line, and a leading quote starts an escaped one.
  const plain = [...paths].filter((path) => !/^"|[\r\n]/.test(path));
  if (plain.length) {
    const all = git(root, ["hash-object", "--stdin-paths"], {
      stdin: Buffer.from(plain.join("\n") + "\n"),
    });
    const blobs = all.stdout.split("\n");
    if (all.code === 0 && blobs.length === plain.length)
      plain.forEach((path, at) => forms.set(path, blobs[at]!));
  }
  // An unusual name, or a file that made the whole batch fail.
  for (const path of paths) {
    const bytes = forms.has(path) ? null : workingBytes(root, path);
    if (!bytes) continue;
    const one = git(root, ["hash-object", "--stdin", `--path=${path}`], { stdin: bytes });
    if (one.code === 0) forms.set(path, one.stdout);
  }
  return forms;
}

/** Describe every operation this sync would publish, and the best commit
 * that alone holds them all. */
export function reportCheckpoint(
  root: string,
  snapshot: MtimeOperation[],
  report: CheckpointReport,
  fetched: boolean,
): void {
  oneReading(() => {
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
  });
}

/** Why the branch `head` must not be pushed as it is, or null. A commit made
 * outside sync can drop operations that its history still holds. The branch
 * checked out can be another one. */
export function droppedOperations(root: string, head: string): string | null {
  return oneReading(() => {
    if (!refExists(root, head)) return null; // Git reports it.
    try {
      if (optedOut(root, head)) return null;
      const unusable = unusableHead(root, undefined, head);
      // Pushing content past an invalid version the remote also has is safe.
      if (unusable) return entryAt(root, head) === entryAt(root, ORIGIN_MAIN) ? null : unusable;
      const own = committed(root, head);
      // An ID the remote gave another meaning is a contradiction to refuse. A
      // remote version that is itself invalid is what this push may correct.
      if (refExists(root, ORIGIN_MAIN))
        unionOperations(own, ifValid(() => committed(root, ORIGIN_MAIN)) ?? []);
      const missing = reachableOperations(root, head).length - own.length;
      return missing > 0
        ? `main lacks ${missing} committed operation(s) of ${MTIME_FILE}; run \`brain sync\` on main to restore them`
        : null;
    } catch (error) {
      return (error as Error).message;
    }
  });
}

/** Validate the fetched history before Git moves any local commit. */
export function checkIncoming(root: string, snapshot?: MtimeOperation[]): MtimeOperation[] {
  return oneReading(() => {
    const own = snapshot ?? captureOperations(root).operations;
    // No version of the file will be committed, so none can be a bad one.
    if (optedOutBetween(root, ORIGIN_MAIN)) return own;
    return unionOperations(own, committedOperations(root, true));
  });
}

/** A file deletion or a replay can look clean to Git while dropping known
 * operations. Treat that semantic conflict as a merge, holding HEAD at the
 * last good commit until the union and the incoming files commit together. */
export function needsCheckpointMerge(root: string, localAhead: number): boolean {
  return oneReading(() => {
    if (unusableHead(root, ORIGIN_MAIN) || optedOutBetween(root, ORIGIN_MAIN)) return false;
    // Null for an invalid version that a commit here corrects.
    const incoming = ifValid(() => committed(root, ORIGIN_MAIN));
    const all = committedOperations(root, true).length;
    // A fast-forward takes the remote's version, and so does a rebase of commits
    // that leave the checkpoint alone.
    if (!localAhead || !versionsIn(root, `${ORIGIN_MAIN}..HEAD`).length)
      return incoming?.length !== all;
    // A rebase of commits that wrote it ends with HEAD's version, provided the
    // remote never did: then no replay conflicts, repeats the remote's change or
    // is skipped as one. A local merge is not replayed, nor what it resolved.
    const merges = readGit(root, ["rev-list", "--merges", "--count", `${ORIGIN_MAIN}..HEAD`]);
    return !(
      merges.stdout === "0" &&
      versionsIn(root, `HEAD..${ORIGIN_MAIN}`).length === 0 &&
      committed(root, "HEAD").length === all
    );
  });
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
 * or the owner staged a resolution for a different conflicting file. Returns
 * the staged entry when it holds what the parents do and nothing new, also
 * when that is no operation or an invalid version. */
export function stageCheckpointUnion(
  root: string,
  parents: string[],
  snapshot?: MtimeOperation[],
): string | null {
  // None of the parents replaces an invalid HEAD, so the file stays as it is.
  if (parents.length && parents.every((parent) => unusableHead(root, parent))) {
    const own = checkpointEntry(root);
    return own === checkpointEntry(root, "HEAD") ? own : null;
  }
  const staged = stagedFile(root);
  // A resolution that stages the file again is the owner's to make.
  if (staged === null && parents.some((parent) => optedOutBetween(root, parent))) return null;
  const known = operationsAcross(root, parents);
  const union = unionOperations(
    known,
    staged === null || joinedByGit(root, parents, staged) ? [] : parseCheckpoint(staged),
  );
  const entry = () => (union.length === known.length ? checkpointEntry(root) : null);
  if (!union.length) return entry();
  // A prior run or manual resolution may have staged a record that
  // conflicts with a pending local operation. Validate before committing,
  // without publishing uncommitted database writes in a standalone pull.
  unionOperations(union, snapshot ?? captureOperations(root).operations);
  const bytes = encode(union);
  if (staged === bytes) return entry();
  const working = workingFile(root);
  if (working !== staged && working !== bytes)
    throw new Error(`Cannot replace unstaged changes to ${MTIME_FILE}`);
  stageCheckpoint(root, bytes);
  return entry();
}

/** Whether `staged` is invalid only because Git joined the parents' versions by
 * line, as the owner's `merge` attribute can ask for. Nobody wrote that. */
function joinedByGit(root: string, parents: string[], staged: string): boolean {
  if (parents.length !== 1 || ifValid(() => parseCheckpoint(staged))) return false;
  const merged = git(root, ["merge-tree", "--write-tree", "--no-messages", "HEAD", parents[0]!]);
  const tree = merged.stdout.split("\n")[0]!;
  return merged.code <= 1 && ifValid(() => checkpointAt(root, tree)) === staged;
}

function stageCheckpoint(root: string, bytes: string): void {
  requireStoredAsWritten(root, bytes);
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
  const local = optedOut(root, "HEAD");
  const operations = operationsAcross(root, [ORIGIN_MAIN, before]);
  if (!operations.length) return null;
  let unrestored: string | null = null;
  if (!local && operations.length !== committed(root, "HEAD").length) {
    try {
      if (workingFile(root) !== checkpointAt(root, "HEAD"))
        throw new Error(`Cannot replace local changes to ${MTIME_FILE}`);
      commitCheckpoint(root, operations, { operations: 0, boundary: "none" }, true);
    } catch (error) {
      // The content is integrated. A push waits until main has them again.
      if (!(error instanceof InvalidCheckpoint)) throw error;
      unrestored = error.message;
    }
  }
  try {
    importOperations(root, operations);
    return unrestored;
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
  if (optedOutBetween(root, refExists(root, "MERGE_HEAD") ? "MERGE_HEAD" : ORIGIN_MAIN)) {
    const removed = git(root, ["rm", "--cached", "-q", "--", MTIME_FILE]);
    if (removed.code !== 0) throw new Error(`Cannot unstage ${MTIME_FILE}: ${removed.stderr}`);
    return true;
  }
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

/** Every clone reads the committed bytes as they are. So where a filter or an
 * encoding of the owner has Git store others, none are committed. The filter
 * can be there to protect them, so it is never passed by. The object is written
 * because only then does Git apply `core.safecrlf`. */
function requireStoredAsWritten(root: string, text: string): void {
  const bytes = Buffer.from(text);
  const stored = git(root, ["hash-object", "-w", "--stdin", `--path=${MTIME_FILE}`], {
    stdin: bytes,
  });
  if (stored.code === 0 && stored.stdout === blobId(bytes, stored.stdout)) return;
  const cause = stored.code === 0 ? "" : ` (${stored.stderr})`;
  throw new InvalidCheckpoint(
    `Git would not store ${MTIME_FILE} as written${cause}: a filter, an encoding or a line-ending rule covers it. Exempt the file in the Git attributes, or ignore it to keep acknowledgements out of Git`,
  );
}

/** Refuse a merge just begun that cannot be given the checkpoint it needs. Only
 * now do the attributes that came with it apply. */
export function requireMergeStored(root: string): void {
  if (optedOutBetween(root, ORIGIN_MAIN)) return;
  requireStoredAsWritten(root, encode(operationsAcross(root, [ORIGIN_MAIN])));
}

/** Write the export, and return its path. A file that cannot be written, and is
 * still as it was, holds back only acknowledgements. */
function exportCheckpoint(root: string, bytes: string, old: string | null): string {
  try {
    ensureCacheDir(root);
    const path = inCanonicalDir(join(root, MTIME_FILE));
    writeFileSafely(path, bytes);
    return path;
  } catch (error) {
    let unchanged = false;
    try {
      unchanged = workingFile(root) === old;
    } catch {
      // Not known, so the original failure stands.
    }
    if (!unchanged) throw error;
    throw new InvalidCheckpoint(`Cannot write ${MTIME_FILE}: ${(error as Error).message}`);
  }
}

/** What to write for `commitCheckpoint`, which describes it; without `write`
 * there is nothing to. Changes nothing, so it is one reading. */
function plannedExport(
  root: string,
  snapshot: MtimeOperation[],
  report: CheckpointReport,
  fetched: boolean,
): {
  carried: MtimeOperation[];
  write?: { bytes: string; old: string | null; added: boolean; complete: boolean };
} {
  reportCheckpoint(root, snapshot, report, fetched);
  // Undefined for an invalid version: it equals nothing, and is not absent.
  const head = unusableHead(root) ? undefined : checkpointAt(root, "HEAD");
  // The owner keeps the file out of Git, so its operations stay local too.
  // Staging it again, past the ignore rule, ends that.
  const inIndex = () => git(root, ["ls-files", "--", MTIME_FILE]).stdout !== "";
  if (head === null && !inIndex() && optedOut(root, "HEAD")) return { carried: snapshot };
  // Nothing to write, so it does not matter whether it could be written.
  if (head === null && !report.operations && cacheDirProblem(root)) return { carried: snapshot };
  const old = workingFile(root);
  const known = committedOperations(root, fetched);
  const operations = unionOperations(
    known,
    publishable(root, snapshot, known),
    old === null || old === head ? [] : parseCheckpoint(old),
  );
  const carried = unionOperations(snapshot, operations);
  const union = encode(operations);
  const complete = typeof head === "string" && sameButFormat(head, union);
  // As HEAD has it, it needs no new format.
  const bytes = complete && old === head ? head : union;
  if (operations.length !== report.operations) {
    report.operations = operations.length;
    report.boundary = "none";
  }
  const diff = git(root, ["diff", "--cached", "--quiet", "--", MTIME_FILE]);
  // git add may have finished just before an interrupted first commit.
  // Never substitute working bytes for a different staged version.
  if (diff.code !== 0 && (diff.code !== 1 || stagedFile(root) !== bytes || old !== bytes))
    throw new InvalidCheckpoint(
      !inIndex() && ignoredAt(root, "HEAD")
        ? `${MTIME_FILE} is ignored and taken out of the index; commit its removal to keep acknowledgements out of Git`
        : `Cannot replace a separately staged ${MTIME_FILE}`,
    );
  if (!operations.length && head === null && old === null) return { carried };
  // The owner may have changed only line endings, which `workingFile` ignores.
  if (complete && old === head && unedited(root)) return { carried };
  return { carried, write: { bytes, old, added: head === null, complete } };
}

/** Whether `text` holds what `bytes` does, in the same order. A commit hook can
 * have formatted it, which loses nothing. */
const sameButFormat = (text: string, bytes: string) =>
  JSON.stringify(parseCheckpoint(text)) === JSON.stringify(parseCheckpoint(bytes));

/** Whether the working file is as HEAD has it, its mode included. */
const unedited = (root: string) =>
  git(root, ["diff", "--quiet", "HEAD", "--", MTIME_FILE]).code === 0;

/**
 * Commit the union of what is committed, what the working file adds and what
 * of `snapshot` may be published. A fast-forward or a clean Git merge can omit
 * operations just as a conflicted merge can. When HEAD has them all, an edit
 * of the file's mode alone is committed like that of a note. A commit that Git
 * or a hook refuses holds back only acknowledgements: where HEAD lacks one that
 * its history has, `droppedOperations` stops the push. One that a hook emptied
 * is undone, or every sync would add another. Returns the
 * snapshot with the committed operations added, for the next call. An invalid
 * checkpoint in HEAD stays as it is until the owner corrects or deletes the
 * working file.
 */
export function commitCheckpoint(
  root: string,
  snapshot: MtimeOperation[],
  report: CheckpointReport,
  fetched: boolean,
): MtimeOperation[] {
  const { carried, write } = oneReading(() => plannedExport(root, snapshot, report, fetched));
  if (!write) return carried;
  const { bytes, old, added, complete } = write;
  requireStoredAsWritten(root, bytes);
  const path = exportCheckpoint(root, bytes, old);
  if (complete && unedited(root)) return carried;
  const tip = (revision: string) => git(root, ["rev-parse", "-q", "--verify", revision]).stdout;
  const before = tip("HEAD");
  const staged = checkpointEntry(root);
  const [result] = applyCommitPlan(
    root,
    {
      commits: [
        {
          domains: ["hygiene"],
          files: [{ path: MTIME_FILE, status: added ? "A" : "M" }],
          subject: "Checkpoint mechanical-edit acknowledgements",
          body: "",
        },
      ],
    },
    new Set([MTIME_FILE]),
  );
  // Restore only the export we wrote. Never overwrite another writer.
  const undo = () => {
    if (old === bytes || workingFile(root) !== bytes) return;
    if (old === null) rmSync(path);
    else writeFileSafely(path, old);
  };
  const uncommitted = (cause: string) =>
    new InvalidCheckpoint(
      complete
        ? `Cannot commit the changed mode or format of ${MTIME_FILE}: ${cause}`
        : `Checkpoint commit failed: ${cause}`,
    );
  if ("error" in result) {
    undo();
    throw uncommitted(result.error);
  }
  // Only our own commit, and only while it is the last one.
  const uncommit = (entry: string) => {
    const made = tip("HEAD");
    if (tip("HEAD^") !== before) return;
    const undone = before
      ? ["update-ref", "-m", "brain sync: undo a checkpoint commit", "HEAD", before, made]
      : ["update-ref", "-d", "HEAD", made];
    if (git(root, undone).code === 0) stageCheckpointEntry(root, entry);
  };
  const stored = checkpointAt(root, "HEAD");
  if (!stored || !ifValid(() => sameButFormat(stored, bytes))) {
    uncommit(staged);
    undo();
    throw uncommitted(`Commit did not persist ${MTIME_FILE}: a hook changed it`);
  }
  if (stored !== bytes) {
    // The hook can have formatted only what it committed.
    if (workingFile(root) === bytes) writeFileSafely(path, stored);
    // Git leaves what a hook replaced in the index. A pull needs it as in HEAD.
    if (stagedFile(root) === bytes && unedited(root)) git(root, ["add", "--", MTIME_FILE]);
  }
  if (before && git(root, ["diff", "--quiet", before, "HEAD"]).code === 0) {
    const refused = !unedited(root);
    uncommit(refused ? staged : checkpointEntry(root, "HEAD"));
    if (refused) throw uncommitted("a hook undid it");
  }
  if (report.boundary !== "remote") report.boundary = "local";
  return carried;
}
