/**
 * Minimal worker-side runtime constants and turn-temp pressure formatting
 * shared by worker entrypoints without pulling in host-side launcher, relay,
 * or sandbox orchestration modules (#6300).
 */
import type { TurnTempSpace } from "@schlessera/brain-ui-sdk/internal";
import { mib } from "./worker-state-limits.js";

/** Concrete first-party worker boundary; not an optional exec wrapper. */
export const WORKER_SCRATCH = "/tmp/brain-worker-scratch";

/**
 * Where a worker's private runtime-state tmpfs is mounted inside its sandbox
 * (#1625). Only that worker's mount namespace holds it.
 *
 * @experimental Backend toolkit (#6814); may change before 1.0.
 */
export const WORKER_STATE = "/tmp/brain-worker-state";

/**
 * Where a strict worker reads its turn's data tree (#2848): the startup
 * documents plus this turn's own committed applications, with the turn's
 * search index at `.brain-index/`. Fixed, so the sandbox note naming it stays
 * byte-identical from turn to turn.
 */
export const WORKER_DATA_ROOT = "/tmp/brain-worker-data";

/** Where the relay directory appears inside a restricted worker. */
export const WORKER_INFERENCE_DIR = "/run/brain-inference";
export const WORKER_INFERENCE_SOCKET = `${WORKER_INFERENCE_DIR}/relay.sock`;

/** What the worker bootstrap sets so a tool's network reaches the turn proxy; a tool spawn must keep them. */
export const WORKER_EGRESS_TRANSPORT_ENV = Object.freeze([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "GIT_SSH_COMMAND",
]);

/** The share of the turn-temp allowance past which the agent is warned once (#1703). */
const TURN_TEMP_WARN_RATIO = 0.8;

/** The out-of-space message: names the limit and the tool that frees it. */
function turnTempFullMessage(allowanceBytes: number, tool: string): string {
  return (
    `Turn temp is full: its ${mib(allowanceBytes)} allowance (\`/tmp\`, \`$BRAIN_WORKER_SCRATCH\` and the XDG directories) ` +
    "is used up, so writes there fail with `ENOSPC` (`No space left on device`). " +
    `Free space with \`${tool}\`: \`action: "usage"\` lists what is large, \`action: "purge"\` removes what you no longer need. ` +
    "Files your answer already links are kept for promotion; put a large deliverable in persistent scratch instead."
  );
}

/**
 * What to tell the agent about its turn temp after a step (#1703): once when
 * it passes `TURN_TEMP_WARN_RATIO` of the allowance, and once each time it
 * fills up. Computed from the allowance the worker's `/tmp` is mounted with.
 * `tool` is the `turn_temp` tool's name as the agent sees it.
 */
export function createTurnTempPressure(allowanceBytes: number, tool: string) {
  let warned = false,
    full = false;
  return (space: Pick<TurnTempSpace, "usedBytes" | "freeBytes">): string | undefined => {
    if (space.freeBytes < 4096) {
      if (full) return undefined;
      full = warned = true;
      return turnTempFullMessage(allowanceBytes, tool);
    }
    full = false;
    const fill = space.usedBytes / allowanceBytes;
    if (warned || fill < TURN_TEMP_WARN_RATIO) return undefined;
    warned = true;
    return (
      `Turn temp is ${Math.floor(fill * 100)}% full: ${mib(space.usedBytes)} of its ${mib(allowanceBytes)} allowance ` +
      "(`/tmp`, `$BRAIN_WORKER_SCRATCH` and the XDG directories). When it is full, writes there fail with `ENOSPC`. " +
      `Call \`${tool}\` with \`action: "usage"\` to see what is large, then \`action: "purge"\` to free what you no longer need; ` +
      "files your answer already links are kept and promoted at turn end."
    );
  };
}
