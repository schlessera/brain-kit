import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { mergeOperations, type MtimeOperation } from "./mtime-operations.js";
import { git } from "./sync/git.js";

export const MTIME_FILE = ".mtime-acknowledgements.json";

const operation = z
  .object({
    id: z.string().uuid(),
    path: z
      .string()
      .refine(
        (path) =>
          !path.includes("\0") &&
          path.split("/").every((part) => part && part !== "." && part !== ".."),
      ),
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    kind: z.enum(["accept", "revoke"]),
    observed: z.array(z.string().uuid()),
  })
  .strict();
const schema = z.object({ version: z.literal(1), operations: z.array(operation) }).strict();

export function parseCheckpoint(text: string): MtimeOperation[] {
  try {
    return schema.parse(JSON.parse(text)).operations;
  } catch {
    throw new Error(`Invalid or unsupported ${MTIME_FILE}`);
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
        throw new Error(`Conflicting operation ID in ${MTIME_FILE}`);
      byId.set(id, op);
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
  if (!blob) throw new Error(`${revision}:${MTIME_FILE} must be a regular file`);
  const result = git(root, ["cat-file", "blob", blob[1]], true);
  if (result.code !== 0) throw new Error(`Cannot read ${revision}:${MTIME_FILE}: ${result.stderr}`);
  return result.stdout;
}

/** An interrupted export may have published a complete file before the Git
 * commit failed. Only HEAD establishes recovery. Replaying into an existing
 * database is additive, including for the private hygiene projection. */
export function restoreCheckpoint(db: Database, root: string): void {
  if (!existsSync(join(root, ".git"))) return;
  const text = checkpointAt(root, "HEAD");
  if (text !== null) mergeOperations(db, unionOperations(parseCheckpoint(text)));
}
