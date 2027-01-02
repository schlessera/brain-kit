import { expect, test } from "bun:test";
import { join, relative, resolve } from "node:path";
import { deadlineFactor, watchdogMs } from "../../scripts/test-deadlines.js";
import { inheritWorkspaceLease } from "../../scripts/workspace-lease.mjs";

const ROOT = resolve(import.meta.dir, "../..");
const BELOW_TMP = ROOT.startsWith("/tmp/");

/**
 * bwrap options that follow a test's own `--tmpfs /tmp`: they put the checkout
 * back, read-only, when that private `/tmp` has just covered it. The probe the
 * sandbox starts lives in the checkout, so without them it is missing (#6712).
 * For a checkout anywhere else they are empty and the sandbox is unchanged.
 */
export function checkoutOverPrivateTmp(): string[] {
  return BELOW_TMP ? ["--ro-bind", ROOT, ROOT] : [];
}

/**
 * Runs the one case of `file` whose full name matches `only` in a child `bun
 * test` that sees this checkout below `parent`, a directory the child has to
 * itself, and fails unless exactly that case ran and passed. `caseMs` is the
 * case's own timeout.
 */
export async function runCaseWithCheckoutBelow(
  parent: "/opt" | "/tmp",
  file: string,
  only: string,
  { caseMs = 30_000, env = {} }: { caseMs?: number; env?: Record<string, string> } = {},
): Promise<void> {
  const moved = join(parent, "odysseus-checkout");
  const factor = deadlineFactor();
  const child = Bun.spawn(
    [
      ...["bwrap", "--unshare-net", "--die-with-parent", "--dev-bind", "/", "/"],
      ...["--tmpfs", parent, "--bind", ROOT, moved, "--chdir", moved],
      ...[process.execPath, "test", `./${relative(ROOT, resolve(ROOT, file))}`],
      ...["--timeout", String(caseMs * factor), "-t", only],
      // A loaded run scales the explicit timeouts inside too (scripts/test-determinism.ts).
      ...(factor > 1 ? ["--preload", join(moved, "scripts/test-deadline-preload.ts")] : []),
    ],
    inheritWorkspaceLease(
      { cwd: ROOT, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" },
      "pipe",
      true,
    ),
  );
  const watchdog = setTimeout(() => child.kill(), watchdogMs(caseMs + 30_000));
  try {
    const [out, err, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, `THE_CASE_PASSES_THERE\n${out}${err}`).toBe(0);
    expect(`${out}${err}`, "ONE_CASE_RAN").toMatch(/^\s*1 pass$/m);
  } finally {
    clearTimeout(watchdog);
    child.kill();
  }
}

/**
 * Bun's `test`, for a case that needs a fixture outside every temp area the
 * product knows, `/var/tmp` included, so `hostFixtureDir` cannot serve it in a
 * checkout below `/tmp` (#6712). There the case runs alone with the same
 * checkout mounted below `/opt`; anywhere else it is an ordinary test. `file`
 * is the test file's `import.meta.path` and `suite` the names of the `describe`
 * blocks around the case, joined by a space.
 */
export function testOutsideTempAreas(file: string, suite: string) {
  return (name: string, run: () => void | Promise<unknown>, caseMs = 30_000): void => {
    if (!BELOW_TMP) return void test(name, run, caseMs);
    const only = `^${`${suite} ${name}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
    test(name, () => runCaseWithCheckoutBelow("/opt", file, only, { caseMs }), caseMs + 40_000);
  };
}
