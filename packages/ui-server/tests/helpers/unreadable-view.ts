/**
 * Lock one directory in a prepared maintenance output (#5700). A native
 * checkpoint, and the stage over it, carry the live directory's mode into
 * what the attribute walk and the worker read; the copied fixtures cannot
 * copy an unreadable directory, so the lock is applied after preparation.
 * The copied publish inventories the whole tree, where the native one reads
 * only the stage's changes, so the mode is restored before publication and
 * cleanup.
 */
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { PreparedWorkerOutput } from "../../../host-runtime/src/server/worker-native-output.js";

export function lockPreparedOutput(
  prepared: PreparedWorkerOutput,
  relative: string,
  mode = 0,
): PreparedWorkerOutput {
  const targets = [
    join(prepared.view.root, relative),
    join(prepared.output.source, relative),
  ].filter((target) => existsSync(target));
  for (const target of targets) chmodSync(target, mode);
  const unlock = () => {
    for (const target of targets) chmodSync(target, 0o755);
  };
  return {
    view: prepared.view,
    output: prepared.output,
    discardGit: () => prepared.discardGit(),
    publish: async () => {
      unlock();
      await prepared.publish();
    },
    publishLocked: async (lock) => {
      unlock();
      await prepared.publishLocked(lock);
    },
    cleanup: async () => {
      unlock();
      await prepared.cleanup();
    },
  };
}
