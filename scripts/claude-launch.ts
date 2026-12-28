/**
 * Whether a test process may start the Claude Code CLI, for the test guard
 * (`installNetworkGuard`, `scripts/test-network-guard.ts`); never imported by a
 * published package.
 *
 * A host's managed Claude Code settings beat a test's loopback base URL and
 * key, so a CLI started with the host's network and `/etc` can send a fixture
 * turn to a real model (#6105, #6119, #6509).
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { basename, resolve } from "node:path";
import { WSL_SYSTEM32, wslPolicyMasks } from "./measure/claude-runtime-isolation.ts";

/**
 * The file that marks `/etc/claude-code` as a test's own: a probe about managed
 * settings puts it beside those it stages in its private /etc. No host has it.
 */
export const TEST_MANAGED_SETTINGS = "brain-test-managed-settings";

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
  const managed = exists("/etc/claude-code") ? list("/etc/claude-code") : [];
  if (managed.length && !managed.includes(TEST_MANAGED_SETTINGS))
    return "the host's /etc/claude-code is visible";
  for (const path of wslPolicyMasks(exists)) {
    // `captureOffline` lays a test's stand-in System32 alone on an empty /mnt; a real drive holds more.
    const standIn =
      path === WSL_SYSTEM32 && `${list("/mnt/c")}/${list("/mnt/c/Windows")}` === "Windows/System32";
    if (!standIn && list(path).length) return `the Windows-side policy path ${path} is visible`;
  }
  return null;
}

interface Spawned {
  cmd: readonly string[];
  env: Readonly<Record<string, string | undefined>>;
  cwd?: string;
}

/** Programs that run the program their arguments name. */
const WRAPPERS = new Set(
  "bwrap unshare env sh bash timeout setsid nice nohup prlimit systemd-run".split(" "),
);
/** The first four bytes of an ELF or a Mach-O program; a fixture's stand-in `claude` is a script. */
const NATIVE = new Set(["7f454c46", "cffaedfe", "cafebabe"]);

function nativeProgram(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const magic = Buffer.alloc(4);
    readSync(fd, magic, 0, 4, 0);
    return NATIVE.has(magic.toString("hex"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The CLI `word` names: a native program called `claude`. Only a command's first word is looked up on PATH. */
function cli(word: string, first: boolean, { env, cwd }: Spawned): string | undefined {
  if (!/^claude(\.exe)?$/.test(basename(word))) return undefined;
  const path = word.includes("/")
    ? resolve(cwd ?? process.cwd(), word)
    : first
      ? Bun.which(word, { PATH: env.PATH ?? "" })
      : null;
  return path && nativeProgram(path) ? path : undefined;
}

/** Whether bwrap options leave what they start only loopback, and an /etc without the host's managed settings. */
function isolates(options: readonly string[]): boolean {
  const etc = options.lastIndexOf("/etc");
  return (
    options.includes("--unshare-net") &&
    ((/^--(ro-)?bind$/.test(options[etc - 2] ?? "") && options[etc - 1] !== "/etc") ||
      options[options.lastIndexOf("/etc/claude-code") - 1] === "--tmpfs")
  );
}

/**
 * The Claude Code CLI a spawn starts in this process's own view of the network
 * and /etc, or undefined. The Agent SDK's spawn is `node:child_process`, which
 * under Bun is `Bun.spawn`; a worker launch names its command in the bootstrap's
 * environment. `--version` alone is no launch in this sense: it prints and
 * exits, with no model request and without running a managed key helper.
 */
export function claudeLaunch(spawned: Spawned): string | undefined {
  const commands = [spawned.cmd];
  if (spawned.env.BRAIN_WORKER_LAUNCH) {
    try {
      const { command } = JSON.parse(spawned.env.BRAIN_WORKER_LAUNCH) as { command?: unknown };
      if (Array.isArray(command)) commands.push(command.map(String));
    } catch {
      // Not a worker's launch record: its bootstrap will refuse it.
    }
  }
  for (const [index, command] of commands.entries()) {
    const wrapped = index > 0 || WRAPPERS.has(basename(command[0] ?? ""));
    for (const [at, word] of command.entries()) {
      if (at > 0 && !wrapped) break;
      // The rest are a Bun's arguments, and that Bun has a guard of its own.
      if (word === process.execPath || basename(word) === "bun") break;
      const found = cli(word, at === 0, spawned);
      if (!found) continue;
      const rest = command.slice(at + 1);
      if ((rest.length === 1 && rest[0] === "--version") || isolates(command.slice(0, at))) break;
      return found;
    }
  }
  return undefined;
}

/** Why the guard refuses `spawned`, or undefined: it starts the CLI, and this process is not isolated. */
export function claudeLaunchRefusal(spawned: Spawned): string | undefined {
  const path = claudeLaunch(spawned);
  if (!path) return undefined;
  let gap: string | null;
  try {
    gap = isolationGap();
  } catch {
    gap = "this process's network interfaces cannot be read";
  }
  return gap === null
    ? undefined
    : `CLAUDE_LAUNCH_OUTSIDE_ISOLATION start the Claude Code CLI (${path}), whose turn could reach a real model: ${gap}. ` +
        "Run its probe with captureOffline (tests/helpers/provider-history.ts), or its test file with " +
        "offlineClaudeSuite (tests/helpers/offline-claude-suite.ts) (#6509)";
}
