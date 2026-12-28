/** Shared by hosted proof, local preflight and no-install collision measurement. */
import { git } from "./lib/git";

export const PLAN_GIT = { error: "Cannot determine changed files: " } as const;

/** --no-renames includes BOTH sides of a rename; NUL delimiters retain spaces. */
export function changedFiles(
  root: string,
  base: string,
  head = "HEAD",
  mergeBase = true,
  working = false,
): string[] {
  if (!base || /^0+$/.test(base)) throw new Error("A reachable, nonzero diff base is required");
  const from = git(root, ["rev-parse", "--verify", `${base}^{commit}`], PLAN_GIT).trim();
  const to = git(root, ["rev-parse", "--verify", `${head}^{commit}`], PLAN_GIT).trim();
  const start = mergeBase ? git(root, ["merge-base", from, to], PLAN_GIT).trim() : from;
  const paths = git(root, ["diff", "--name-only", "--no-renames", "-z", start, to, "--"], PLAN_GIT)
    .split("\0")
    .filter(Boolean);
  if (working) {
    paths.push(
      ...git(root, ["diff", "--name-only", "--no-renames", "-z", to, "--"])
        .split("\0")
        .filter(Boolean),
    );
    paths.push(
      ...git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
        .split("\0")
        .filter(Boolean),
    );
  }
  return [...new Set(paths)].sort();
}
