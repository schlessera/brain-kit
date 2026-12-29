/** What a commit hook may not take from the history: acknowledgements already
 * committed. It runs on every commit of sync, also one that has nothing to do
 * with the checkpoint, and can remove or change that file in it. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkpointBlob,
  InvalidCheckpoint,
  MTIME_FILE,
  parseCheckpoint,
  unionOperations,
} from "../mtime-checkpoint.js";
import type { MtimeOperation } from "../mtime-operations.js";
import { git } from "./git.js";

/** The checkpoint as `mode,blob`, in `revision` or, without one, in the index.
 * Empty when it is absent, unmerged or no regular file. */
export function checkpointEntry(root: string, revision?: string): string {
  const { stdout } = revision
    ? git(root, ["ls-tree", revision, "--", MTIME_FILE])
    : git(root, ["ls-files", "-s", "--", MTIME_FILE]);
  const entry = /^(100(?:644|755)) (?:blob )?([0-9a-f]+)(?: 0)?\t/.exec(stdout);
  return entry ? `${entry[1]},${entry[2]}` : "";
}

/** Give the index the checkpoint `entry`, or take it out for an empty one. */
export function stageCheckpointEntry(root: string, entry: string, index?: string): boolean {
  const args = entry
    ? ["update-index", "--add", "--cacheinfo", `${entry},${MTIME_FILE}`]
    : ["update-index", "--force-remove", "--", MTIME_FILE];
  return git(root, args, index ? { env: { GIT_INDEX_FILE: index } } : {}).code === 0;
}

function operationsOf(root: string, entry: string): MtimeOperation[] | null {
  if (!entry) return null;
  try {
    return unionOperations(parseCheckpoint(checkpointBlob(root, entry.split(",")[1]!)));
  } catch (error) {
    if (error instanceof InvalidCheckpoint) return null;
    throw error;
  }
}

/** Whether `entry` holds every operation of `other`, with the same meaning. No
 * file at all does not: only the owner withdraws it. */
function holds(root: string, entry: string, other: string): boolean {
  if (entry === other) return true;
  const own = operationsOf(root, entry);
  const theirs = operationsOf(root, other);
  // Only the owner can say what an invalid version was to hold.
  if (!own || !theirs) return false;
  try {
    return unionOperations(own, theirs).length === own.length;
  } catch (error) {
    if (error instanceof InvalidCheckpoint) return false;
    throw error;
  }
}

/**
 * Call it after each commit that sync made, except one of the checkpoint
 * itself: that can correct an invalid version, and `commitCheckpoint` checks
 * it. When a hook took operations out of the checkpoint, or replaced an invalid
 * one, put back `committed`: the version of the commit before it or, for a
 * merge that sync concludes, the one that holds what its parents do. `main`
 * would otherwise lack them, and no note could be pushed. Everything else the hook
 * did stays. Nothing it held back is published, since the history that is
 * pushed already holds those operations.
 */
export function keepCheckpoint(root: string, committed?: string): void {
  if (committed) {
    if (!holds(root, checkpointEntry(root, "HEAD"), committed)) putBack(root, committed);
    stageCommittedCheckpoint(root);
    return;
  }
  if (git(root, ["diff", "--quiet", "HEAD^", "HEAD", "--", MTIME_FILE]).code !== 1) return;
  const before = checkpointEntry(root, "HEAD^");
  if (before && !holds(root, checkpointEntry(root, "HEAD"), before)) putBack(root, before);
}

/** After a merge, where the index was as committed until a hook changed it. */
export function stageCommittedCheckpoint(root: string): void {
  const entry = checkpointEntry(root, "HEAD");
  if (checkpointEntry(root) !== entry) stageCheckpointEntry(root, entry);
}

/** Give the last commit the checkpoint `entry`, and leave the index alone: it
 * can hold other work the owner staged. When this fails, the push says so. */
function putBack(root: string, entry: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "brain-keep-"));
  try {
    const index = join(scratch, "index");
    const env = { GIT_INDEX_FILE: index };
    if (git(root, ["read-tree", "HEAD"], { env }).code !== 0) return;
    if (!stageCheckpointEntry(root, entry, index)) return;
    // The hooks have run on this commit. Its message and author stay.
    const args = ["commit", "--amend", "--no-edit", "--allow-empty", "--cleanup=verbatim", "-q"];
    git(root, ["-c", "core.hooksPath=/dev/null", ...args], { env });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
