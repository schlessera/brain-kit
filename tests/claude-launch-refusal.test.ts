/**
 * #6509: the test guard refuses a test that starts the Claude Code CLI outside
 * the offline isolation, before the CLI starts. Proved on a stand-in host whose
 * managed settings name a recording loopback endpoint.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeLaunch } from "../scripts/claude-launch";
import { watchdogMs } from "../scripts/test-deadlines.js";
import { offlineClaudeSandbox, offlineIsolation } from "./helpers/provider-history";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "odysseus-claude-launch-"));
  roots.push(root);
  return root;
}

describe("what counts as a launch of the CLI", () => {
  /** A native program called `claude`, and a script called the same. */
  function programs() {
    const root = scratch();
    copyFileSync("/bin/true", join(root, "claude"));
    const stub = mkdtempSync(join(root, "stub-"));
    writeFileSync(join(stub, "claude"), "#!/bin/sh\n", { mode: 0o755 });
    return { root, native: join(root, "claude"), script: join(stub, "claude"), stub };
  }
  const starts = (cmd: string[], env: Record<string, string> = {}, cwd?: string) =>
    claudeLaunch({ cmd, env, cwd });
  const worker = (command: string[]) => ({
    BRAIN_WORKER_LAUNCH: JSON.stringify({ brainPath: "/srv/ithaca", command }),
  });

  test("the program itself, a wrapper that runs it and a worker told to run it", () => {
    const { root, native } = programs();
    const turn = ["-p", "Who waits on Ithaca?"];
    expect(starts([native, ...turn]), "BY_PATH").toBe(native);
    expect(starts(["./claude", ...turn], {}, root), "RELATIVE_TO_ITS_CWD").toBe(native);
    expect(starts(["claude", ...turn], { PATH: root }), "ON_ITS_OWN_PATH").toBe(native);
    expect(starts([native, "auth", "status"]), "A_COMMAND_THAT_READS_SETTINGS").toBe(native);
    expect(starts(["unshare", "--net", native, "auth", "status"]), "NO_NETWORK_ALONE").toBe(native);
    expect(starts(["/bin/sh", "-c", 'exec "$0"', native]), "BY_A_SHELL").toBe(native);
    expect(
      starts(["bwrap", "--unshare-net", "--bind", "/", "/", native, ...turn]),
      "A_SANDBOX_WITH_THE_HOST_ETC",
    ).toBe(native);
    const entry = [process.execPath, "/srv/ithaca/worker-entry.ts"];
    expect(starts(entry, worker([native, ...turn])), "BY_A_WORKER").toBe(native);
    expect(starts(entry, worker(["/srv/ithaca/wrapper", native])), "BY_A_WORKER_WRAPPER").toBe(
      native,
    );
  });

  test("not a stand-in script, --version, a mention, or a sandbox that isolates it", () => {
    const { root, native, script, stub } = programs();
    const none = (cmd: string[], label: string, env: Record<string, string> = {}) =>
      expect(starts(cmd, env), label).toBeUndefined();
    none([script, "-p", "hi"], "STAND_IN_SCRIPT");
    none(["claude", "-p", "hi"], "STAND_IN_ON_PATH", { PATH: `${stub}:${root}` });
    none([native, "--version"], "VERSION_ONLY");
    none(["rtk", "hook", "claude"], "A_WORD", { PATH: root });
    none(["cp", native, "/srv/ithaca"], "A_FILE_ARGUMENT");
    none([process.execPath, "probe.ts", native], "AN_ARGUMENT_OF_A_GUARDED_BUN");
    none(["bwrap", "--bind", "/", "/", process.execPath, "probe.ts", native], "THE_SAME_IN_BWRAP");
    none([...offlineClaudeSandbox(scratch()), native, "auth", "status"], "THE_OFFLINE_SANDBOX");
    none([process.execPath, "entry.ts"], "ANOTHER_WORKER", worker(["/bin/true"]));
  });
});

/** The stand-in host has a network namespace of its own, so any port is free. */
const PORT = 4180;
interface Run {
  exit: number;
  output: string;
  received: string[];
}

test("a test that starts the CLI outside the isolation fails before any request; inside it runs", async () => {
  const root = scratch();
  const out = join(root, "report.json");
  const child = Bun.spawn(
    [
      ...offlineIsolation(root, {
        hostManagedSettings: {
          apiKeyHelper: "echo odysseus-managed-helper-key",
          env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`, CLAUDE_CODE_MAX_RETRIES: "0" },
        },
      }),
      process.execPath,
      "--preload",
      join(import.meta.dir, "../scripts/test-network-child-preload.ts"),
      join(import.meta.dir, "fixtures/claude-launch/host.ts"),
      out,
      String(PORT),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const deadline = setTimeout(() => child.kill(), watchdogMs(170_000));
  try {
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(exit, stderr || stdout).toBe(0);
  } finally {
    clearTimeout(deadline);
    child.kill();
  }
  const { bare, suite, probe } = JSON.parse(readFileSync(out, "utf8")) as {
    bare: Run;
    suite: Run;
    probe: { requests: { spawn: number; sdk: number }; received: string[] };
  };
  expect(bare.received, `MANAGED_ENDPOINT_RECEIVES_NOTHING\n${bare.output}`).toEqual([]);
  expect(bare.exit, bare.output).toBe(1);
  expect(bare.output, "BOTH_LAUNCHES_REFUSED").toMatch(/^\s*2 fail$/m);
  expect(bare.output).toContain("CLAUDE_LAUNCH_OUTSIDE_ISOLATION");
  expect(bare.output, "THE_REFUSAL_NAMES_THE_WAY_IN").toMatch(
    /the host's \/etc\/claude-code is visible.*captureOffline.*offlineClaudeSuite/,
  );

  expect(suite.exit, `SUITE_STILL_RUNS_THE_CLI\n${suite.output}`).toBe(0);
  expect(suite.output).toContain("2 pass inside the offline isolation");
  expect(suite.received).toEqual([]);
  expect(probe.requests.spawn, "PROBE_STILL_RUNS_THE_CLI").toBeGreaterThan(0);
  expect(probe.requests.sdk, "PROBE_STILL_RUNS_THE_SDK").toBeGreaterThan(0);
  expect(probe.received).toEqual([]);
}, 180_000);
