/**
 * #6476: a test file that starts the Claude Code CLI runs its tests only once
 * the process has checked the isolation it was promised is real, from its own
 * network namespace and /etc, not from the flag that started it. Proved on
 * stand-in readings, then in the sandbox the other tests lay around their own
 * probes (#6479).
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolationGap } from "../scripts/claude-launch";
import {
  offlineClaudeSandbox,
  offlineIsolation,
  UNREACHABLE_MANAGED_SETTINGS,
} from "./helpers/provider-history";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "odysseus-sandbox-"));
  roots.push(root);
  return root;
}

const DEV_HEADER =
  "Inter-|   Receive                            |  Transmit\n" +
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets\n";
const LOOPBACK = `${DEV_HEADER}    lo:       0       0    0    0    0     0          0         0        0       0\n`;
const WITH_ETH = `${LOOPBACK}  eth0:    1024       8    0    0    0     0          0         0      512       4\n`;
const PROGRAM_FILES = "/mnt/c/Program Files";

/** A process whose readings are `dev` for /proc/net/dev and `dirs` for each directory's entries. */
function gap(dev: string, dirs: Record<string, string[]>) {
  return isolationGap(
    () => dev,
    (path) => dirs[path] ?? [],
    (path) => path in dirs,
  );
}

test("only loopback, an empty /etc/claude-code and masked Windows policy is the isolation", () => {
  expect(gap(LOOPBACK, { "/etc/claude-code": [], [PROGRAM_FILES]: [] })).toBeNull();
  expect(gap(LOOPBACK, {}), "NO_CLAUDE_CODE_DIRECTORY_AT_ALL").toBeNull();
});

test("an interface besides loopback is a gap, named by count only", () => {
  expect(gap(WITH_ETH, { "/etc/claude-code": [] })).toBe("1 network interface(s) besides loopback");
});

test("the host's managed settings in /etc/claude-code are a gap", () => {
  expect(gap(LOOPBACK, { "/etc/claude-code": ["managed-settings.json"] })).toBe(
    "the host's /etc/claude-code is visible",
  );
});

test("managed settings a probe stages itself are no gap", () => {
  const staged = ["managed-settings.json", "brain-test-managed-settings"];
  expect(gap(LOOPBACK, { "/etc/claude-code": staged })).toBeNull();
  expect(gap(WITH_ETH, { "/etc/claude-code": staged }), "THE_NETWORK_STILL_COUNTS").not.toBeNull();
});

test("a WSL host's Windows-side policy left visible is a gap", () => {
  expect(gap(LOOPBACK, { "/etc/claude-code": [], [PROGRAM_FILES]: ["ClaudeCode"] })).toBe(
    `the Windows-side policy path ${PROGRAM_FILES} is visible`,
  );
});

test("the System32 captureOffline stands in is no gap, a real drive's is", () => {
  const SYSTEM32 = "/mnt/c/Windows/System32";
  const standIn = {
    "/mnt/c": ["Windows"],
    "/mnt/c/Windows": ["System32"],
    [SYSTEM32]: ["reg.exe"],
  };
  expect(gap(LOOPBACK, standIn)).toBeNull();
  expect(gap(LOOPBACK, { ...standIn, "/mnt/c": ["Program Files", "Windows"] })).toBe(
    `the Windows-side policy path ${SYSTEM32} is visible`,
  );
});

/** What a process started behind `prefix` reports as its own gap. */
async function gapBehind(prefix: string[]) {
  const program = `import { isolationGap } from ${JSON.stringify(join(import.meta.dir, "../scripts/claude-launch.ts"))};
console.log(JSON.stringify(isolationGap()));`;
  const child = Bun.spawn([...prefix, process.execPath, "--eval", program], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(exit, err || out).toBe(0);
  return JSON.parse(out) as string | null;
}

test("the sandbox a test lays around its own probe hides the managed settings of the host it runs on", async () => {
  expect(
    await gapBehind(
      offlineIsolation(scratch(), { hostManagedSettings: UNREACHABLE_MANAGED_SETTINGS }),
    ),
    "THE_STAND_IN_HOST_SHOWS_ITS_SETTINGS",
  ).toBe("the host's /etc/claude-code is visible");
  const root = scratch();
  expect(await gapBehind(offlineClaudeSandbox(root)), "NO_GAP_IN_THE_SANDBOX").toBeNull();
  expect(
    await gapBehind([...offlineClaudeSandbox(root), "--tmpfs", "/tmp"]),
    "FURTHER_MOUNTS_KEEP_IT_CLOSED",
  ).toBeNull();
}, 60_000);
