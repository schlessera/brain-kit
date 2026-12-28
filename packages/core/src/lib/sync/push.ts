/** The one way a sync publishes main: `brain sync push`, a full sync and post-sync. */

import { droppedOperations } from "./mtime.js";
import { git, ORIGIN_MAIN } from "./git.js";

/**
 * Push the main branch to origin's main. Both are named in full, so a tag
 * called `main` cannot make the push ambiguous. Nothing is pushed while HEAD
 * lacks checkpoint operations its own history holds. Git records the new
 * remote head only through a `remote.origin.fetch` mapping, so a push that
 * succeeded records it here when there is none.
 */
export function pushBranch(root: string): { pushed: boolean; detail: string } {
  const dropped = droppedOperations(root);
  if (dropped) return { pushed: false, detail: dropped };
  const head = git(root, ["rev-parse", "-q", "--verify", "refs/heads/main"]);
  const result = git(root, ["push", "origin", "refs/heads/main:refs/heads/main"]);
  const detail = result.stderr || result.stdout;
  if (result.code !== 0) return { pushed: false, detail };
  if (head.stdout && git(root, ["config", "--get-all", "remote.origin.fetch"]).code !== 0)
    git(root, ["update-ref", ORIGIN_MAIN, head.stdout]);
  return { pushed: true, detail };
}
