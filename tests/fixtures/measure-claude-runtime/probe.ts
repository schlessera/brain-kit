// Runs inside `captureOffline` (tests/helpers/provider-history.ts): no network
// but loopback, and a private /etc whose managed Claude Code settings point any
// CLI that reads them at an unreachable model. Relaunches the measurement into
// its own isolation, as a run started by hand does, through the same guarded
// relaunch, and records how it ended for
// scripts/tests/measure-claude-runtime-isolation-runtime.test.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { relaunchIsolated } from "../../../scripts/measure/claude-runtime-isolation.ts";

const scratch = process.argv[2]!;
const root = resolve(import.meta.dir, "../../..");
const out = join(scratch, "report.json");
const script = join(root, "scripts/measure/measure-claude-runtime.ts");
const exit = await relaunchIsolated(script, [
  process.execPath,
  "--no-env-file",
  script,
  "--only",
  "classifier-bypass",
  "--observations",
  "--out",
  out,
]);
let report: unknown = null;
try {
  report = JSON.parse(readFileSync(out, "utf8"));
} catch {
  // No report: the test reads the exit status and the null.
}
writeFileSync(join(scratch, "requests.json"), JSON.stringify({ exit, report }));
