// Runs inside `captureOffline` (tests/helpers/provider-history.ts): no network
// but loopback, and a private /etc whose managed Claude Code settings point any
// CLI that reads them at an unreachable model. Starts the keyless usage
// measurement as a hand run would, without the isolation's variables, so its
// own entry relaunches it into its isolation, and records how it ended for
// scripts/tests/measure-claude-usage-isolation-runtime.test.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const scratch = process.argv[2]!;
const root = resolve(import.meta.dir, "../../..");
const out = join(scratch, "report.json");
const run = Bun.spawn(
  [
    process.execPath,
    "--no-env-file",
    join(root, "scripts/measure/measure-claude-usage.ts"),
    "--out",
    out,
  ],
  { cwd: root, stdout: "ignore", stderr: "pipe" },
);
const [stderr, exit] = await Promise.all([new Response(run.stderr).text(), run.exited]);
let report: unknown = null;
try {
  report = JSON.parse(readFileSync(out, "utf8"));
} catch {
  // No report: the test reads the exit status, the stderr tail and the null.
}
writeFileSync(
  join(scratch, "requests.json"),
  JSON.stringify({ exit, report, stderr: stderr.slice(-2000) }),
);
