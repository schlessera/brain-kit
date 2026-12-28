import type { Database } from "bun:sqlite";
import { CACHE_DIR } from "@schlessera/brain-common/internal/cache-location";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { mergeOperations, type MtimeOperation } from "./mtime-operations.js";
import { git } from "./sync/git.js";

/**
 * Beside the derived caches, though it is not one: nothing regenerates it. It
 * names documents of every folder, so a view that withholds a folder must
 * withhold it too, and the masks already cover this directory.
 */
export const MTIME_FILE = `${CACHE_DIR}/mtime-acknowledgements.json`;

const operation = z
  .object({
    id: z.string().uuid(),
    path: z
      .string()
      .refine(
        (path) =>
          !path.includes("\0") &&
          !/[\ud800-\udfff]/u.test(path) &&
          path.split("/").every((part) => part && part !== "." && part !== ".."),
      ),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    kind: z.enum(["accept", "revoke"]),
    observed: z.array(z.string().uuid()),
  })
  .strict()
  .refine(({ kind, id, observed }) =>
    kind === "revoke"
      ? observed.length === 0
      : observed.every((value, i) => value !== id && (!i || observed[i - 1]! < value)),
  );
const operations = z.array(operation);
const schema = z.object({ version: z.literal(1), operations }).strict();

/** The checkpoint itself is unusable, as opposed to a Git command that failed. */
export class InvalidCheckpoint extends Error {}

export function validatedOperations(rows: MtimeOperation[]): MtimeOperation[] {
  const result = operations.safeParse(rows);
  if (!result.success) throw new Error(`Invalid operations for ${MTIME_FILE}`);
  return result.data;
}

export function parseCheckpoint(text: string): MtimeOperation[] {
  try {
    return schema.parse(JSON.parse(text)).operations;
  } catch {
    throw new InvalidCheckpoint(`Invalid or unsupported ${MTIME_FILE}`);
  }
}

/** Set union, including tombstones. An ID with two meanings is corruption,
 * never a tie for arrival order to break. */
export function unionOperations(...sources: MtimeOperation[][]): MtimeOperation[] {
  const byId = new Map<string, MtimeOperation>();
  for (const source of sources) {
    for (const { id, path, hash, kind, observed } of source) {
      const op = { id, path, hash, kind, observed: [...new Set(observed)].sort() };
      const previous = byId.get(id);
      if (previous && JSON.stringify(op) !== JSON.stringify(previous))
        throw new InvalidCheckpoint(`Conflicting operation ID in ${MTIME_FILE}`);
      byId.set(id, op);
    }
  }
  for (const op of byId.values()) {
    for (const id of op.observed) {
      const revoked = byId.get(id);
      // A sparse peer may omit a record. If present its meaning must agree.
      if (
        revoked &&
        (revoked.kind !== "revoke" || revoked.path !== op.path || revoked.hash !== op.hash)
      )
        throw new InvalidCheckpoint(`Invalid observation in ${MTIME_FILE}`);
    }
  }
  return [...byId.keys()].sort().map((id) => byId.get(id)!);
}

/** Read the committed blob. An absent path is empty, a failed read is not. */
export function checkpointAt(root: string, revision: string): string | null {
  const entry = git(root, ["ls-tree", revision, "--", MTIME_FILE]);
  if (
    entry.code !== 0 &&
    revision === "HEAD" &&
    git(root, ["rev-parse", "-q", "--verify", "HEAD"]).code === 1
  )
    return null; // No commits on this branch yet.
  if (entry.code !== 0)
    throw new Error(`Cannot inspect ${revision} for ${MTIME_FILE}: ${entry.stderr}`);
  if (!entry.stdout) return null;
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\s/.exec(entry.stdout);
  if (!blob) throw new InvalidCheckpoint(`${revision}:${MTIME_FILE} must be a regular file`);
  return checkpointBlob(root, blob[1]!);
}

export function checkpointBlob(root: string, id: string): string {
  let result;
  try {
    result = git(root, ["cat-file", "blob", id], { raw: true, strictUtf8: true });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new InvalidCheckpoint(`Invalid UTF-8 in ${MTIME_FILE}`);
  }
  if (result.code !== 0) throw new Error(`Cannot read ${MTIME_FILE}: ${result.stderr}`);
  return result.stdout;
}

/** False without a repository, and in a restricted view that hides it: there
 * `.git` is an empty directory or a device, which holds nothing to restore. */
function hasRepository(root: string): boolean {
  const entry = lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  if (!entry) return false;
  if (entry.isDirectory()) return existsSync(join(root, ".git", "HEAD"));
  return entry.isFile() || entry.isSymbolicLink();
}

/** An interrupted export may have published a complete file before the Git
 * commit failed. Only HEAD establishes recovery. Replaying into an existing
 * database is additive, including for the private hygiene projection. */
export function restoreCheckpoint(db: Database, root: string): void {
  if (!hasRepository(root)) return;
  const text = checkpointAt(root, "HEAD");
  if (text !== null) mergeOperations(db, unionOperations(parseCheckpoint(text)));
}
