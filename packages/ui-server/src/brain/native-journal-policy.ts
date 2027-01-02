/** Frozen per-turn retention rules over metadata from a sealed native root. */
import { isWithin } from "@schlessera/brain-common/internal/safe-path";
import ignore, { type Ignore } from "ignore";
import { NativeJournalPrivateRead } from "./native-journal-read.js";
import {
  INDEX_FAMILY_PATHS as INDEX_FAMILY_PATHS_LEAF,
  INDEX_PUBLICATION_COPY,
  journalMetadataOnlyPath as journalMetadataOnlyPathLeaf,
} from "./journal-index-paths.js";

export { INDEX_PUBLICATION_COPY };
export const INDEX_FAMILY_PATHS = INDEX_FAMILY_PATHS_LEAF;
export function journalMetadataOnlyPath(path: string): boolean {
  return journalMetadataOnlyPathLeaf(path);
}

type Entry = { path: string; kind: "file" | "symlink" | "directory" | "other"; bytes: number };
type Rule = { directory: string; matcher: Ignore };
const IGNORE_LIMIT = 1024 * 1024;
const IGNORE_READ_BATCH = 8;

/** Git internals are excluded except the existing raw HEAD/refs coverage. */
export function journalPathScope(
  path: string,
  ordinaryWorkspaces = false,
): { scope: string; local: string; refs: boolean } | null {
  const segments = path.split("/");
  const scope =
    !ordinaryWorkspaces && segments[0] === "workspaces" && segments.length > 1
      ? segments.slice(0, 2).join("/")
      : "";
  const local = scope ? segments.slice(2).join("/") : path;
  const parts = local.split("/");
  const git = parts.indexOf(".git");
  if (git < 0) return { scope, local, refs: false };
  if (
    git !== 0 ||
    !(
      (parts.length === 2 && ["HEAD", "packed-refs"].includes(parts[1]!)) ||
      (parts[1] === "refs" && parts.length > 2)
    )
  )
    return null;
  return { scope, local, refs: true };
}

export async function freezeNativeJournalPolicy(
  entries: Iterable<Entry>,
  read: (path: string, maximum: number, deferPrivate: boolean) => Promise<Buffer>,
  covered: readonly string[] = [],
  options: {
    workspaces?: boolean;
    ordinaryWorkspaces?: boolean;
    /** The caller restricts each checkout in `refusedCheckouts` instead of refusing them all. */
    isolateCheckouts?: boolean;
    signal?: AbortSignal;
  } = {},
) {
  const receiptCoverage = new Set<string>();
  const excluded = (path: string) =>
    (options.workspaces === false && isWithin("workspaces", path)) ||
    (receiptCoverage.size > 0 && [...receiptCoverage].some((root) => isWithin(root, path)));
  const rules = new Map<string, Map<string, Ignore>>();
  /** Checkouts whose own rules could not be taken, with why. Nothing beneath one is ignored. */
  const refusedCheckouts = new Map<string, string>();
  const admitted = new Set(covered);
  // Metadata is already indexed. Only ignore files are read here; no baseline
  // content, object hashes or per-turn content manifest is produced.
  const locationOf = (path: string) => journalPathScope(path, options.ordinaryWorkspaces);
  const batch: { path: string; scope: string; directory: string }[] = [];
  async function loadRules() {
    // Limit both open files and buffers. All direct reads finish before
    // starting a fixed-UID reader, which needs its own temporary reservation.
    const results = await Promise.allSettled(
      batch.map(async ({ path }) => read(path, IGNORE_LIMIT, true)),
    );
    for (const [index, result] of results.entries()) {
      options.signal?.throwIfAborted();
      const { path, scope, directory } = batch[index]!;
      if (result.status === "rejected" && !(result.reason instanceof NativeJournalPrivateRead))
        throw result.reason;
      const bytes =
        result.status === "fulfilled" ? result.value : await read(path, IGNORE_LIMIT, false);
      const group = rules.get(scope) ?? new Map<string, Ignore>();
      group.set(directory, ignore().add(bytes.toString("utf8")));
      rules.set(scope, group);
    }
    batch.length = 0;
  }
  for (const entry of entries) {
    options.signal?.throwIfAborted();
    if (excluded(entry.path)) continue;
    const location = locationOf(entry.path);
    if (!location || location.refs) continue;
    if (location.local.split("/").at(-1) !== ".gitignore") continue;
    if (entry.kind !== "file" || entry.bytes > IGNORE_LIMIT) {
      const cause = "Native journal ignore rules require a bounded regular file.";
      // The brain's own rules decide every path's coverage; a checkout's only its own.
      if (!options.isolateCheckouts || !location.scope) throw new Error(cause);
      refusedCheckouts.set(location.scope, `${cause} (${entry.path})`);
      continue;
    }
    batch.push({
      path: entry.path,
      scope: location.scope,
      directory: location.local.slice(0, Math.max(0, location.local.lastIndexOf("/"))),
    });
    if (batch.length === IGNORE_READ_BATCH) await loadRules();
  }
  if (batch.length) await loadRules();
  options.signal?.throwIfAborted();
  function ignored(path: string): boolean {
    const location = locationOf(path);
    if (!location) return true;
    if (location.refs || admitted.has(path) || refusedCheckouts.has(location.scope)) return false;
    const group = rules.get(location.scope);
    if (!group) return false;
    const active: Rule[] = [];
    let directory = "";
    const components = location.local.split("/");
    // A directory ignored by its parent's rules cannot be resurrected by a
    // descendant .gitignore. Evaluate each ancestor before the final file.
    for (let count = 1; count <= components.length; count++) {
      // A file can only match rules from its own ancestors, root first.
      const matcher = group.get(directory);
      if (matcher) active.push({ directory, matcher });
      const candidate = directory
        ? directory + "/" + components[count - 1]
        : components[count - 1]!;
      directory = candidate;
      let excluded = false;
      for (const rule of active) {
        const relative = rule.directory ? candidate.slice(rule.directory.length + 1) : candidate;
        if (!relative) continue;
        const match = rule.matcher.test(relative + (count < components.length ? "/" : ""));
        if (match.ignored) excluded = true;
        else if (match.unignored) excluded = false;
      }
      if (excluded) return true;
    }
    return false;
  }
  return {
    ignored,
    excluded,
    refusedCheckouts: refusedCheckouts as ReadonlyMap<string, string>,
    excludeCheckout(path: string) {
      receiptCoverage.add(path);
    },
    location: locationOf,
    cover(paths: readonly string[]) {
      for (const path of paths) admitted.add(path);
    },
  };
}
