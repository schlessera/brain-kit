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

type Env = Spawned["env"];

/** Programs that run the program their arguments name, and the shell words that do. */
const WRAPPERS = new Set(
  (
    "bwrap unshare env timeout setsid nice nohup prlimit systemd-run setpriv stdbuf ionice taskset " +
    "xargs sudo time exec command"
  ).split(" "),
);
/** Programs that run the command string after their `-c`. */
const SHELLS = new Set("sh bash dash zsh script su".split(" "));
/** Shell words that a command may follow directly. */
const KEYWORDS = new Set("if then else elif while until do ! { }".split(" "));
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

/** The CLI `word` names: a native program called `claude`, by path or, unless `PATH` is undefined, by name. */
function cli(word: string, PATH: string | undefined, cwd = process.cwd()): string | undefined {
  if (!/^claude(\.exe)?$/.test(basename(word))) return undefined;
  const path = word.includes("/")
    ? resolve(cwd, word)
    : PATH === undefined
      ? null
      : Bun.which(word, { PATH });
  return path && nativeProgram(path) ? path : undefined;
}

/**
 * The simple commands of a shell's command string, as their words. `args` are
 * `$0`, `$1` and so on. It reads quotes, separators, redirections, comments,
 * `$NAME` and substitutions, not functions, aliases or a script's own state.
 */
function shellCommands(script: string, args: readonly string[], env: Env): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined && !(words.length === 0 && KEYWORDS.has(word))) words.push(word);
    word = undefined;
  };
  const endCommand = () => {
    endWord();
    // Assignments before a command are what `env` takes.
    if (words.length) commands.push(/^\w+=/.test(words[0]!) ? ["env", ...words] : words);
    words = [];
  };
  const value = (name: string) => (/^\d+$/.test(name) ? args[Number(name)] : env[name]) ?? "";
  const token =
    /'([^']*)'|"((?:\\[^]|[^"\\])*)"|\\([^])|\$\{?(\w+|[@*])\}?|(\$\(|[`;&|()\n])|\d*[<>]+&?\s*[^\s;&|()]*|(\s+)|(#.*)|([^])/g;
  for (const [
    all,
    single,
    double,
    escaped,
    name,
    separator,
    space,
    comment,
    char,
  ] of script.matchAll(token)) {
    if (separator) endCommand();
    else if (space) endWord();
    else if (single !== undefined) word = (word ?? "") + single;
    else if (/^(\$|"\$)\{?[@*]/.test(all)) {
      endWord();
      words.push(...args.slice(1));
    } else if (double !== undefined) {
      const inner = double.search(/\$\(|`/);
      if (inner >= 0) commands.push(...shellCommands(double.slice(inner), args, env));
      word =
        (word ?? "") +
        double.replace(/\\([$`"\\])|\$\{?(\w+)\}?/g, (_, literal, name) => literal ?? value(name));
    } else if (name !== undefined) {
      // Unquoted, a value is split into words.
      const [head = "", ...rest] = value(name).split(/\s+/);
      if (head) word = (word ?? "") + head;
      for (const next of rest) {
        endWord();
        word = next;
      }
    } else if (escaped !== undefined) word = (word ?? "") + (escaped === "\n" ? "" : escaped);
    else if (comment !== undefined && word !== undefined) word += comment;
    else if (char !== undefined) word = (word ?? "") + char;
  }
  endCommand();
  return commands;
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

/** The CLI `words` start; a `wrapper` runs the program its arguments name. */
function startedBy(
  words: readonly string[],
  env: Env,
  cwd?: string,
  wrapper = WRAPPERS.has(basename(words[0] ?? "")),
): string | undefined {
  let PATH = env.PATH ?? "";
  let sandbox = false;
  // Past the wrapped program's name, a bare `claude` is one of its arguments; a path still counts.
  let named = false;
  // `command -v claude` only looks it up.
  if (words[0] === "command" && /^-[vV]/.test(words[1] ?? "")) return undefined;
  for (const [at, word] of words.entries()) {
    const name = basename(word);
    // The rest are a Bun's arguments, and that Bun has a guard of its own.
    if (word === process.execPath || name === "bun") return undefined;
    // The two values of bwrap's --setenv name no program.
    if (words[at - 1] === "--setenv") continue;
    if (words[at - 2] === "--setenv") {
      if (words[at - 1] === "PATH") PATH = word;
      continue;
    }
    if (word.startsWith("PATH=")) PATH = word.slice("PATH=".length);
    const found = cli(word, named ? undefined : PATH, cwd);
    if (found) {
      const versionOnly = words.length === at + 2 && words[at + 1] === "--version";
      return versionOnly || isolates(words.slice(0, at)) ? undefined : found;
    }
    if (SHELLS.has(name)) {
      const flag = words.findIndex((option, index) => index > at && /^-\w*c$/.test(option));
      const inner = { ...env, PATH };
      if (flag > 0 && !named && !isolates(words.slice(0, at)))
        for (const command of shellCommands(words[flag + 1] ?? "", words.slice(flag + 2), inner)) {
          const started = startedBy(command, inner, cwd);
          if (started) return started;
        }
      named ||= flag > 0 || !sandbox;
    } else if (at === 0 && !wrapper) return undefined;
    else if (WRAPPERS.has(name)) sandbox ||= name === "bwrap";
    // A path among bwrap's options is as likely what it mounts.
    else if (at > 0 && !(sandbox && word.includes("/")))
      named ||= Bun.which(word, { PATH }) !== null;
  }
  return undefined;
}

/**
 * The Claude Code CLI a spawn starts in this process's own view of the network
 * and /etc, or undefined: directly, behind {@link WRAPPERS} or in the command
 * string of one of {@link SHELLS}. The Agent SDK's spawn is `node:child_process`,
 * which under Bun is `Bun.spawn`; a worker launch names its command in the
 * bootstrap's environment. `--version` alone is no launch in this sense: it
 * prints and exits, with no model request and without running a managed key
 * helper. A Bun Shell command, and a script file or another program that starts
 * the CLI itself, are not seen.
 */
export function claudeLaunch({ cmd, env, cwd }: Spawned): string | undefined {
  const direct = startedBy(cmd, env, cwd);
  if (direct || !env.BRAIN_WORKER_LAUNCH) return direct;
  try {
    const { command } = JSON.parse(env.BRAIN_WORKER_LAUNCH) as { command?: unknown };
    // Whatever a worker is told to run may be a wrapper of the test's own.
    if (Array.isArray(command)) return startedBy(command.map(String), env, cwd, true);
  } catch {
    // Not a worker's launch record: its bootstrap will refuse it.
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
