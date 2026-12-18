/**
 * The rules a hosted agent worker's write areas follow, worded once.
 *
 * Internal to brain-kit: reached through
 * `@schlessera/brain-common/internal/worker-areas`, with no compatibility
 * promise (docs/decisions/public-export-boundary.md). Two packages state these
 * rules to the agent and neither may depend on the other: the ui-sdk's
 * sandbox note (`workerSandboxNote`) tells the agent before the turn starts,
 * and core's `brain` CLI refusal (`readOnlyBrainError`) tells it again when a
 * write hits the read-only brain. Both render from here, so the refusal
 * repeats the note's rule word for word (#1654).
 *
 * Each rule takes the area paths it names, so a caller renders it from the
 * paths it actually resolved rather than from a copy of them.
 */

import { join } from "node:path";

/** The brain's packaged commands precede the otherwise unchanged worker PATH. */
export function brainWorkerPath(brain: string, previous: string | undefined): string {
  return `${join(brain, "node_modules", ".bin")}:${previous ?? "/usr/local/bin:/usr/bin:/bin"}`;
}

/** Repo-relative persistent scratch directory: kept across turns, gitignored, the place to link. */
export const BRAIN_SCRATCH_DIR = ".brain/scratch";
/** Repo-relative directory for clones of other repositories; never indexed. */
export const BRAIN_WORKSPACES_DIR = "workspaces";
/** The places that make up a worker's turn temp. */
export const TURN_TEMP_PLACES = "`$BRAIN_WORKER_SCRATCH`, `/tmp` and the per-turn XDG directories";

/**
 * Turn temp is never linked: the reader cannot open it, and it is gone at turn
 * end. A turn is one answer, not the conversation, so a path made in an
 * earlier answer is gone too (#5707).
 */
export const TURN_TEMP_RULE =
  "It is deleted when the turn ends: use it for intermediate work only, and never link to a file there. Each answer is a new turn: nothing in turn temp survives into your next answer in this conversation, so a `/tmp` or `$BRAIN_WORKER_SCRATCH` path made earlier no longer exists. Recreate it, or put files a later answer needs in a persistent area.";

/** The turn-temp rule with the places it covers. */
export function turnTempRule(places: string = TURN_TEMP_PLACES): string {
  return `Turn temp is ${places}. ${TURN_TEMP_RULE}`;
}

/**
 * What a link may point at, and where a file the reader should open goes: a
 * file to keep or hand on lives in the brain, scratch holds previews and
 * share-and-forget output, and a scratch file the brain could not take is
 * kept by the owner with Keep in brain (#5704).
 */
export function linkRule(scratchDir: string | undefined): string {
  return scratchDir === undefined
    ? "A link in your answer must point into the brain."
    : `A link in your answer must point into the brain or \`${scratchDir}/\`. A file the user will keep or hand on belongs at a brain path. Put it in \`${scratchDir}/\` only when it is a preview, share-and-forget output or work in progress a later answer in this conversation needs, or when you cannot write it in the brain (a binary file, or a read-only brain); then link it there and tell the user to use **Keep in brain…** in the file viewer to keep it.`;
}

/** Why a direct write into a read-only brain fails, and the way to change it instead. */
export const READ_ONLY_BRAIN_RULE =
  "The brain is read-only here: change it through `write_file`, `edit_file` and the curated brain tools.";

/** Inspection never writes source, including installs/builds (#4295, #4298). */
export const WORKSPACES_READ_ONLY_REASON =
  "inspect mode; enable this session’s code-changes switch or request a managed worktree to write, install or build";
/** Conditional tool-result advice; it deliberately makes no path attribution. */
export const WORKSPACES_WRITE_REFUSAL =
  "If this write was under workspaces/, the checkout is read-only in this turn: switch on code changes for this session (applies from the next message) or use a managed worktree.";
