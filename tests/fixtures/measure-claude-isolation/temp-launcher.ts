// A launcher for scripts/tests/measure-claude-isolation-signal.test.ts that
// relaunches `temp-child.ts` into the real isolation, bwrap included, so the
// test can stop the run with a real SIGTERM and look for the temp directory
// the child made (#6117 F3). No Claude CLI runs. Its private /etc is staged in
// the scratch directory it is given.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  hostIsolation,
  relaunchIsolated,
} from "../../../scripts/measure/claude-runtime-isolation.ts";

const scratch = process.argv[2]!;
const status = await relaunchIsolated(
  "measure-claude-usage.ts",
  [process.execPath, join(import.meta.dir, "temp-child.ts")],
  { ...hostIsolation, scratchRoot: () => scratch },
);
writeFileSync(join(scratch, "status"), String(status));
