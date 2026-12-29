/** #1710: a trusted outer sandbox leaves /proc as the worker launcher needs it, whichever uid runs it. */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OUTER_SANDBOX } from "./helpers/outer-sandbox";
import { offlineClaudeSandbox, offlineIsolation, privateTmp } from "./helpers/provider-history";

/** Every mount at or below /proc, with its options, in one process's view. */
const procMounts = (mountinfo: string) =>
  mountinfo
    .trim()
    .split("\n")
    .map((line) => line.split(" "))
    .filter((field) => field[4] === "/proc" || field[4]!.startsWith("/proc/"))
    .map((field) => field[4]);

async function inside(sandbox: readonly string[], ...command: string[]) {
  const child = Bun.spawn([...sandbox, ...command], { stdout: "pipe", stderr: "pipe" });
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, exit };
}

for (const [name, sandbox] of [
  ["OUTER_SANDBOX", () => OUTER_SANDBOX],
  ["captureOffline's isolation", (scratch: string) => offlineIsolation(scratch)],
  [
    "the Claude CLI's sandbox with a private /tmp",
    (scratch: string) => [...offlineClaudeSandbox(scratch), ...privateTmp(scratch)],
  ],
] as const)
  test(`${name} adds no mount over /proc, and a nested sandbox gets a fresh one`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "odysseus-outer-sandbox-"));
    try {
      const outer = sandbox(scratch);
      const view = await inside(outer, "cat", "/proc/self/mountinfo");
      expect(view.exit, view.err).toBe(0);
      expect(procMounts(view.out), "OUTER_SANDBOX_COVERS_NO_PROC_PATH").toEqual(
        procMounts(readFileSync("/proc/self/mountinfo", "utf8")),
      );
      // The launcher's own namespace step (`workerCommand`, worker-launcher.ts).
      const nested = await inside(
        outer,
        ...["bwrap", "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/"],
        ...["--proc", "/proc", "--dev", "/dev", "cat", "/proc/self/status"],
      );
      expect(nested.exit, `NESTED_SANDBOX_GETS_A_FRESH_PROC: ${nested.err}`).toBe(0);
      expect(nested.out, "NESTED_PROC_SHOWS_ITS_OWN_PIDS").toMatch(/^Pid:\t[1-3]$/m);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
