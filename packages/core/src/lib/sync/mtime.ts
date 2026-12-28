import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../db.js";
import { checkpointAt, MTIME_FILE, parseCheckpoint, unionOperations } from "../mtime-checkpoint.js";
import { mergeOperations, readOperations, type MtimeOperation } from "../mtime-operations.js";
import { inCanonicalDir, writeFileSafely } from "../safe-path.js";
import { applyCommitPlan } from "./commit.js";
import { git } from "./git.js";

export interface CheckpointReport {
  operations: number;
  boundary: "none" | "local" | "remote";
}

function encode(operations: MtimeOperation[]): string {
  return JSON.stringify({ version: 1, operations }) + "\n";
}

function workingFile(root: string): string | null {
  const path = join(root, MTIME_FILE);
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return null;
  if (!entry.isFile()) throw new Error(`${MTIME_FILE} must be a regular file`);
  return readFileSync(path, "utf8");
}

function committed(root: string, revision: string): MtimeOperation[] {
  const text = checkpointAt(root, revision);
  return text === null ? [] : parseCheckpoint(text);
}

/** Capture once, before the first commit. A single SELECT is a SQLite
 * snapshot. Never read the live set again on a pull or push retry. */
export function captureOperations(root: string): MtimeOperation[] {
  const path = indexDbPath(root);
  if (!existsSync(path)) return [];
  const db = openDatabase(path, { readonly: true });
  try {
    return readOperations(db);
  } finally {
    db.close();
  }
}

/** Import only by insertion. Pull must never replace a concurrent local write. */
export function importPulledOperations(root: string, before: string): void {
  const path = indexDbPath(root);
  if (!existsSync(path)) return;
  const operations = unionOperations(
    committed(root, before),
    committed(root, "HEAD"),
    committed(root, "origin/main"),
  );
  if (!operations.length) return;
  const db = openDatabase(path);
  try {
    mergeOperations(db, operations);
  } finally {
    db.close();
  }
}

/** Use index stages, including the base in a delete/modify conflict. */
export function resolveCheckpoint(root: string, unmerged: string[]): boolean {
  if (!unmerged.includes(MTIME_FILE)) return false;
  const list = git(root, ["ls-files", "-u", "--", MTIME_FILE]);
  if (list.code !== 0 || !list.stdout) throw new Error(`Cannot read stages for ${MTIME_FILE}`);
  const sides = list.stdout.split("\n").map((line) => {
    const blob = /^100(?:644|755) ([a-f0-9]+) [123]\s/.exec(line);
    if (!blob) throw new Error(`Invalid stage for ${MTIME_FILE}`);
    const value = git(root, ["cat-file", "blob", blob[1]], true);
    if (value.code !== 0) throw new Error(`Cannot read stage for ${MTIME_FILE}`);
    return parseCheckpoint(value.stdout);
  });
  writeFileSafely(inCanonicalDir(join(root, MTIME_FILE)), encode(unionOperations(...sides)));
  const added = git(root, ["add", "--", MTIME_FILE]);
  if (added.code !== 0) throw new Error(`Cannot stage ${MTIME_FILE}: ${added.stderr}`);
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
  const operations = unionOperations(
    snapshot,
    head === null ? [] : parseCheckpoint(head),
    remote === null || remote === head ? [] : parseCheckpoint(remote),
    old === null || old === head ? [] : parseCheckpoint(old),
  );
  if (!operations.length && head === null && old === null) return operations;
  const bytes = encode(operations);
  report.operations = operations.length;
  report.boundary = head === bytes ? "local" : "none";
  if (remote === bytes) report.boundary = "remote";
  if (head === bytes && old === bytes) return operations;
  if (git(root, ["diff", "--cached", "--quiet", "--", MTIME_FILE]).code !== 0)
    throw new Error(`Cannot replace a separately staged ${MTIME_FILE}`);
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
