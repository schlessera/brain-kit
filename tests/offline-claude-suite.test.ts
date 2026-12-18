/**
 * #6476: a test file that starts the Claude Code CLI runs its tests only once
 * the process has checked the isolation it was promised is real, from its own
 * network namespace and /etc, not from the flag that started it. Proved on
 * stand-in readings, so no namespace is needed.
 */
import { expect, test } from "bun:test";
import { isolationGap } from "./helpers/offline-claude-suite";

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

test("a WSL host's Windows-side policy left visible is a gap", () => {
  expect(gap(LOOPBACK, { "/etc/claude-code": [], [PROGRAM_FILES]: ["ClaudeCode"] })).toBe(
    `the Windows-side policy path ${PROGRAM_FILES} is visible`,
  );
});
