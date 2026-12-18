/**
 * A test file whose tests start the installed or bundled Claude Code CLI runs
 * them only inside `captureOffline`'s isolation (#6476, #6477, #6478).
 *
 * A host's managed Claude Code settings (`/etc/claude-code`, or the Windows
 * side of a WSL host) beat a test's loopback `ANTHROPIC_BASE_URL` and key, so
 * on such a host a test that starts the CLI with the host's network and /etc
 * can send its turn to a real model (#6105, #6119). These tests keep their
 * model, the host bridge and the code under test in one process, so the whole
 * file runs isolated, not one probe:
 *
 *   const { describe, test, beforeAll } = offlineClaudeSuite(import.meta.path);
 *
 * Run as usual, the file registers one test of its own instead: it runs the
 * file again with `bun test` inside a network namespace with only loopback
 * and a private /etc without managed settings, the WSL policy masked, on a
 * stand-in host whose managed settings point at an unreachable model
 * (`offlineIsolation` with `UNREACHABLE_MANAGED_SETTINGS`), and passes when
 * every test there ran and passed. There, the registrars are Bun's own, once
 * the file has checked that the isolation it was promised is real.
 */
import * as bun from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { wslPolicyMasks } from "../../scripts/measure/claude-runtime-isolation.ts";
import { deadlineFactor, watchdogMs } from "../../scripts/test-deadlines.js";
import { inheritWorkspaceLease } from "../../scripts/workspace-lease.mjs";
import { offlineIsolation, UNREACHABLE_MANAGED_SETTINGS } from "./provider-history";

/** Names the file a run inside the isolation is for; set only by the run outside it. */
export const OFFLINE_SUITE_ENV = "BRAIN_OFFLINE_CLAUDE_SUITE";

/** Bun's default per-test cap for this repository (the packages' `test` scripts). */
const DEFAULT_TEST_TIMEOUT_MS = 30_000;

type Registrars = Pick<
  typeof bun,
  "describe" | "test" | "it" | "beforeAll" | "afterAll" | "beforeEach" | "afterEach"
>;

/** Accepts any registration (`test.concurrent(...)`, `describe.each(t)(...)`) and runs nothing. */
const inert: any = new Proxy(() => inert, { get: () => inert });

/**
 * Why the current process is not the isolation a run inside promises, or
 * null. Reads the process's own network namespace and /etc, not a flag.
 */
export function isolationGap(
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  list: (path: string) => string[] = readdirSync,
  exists: (path: string) => boolean = existsSync,
): string | null {
  const interfaces = read("/proc/net/dev")
    .split("\n")
    .slice(2)
    .map((line) => line.split(":")[0]!.trim())
    .filter(Boolean);
  if (interfaces.join(",") !== "lo")
    return `${interfaces.filter((name) => name !== "lo").length} network interface(s) besides loopback`;
  if (exists("/etc/claude-code") && list("/etc/claude-code").length)
    return "the host's /etc/claude-code is visible";
  for (const path of wslPolicyMasks(exists))
    if (list(path).length) return `the Windows-side policy path ${path} is visible`;
  return null;
}

/** The nearest directory above `file` with a bunfig.toml: where its package's tests run. */
function packageRoot(file: string): string {
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir))
    if (existsSync(join(dir, "bunfig.toml"))) return dir;
  throw new Error(`No bunfig.toml above ${file}`);
}

/** Reads `stream` as text as it arrives, so a reader can stop waiting and keep what came. */
function collect(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  const read = { text: "", done: Promise.resolve() };
  read.done = (async () => {
    for await (const chunk of stream) read.text += decoder.decode(chunk, { stream: true });
  })().catch(() => {});
  return read;
}

/** Runs `file` with `bun test` inside the isolation; the combined output and how it ended. */
async function runIsolated(file: string, budgetMs: number) {
  const root = resolve(import.meta.dir, "../..");
  const cwd = packageRoot(file);
  const factor = deadlineFactor();
  const scratch = mkdtempSync(join(tmpdir(), "odysseus-offline-suite-"));
  const isolation = offlineIsolation(scratch, {
    isolateManagedSettings: true,
    hostManagedSettings: UNREACHABLE_MANAGED_SETTINGS,
  });
  const argv = [
    // Each sandbox ends with its parent, so the watchdog's kill ends the run inside too.
    ...isolation.flatMap((arg) => (arg === "bwrap" ? [arg, "--die-with-parent"] : [arg])),
    process.execPath,
    "test",
    `./${relative(cwd, file)}`,
    "--timeout",
    String(DEFAULT_TEST_TIMEOUT_MS * factor),
    // A loaded run scales the explicit timeouts inside too (scripts/test-determinism.ts).
    ...(factor > 1 ? ["--preload", join(root, "scripts/test-deadline-preload.ts")] : []),
  ];
  const child = Bun.spawn(
    argv,
    inheritWorkspaceLease(
      {
        cwd,
        env: { ...process.env, [OFFLINE_SUITE_ENV]: file },
        stdout: "pipe",
        stderr: "pipe",
      },
      "pipe",
      true,
    ),
  );
  let stopped = false;
  const deadline = setTimeout(() => {
    stopped = true;
    child.kill();
  }, watchdogMs(budgetMs));
  try {
    const out = collect(child.stdout),
      err = collect(child.stderr);
    const exit = await child.exited;
    // A process the run left behind may hold its output open; keep what came.
    await Promise.race([Promise.all([out.done, err.done]), Bun.sleep(5_000)]);
    const note = stopped ? `\nstopped by the ${budgetMs} ms watchdog\n` : "";
    return { exit, output: `${out.text}${err.text}${note}` };
  } finally {
    clearTimeout(deadline);
    child.kill();
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The registrars `file` (its `import.meta.path`) defines its tests with. Run
 * as usual they register nothing, and one test runs the whole file inside the
 * isolation instead; `budgetMs` bounds that run, a watchdog well above the
 * file's own duration.
 */
export function offlineClaudeSuite(
  file: string,
  { budgetMs = 300_000 }: { budgetMs?: number } = {},
): Registrars {
  const inside = process.env[OFFLINE_SUITE_ENV];
  // A run inside never starts another: it is for exactly one file.
  if (inside !== undefined && inside !== file)
    throw new Error(`${basename(file)} was loaded by the offline run of ${inside}`);
  if (inside === file) {
    delete process.env[OFFLINE_SUITE_ENV];
    const gap = isolationGap();
    if (gap)
      throw new Error(
        `${basename(file)} starts the Claude Code CLI and runs only inside the offline isolation, but ${gap} (tests/helpers/offline-claude-suite.ts)`,
      );
    const { describe, test, it, beforeAll, afterAll, beforeEach, afterEach } = bun;
    return { describe, test, it, beforeAll, afterAll, beforeEach, afterEach };
  }
  bun.test(
    `${basename(file)} runs with only loopback and none of a host's managed Claude Code settings`,
    async () => {
      const { exit, output } = await runIsolated(file, budgetMs);
      bun.expect(exit, output).toBe(0);
      const passed = Number(/^\s*(\d+) pass$/m.exec(output)?.[1] ?? 0);
      bun.expect(passed, output).toBeGreaterThan(0);
      bun.expect(output, output).toMatch(/^\s*0 fail$/m);
      console.log(`${basename(file)}: ${passed} pass inside the offline isolation`);
    },
    budgetMs + 10_000,
  );
  return {
    describe: inert,
    test: inert,
    it: inert,
    beforeAll: inert,
    afterAll: inert,
    beforeEach: inert,
    afterEach: inert,
  };
}
