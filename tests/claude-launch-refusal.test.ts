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

  test("the same behind any wrapper or in a shell's command string, by path or by name", () => {
    const { root, native, stub } = programs();
    const PATH = `${root}:/usr/bin:/bin`;
    const found = (cmd: string[], label: string, env: Record<string, string> = { PATH }) =>
      expect(starts(cmd, env), label).toBe(native);
    found(["env", "claude", "-p", "hi"], "ENV");
    found(["env", "-u", "HOME", "AGENT=odysseus", "claude", "-p", "hi"], "ENV_WITH_OPTIONS");
    found(["env", `PATH=${root}`, "claude", "-p", "hi"], "ENV_THAT_SETS_THE_PATH", { PATH: stub });
    found(["timeout", "10", "claude", "-p", "hi"], "TIMEOUT");
    found(["/usr/bin/nice", "-n", "5", "timeout", "-k", "1", "10", "claude", "-p"], "NESTED");
    found(["bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "claude", "-p"], "BWRAP_BY_NAME");
    found(["bwrap", "--setenv", "PATH", root, "claude"], "BWRAP_THAT_SETS_THE_PATH", {});
    found(["env", "sh", "-c", "claude -p hi"], "WRAPPED_SHELL");
    for (const [label, script] of Object.entries({
      BY_NAME: "claude -p hi",
      BY_PATH: `${native} -p hi`,
      QUOTED_PATH: `"${native}" -p 'hi; there'`,
      LATER: "cd /srv && true; claude -p hi | tail -1",
      AFTER_ASSIGNMENTS: "AGENT='of ithaca' MODE=1 claude -p hi",
      PATH_ASSIGNED: `PATH=${root} claude -p hi`,
      EXEC: "exec claude -p hi 2>/dev/null",
      CONDITION: "if ! claude -p hi; then exit 1; fi",
      SUBSTITUTED: 'answer="$(claude -p hi)"',
      WRAPPED: "timeout 10 claude -p hi",
      NESTED_SHELL: "bash -c 'claude -p hi'",
    }))
      found(["sh", "-c", script], `SHELL_${label}`);
    found(["bash", "-o", "pipefail", "-lc", "claude -p hi"], "SHELL_OPTIONS");
    found(["sh", "-c", 'exec "$@"', "sh", "claude", "-p", "hi"], "SHELL_ARGUMENTS");
    found(["sh", "-c", '"$CLI" -p hi'], "SHELL_VARIABLE", { PATH, CLI: native });
    expect(
      starts([process.execPath, "entry.ts"], { PATH, ...worker(["sh", "-c", "claude -p hi"]) }),
      "WORKER_SHELL",
    ).toBe(native);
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

    const onPath = { PATH: `${root}:/usr/bin:/bin` };
    none(["env", "claude", "-p"], "WRAPPED_STAND_IN", { PATH: `${stub}:${root}` });
    none(["timeout", "10", "claude", "--version"], "WRAPPED_VERSION", onPath);
    none(["timeout", "10", "grep", "-r", "claude", "/srv"], "WRAPPED_WORD", onPath);
    none(["bwrap", "--setenv", "AGENT", "claude", "true"], "A_VARIABLE", onPath);
    none([...offlineClaudeSandbox(scratch()), "sh", "-c", "claude -p"], "SHELL_INSIDE_IT", onPath);
    none(["sh", "-c", 'echo "$1"', "sh", "claude"], "SHELL_ARGUMENT_ONLY_PRINTED", onPath);
    for (const [label, script] of Object.entries({
      VERSION: "claude --version 2>&1",
      WORD: "echo claude; grep claude notes.md > claude",
      QUOTED: "echo 'x; claude -p hi'",
      LOOKUP: "command -v claude",
      COMMENT: "true # then claude -p hi",
    }))
      none(["sh", "-c", script], `SHELL_${label}`, onPath);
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
    probe: { requests: { spawn: number; shell: number; sdk: number }; received: string[] };
  };
  expect(bare.received, `MANAGED_ENDPOINT_RECEIVES_NOTHING\n${bare.output}`).toEqual([]);
  expect(bare.exit, bare.output).toBe(1);
  expect(bare.output, "EVERY_LAUNCH_REFUSED").toMatch(/^\s*3 fail$/m);
  expect(bare.output).toContain("CLAUDE_LAUNCH_OUTSIDE_ISOLATION");
  expect(bare.output, "THE_REFUSAL_NAMES_THE_WAY_IN").toMatch(
    /the host's \/etc\/claude-code is visible.*captureOffline.*offlineClaudeSuite/,
  );

  expect(suite.exit, `SUITE_STILL_RUNS_THE_CLI\n${suite.output}`).toBe(0);
  expect(suite.output).toContain("3 pass inside the offline isolation");
  expect(suite.received).toEqual([]);
  expect(probe.requests.spawn, "PROBE_STILL_RUNS_THE_CLI").toBeGreaterThan(0);
  expect(probe.requests.shell, "PROBE_STILL_RUNS_THE_CLI_IN_A_SHELL").toBeGreaterThan(0);
  expect(probe.requests.sdk, "PROBE_STILL_RUNS_THE_SDK").toBeGreaterThan(0);
  expect(probe.received).toEqual([]);
}, 180_000);
