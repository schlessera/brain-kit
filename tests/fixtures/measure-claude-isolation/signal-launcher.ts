// A launcher for scripts/tests/measure-claude-isolation-signal.test.ts, run as
// its own process so the test can send it a real signal. Its relaunch is the
// real one, signal handling included, except the spawn: that starts nothing and
// returns a child that exits only when the launcher forwards it a signal. No
// bwrap and no Claude CLI run. It prints the staged private /etc, then waits.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  hostIsolation,
  relaunchIsolated,
} from "../../../scripts/measure/claude-runtime-isolation.ts";

const scratch = process.argv[2]!;
const status = await relaunchIsolated("measure-claude-usage.ts", ["measure-claude-usage.ts"], {
  ...hostIsolation,
  which: () => "/usr/bin/bwrap",
  scratchRoot: () => scratch,
  exists: () => false,
  spawn(argv) {
    let settle!: (status: number) => void;
    const exited = new Promise<number>((resolve) => (settle = resolve));
    console.log(argv[argv.indexOf("--ro-bind") + 1]);
    return {
      exited,
      kill(signal) {
        writeFileSync(join(scratch, "forwarded"), signal);
        settle(143);
      },
    };
  },
});
writeFileSync(join(scratch, "status"), String(status));
