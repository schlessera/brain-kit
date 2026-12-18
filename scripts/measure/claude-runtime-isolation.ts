// The isolation every keyless Claude measurement runs in (#6070, #6105).
//
// These scripts point the real Claude CLI at a scripted model on loopback, with
// bogus credentials. A host's managed Claude Code settings (an `env` block or
// an `apiKeyHelper` in `/etc/claude-code/managed-settings.json`) apply to every
// CLI process and win over that environment, and on such a host a run once sent
// its turns to a real model. So each script runs whole inside the isolation
// `captureOffline` (`tests/helpers/provider-history.ts`) gives a probe: a
// private network namespace with only loopback (`bwrap --unshare-net`), and a
// private `/etc` without the host's managed settings. The namespace wraps the
// whole script, not each CLI process, because the CLI must reach the scripted
// model's loopback port: the model, every CLI process and the production
// backend's worker share one namespace.
//
// Under WSL the CLI also reads managed policy from the Windows side, which the
// `--bind / /` root would leave visible: files in
// `/mnt/c/Program Files/ClaudeCode`, and the registry keys
// `HKLM\SOFTWARE\Policies\ClaudeCode` and `HKCU\SOFTWARE\Policies\ClaudeCode`,
// which it queries by running `/mnt/c/Windows/System32/reg.exe`. The isolation
// lays an empty tmpfs over each of `/mnt/c/Program Files` and
// `/mnt/c/Windows/System32` that exists (`wslPolicyMasks`). It masks those
// parents rather than the policy directory or `reg.exe`: bwrap creates a
// missing mount point on the host's own root, and a tmpfs cannot cover a
// single file. A CLI that cannot start `reg.exe` treats the registry policy as
// absent and carries on, as it does on a host without one (#6117).
//
// A relaunched script gets its own `TMPDIR` inside the launcher's staged
// directory, so the temp directories it makes go with that directory when the
// run ends, even when a forwarded signal ends bwrap and `--die-with-parent`
// kills the script before its own cleanup runs (#6117).
//
// A script never measures outside it. Started by hand it relaunches itself
// inside (`enterIsolation`); without `bwrap` it refuses before it starts
// anything, and a process that says it is inside but cannot show it refuses
// too. Scripts that need a real model by design do not use it, and say so in
// their headers.

import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

/** Carries the nonce a relaunched process must find again in its private `/etc`. */
export const ISOLATION_ENV = "BRAIN_MEASURE_CLAUDE_ISOLATION";

/**
 * The file, present only in the private `/etc`, that holds its record: the
 * nonce, then the launcher's network namespace, which a relaunched process
 * must show it does not share. The namespace is read only from here, never
 * from the environment, which anything can set.
 */
export const ISOLATION_MARKER = "brain-measure-claude-isolation";

/** The marker's record: the run's nonce, then its launcher's network namespace, one per line. */
function markerRecord(nonce: string, launcherNetns: string): string {
  return `${nonce}\n${launcherNetns}\n`;
}

/**
 * Basic OS and account resolution files the private `/etc` keeps from the
 * host's, the same list `captureOffline` keeps. Nothing of the host's managed
 * CLI policy is among them.
 */
const HOST_ETC_FILES: readonly string[] = [
  "passwd",
  "group",
  "nsswitch.conf",
  "os-release",
  "localtime",
  "hosts",
  "resolv.conf",
];

/**
 * Host `/etc` directories the private `/etc` keeps: `alternatives` holds the
 * links distribution tools resolve through (`/usr/bin/cc` points at
 * `/etc/alternatives/cc`), so without it the enforcement fixture cannot build.
 * Nothing of the host's managed CLI policy is in it.
 */
const HOST_ETC_DIRS: readonly string[] = ["alternatives"];

/** Every host `/etc` entry the private `/etc` binds back, files first. */
const HOST_ETC_KEPT: readonly string[] = [...HOST_ETC_FILES, ...HOST_ETC_DIRS];

/** The WSL directory that holds the Windows-side managed policy directory. */
export const WSL_PROGRAM_FILES = "/mnt/c/Program Files";

/**
 * The WSL directory that holds `reg.exe`, which the CLI runs, at this fixed
 * path, to read the Windows registry's managed policy.
 */
export const WSL_SYSTEM32 = "/mnt/c/Windows/System32";

/**
 * The Windows-side policy paths a Claude CLI process must not see, among
 * `WSL_PROGRAM_FILES` and `WSL_SYSTEM32`: each that exists. Empty off WSL.
 * `captureOffline` (`tests/helpers/provider-history.ts`) lays the same masks.
 */
export function wslPolicyMasks(exists: (path: string) => boolean): string[] {
  return [WSL_PROGRAM_FILES, WSL_SYSTEM32].filter((path) => exists(path));
}

/** The exit status of a run that refused to measure. */
export const REFUSED = 2;

/** Names each staged directory after its launcher, so a later run can sweep a dead one's. */
const SCRATCH_PREFIX = "measure-claude-isolation-";

/** What a refused run prints: the cause, and what keeps the run safe. */
function isolationRefusal(script: string, cause: string): string {
  const name = basename(script);
  return (
    `${name}: refusing to measure: ${cause}. ` +
    "Every Claude CLI process this script starts must run in a private network namespace " +
    "with only loopback and without this host's managed Claude Code settings, which could " +
    "otherwise send its turns to a real model. Start it as " +
    `\`bun scripts/measure/${name}\`, with bubblewrap (bwrap) installed and ` +
    `without ${ISOLATION_ENV} set, and it isolates itself (#6070).`
  );
}

/**
 * Stages a private `/etc` in `scratch`: an empty `claude-code` directory, an
 * empty bind target for each kept host file, and the marker recording `nonce`
 * and the launcher's network namespace. Returns its path.
 */
function stagePrivateEtc(scratch: string, nonce: string, launcherNetns: string): string {
  const etc = join(scratch, "etc");
  mkdirSync(join(etc, "claude-code"), { recursive: true });
  for (const name of HOST_ETC_FILES) writeFileSync(join(etc, name), "");
  for (const name of HOST_ETC_DIRS) mkdirSync(join(etc, name));
  writeFileSync(join(etc, ISOLATION_MARKER), markerRecord(nonce, launcherNetns));
  return etc;
}

/**
 * The argv that runs `command` in `cwd` inside the isolation: the private
 * `/etc` over the host's, with only the kept host files bound back, an empty
 * tmpfs over each of `masks`, in a new network namespace. An explicit `--`
 * ends bwrap's options, so nothing in `command` is read as one.
 */
export function isolatedArgv(
  bwrap: string,
  etc: string,
  cwd: string,
  command: readonly string[],
  masks: readonly string[] = [],
): string[] {
  return [
    bwrap,
    "--unshare-net",
    "--die-with-parent",
    "--bind",
    "/",
    "/",
    "--ro-bind",
    etc,
    "/etc",
    ...HOST_ETC_KEPT.flatMap((name) => ["--ro-bind-try", `/etc/${name}`, `/etc/${name}`]),
    ...masks.flatMap((path) => ["--tmpfs", path]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--chdir",
    cwd,
    "--",
    ...command,
  ];
}

/** The bwrap options the isolation uses, with how many arguments each takes. */
const SANDBOX_OPTIONS: ReadonlyMap<string, number> = new Map([
  ["--unshare-net", 0],
  ["--die-with-parent", 0],
  ["--bind", 2],
  ["--ro-bind", 2],
  ["--ro-bind-try", 2],
  ["--tmpfs", 1],
  ["--proc", 1],
  ["--dev", 1],
  ["--chdir", 1],
]);

/** The options among them that mount something; the last argument is where. */
const MOUNTS = new Set(["--bind", "--ro-bind", "--ro-bind-try", "--tmpfs", "--proc", "--dev"]);

const isEtc = (path: string) => path === "/etc" || path.startsWith("/etc/");

/** Whether `path` is `root` or lies under it. */
const within = (path: string, root: string) =>
  path === root || path.startsWith(root === "/" ? "/" : `${root}/`);

/**
 * Why `argv` would not start the isolation, or null when it would. The
 * relaunch spawns nothing this refuses. It reads every sandbox option up to
 * the explicit `--` that starts the command: bwrap must unshare the network
 * first and never share it again, and lay a private directory over `/etc`
 * that nothing after it mounts over again, except each kept host file bound
 * back onto itself. Each of `masks` must be laid as an empty tmpfs, and no
 * mount after a tmpfs may land on it, above it or under it, which would undo
 * it. Any option the isolation does not use is refused too.
 */
export function isolationArgvProblem(
  argv: readonly string[],
  masks: readonly string[] = [],
): string | null {
  if (basename(argv[0] ?? "") !== "bwrap") return "its command does not start bwrap";
  if (argv[1] !== "--unshare-net") return "its command does not unshare the network";
  const boundary = argv.indexOf("--", 1);
  if (boundary < 0 || boundary === argv.length - 1)
    return "its command does not end its sandbox options with -- before the command";
  const mounts: Array<{ option: string; args: string[] }> = [];
  for (let i = 1; i < boundary;) {
    const option = argv[i]!;
    if (option === "--share-net") return "its command shares the network again";
    const arity = SANDBOX_OPTIONS.get(option);
    if (arity === undefined)
      return `its command passes bwrap an option the isolation does not use (${option})`;
    if (i + arity >= boundary) return `its command ends ${option} without its arguments`;
    const args = argv.slice(i + 1, i + 1 + arity);
    if (MOUNTS.has(option)) {
      if (!args.at(-1)!.startsWith("/")) return `its command mounts at a relative path (${option})`;
      mounts.push({ option, args });
    }
    i += 1 + arity;
  }
  // The private /etc: the first read-only bind onto /etc, from anywhere but the host's own /etc.
  const etc = mounts.findIndex((m) => m.option === "--ro-bind" && resolve(m.args[1]!) === "/etc");
  if (etc < 0 || isEtc(resolve(mounts[etc]!.args[0]!)))
    return "its command does not hide this host's /etc";
  const laid: string[] = [];
  for (const [index, { option, args }] of mounts.entries()) {
    const destination = resolve(args.at(-1)!);
    if (index !== etc) {
      if (destination === "/" && index > etc)
        return "its command mounts over / after its private /etc";
      const kept =
        index > etc &&
        option === "--ro-bind-try" &&
        resolve(args[0]!) === destination &&
        HOST_ETC_KEPT.includes(destination.slice("/etc/".length));
      if (isEtc(destination) && !kept)
        return `its command mounts ${destination} other than through its private /etc`;
    }
    const undone = laid.find((mask) => within(destination, mask) || within(mask, destination));
    if (undone) return `its command mounts ${destination} after masking ${undone}`;
    if (option === "--tmpfs") laid.push(destination);
  }
  const missing = masks.find((mask) => !laid.includes(resolve(mask)));
  if (missing !== undefined) return `its command does not mask ${missing}`;
  return null;
}

/** What a process can see of its own isolation. */
export interface IsolationView {
  env: Record<string, string | undefined>;
  /** The marker's record in this process's `/etc`, or null when there is none. */
  marker(): string | null;
  /** This process's network namespace (`/proc/self/ns/net`), or null when unreadable. */
  netns(): string | null;
  /**
   * Every network link in this process's namespace, addressed or not, or null
   * when unreadable. Read from `/proc/self/net/dev`, which follows the reading
   * process's namespace; `/sys/class/net` under the `--bind / /` root still
   * shows the host's.
   */
  links(): string[] | null;
}

/** The first header line of a `/proc/<pid>/net/dev` table. */
const NET_DEV_TITLES = /^Inter-\|\s*Receive\s*\|\s*Transmit\s*$/;
/** The second header line: the interface column, then eight receive and eight transmit counters. */
const NET_DEV_COLUMNS =
  /^\s*face\s*\|bytes\s+packets\s+errs\s+drop\s+fifo\s+frame\s+compressed\s+multicast\|bytes\s+packets\s+errs\s+drop\s+fifo\s+colls\s+carrier\s+compressed\s*$/;
/** A device row: a name the kernel allows (no space, colon or slash), a colon, then sixteen counters. */
const NET_DEV_ROW = /^\s*([^\s:/]+):\s*\d+(?:\s+\d+){15}\s*$/;

/**
 * The link names in a `/proc/<pid>/net/dev` table, one per device row, or
 * null when the table is not the kernel's shape: both header lines as it
 * prints them, then only rows of a name, a colon and sixteen counters.
 */
export function netDevLinks(table: string): string[] | null {
  const lines = table.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const [titles, columns, ...rows] = lines;
  if (!NET_DEV_TITLES.test(titles ?? "") || !NET_DEV_COLUMNS.test(columns ?? "")) return null;
  const names: string[] = [];
  for (const row of rows) {
    const device = NET_DEV_ROW.exec(row);
    if (!device) return null;
    names.push(device[1]!);
  }
  return names;
}

const NAMESPACE = /^net:\[\d+\]$/;

/**
 * Why this process is not inside the isolation, or null when it is: it was
 * relaunched with a nonce, its `/etc` holds the marker recording that same
 * nonce (only the private `/etc` has one), its network namespace is a
 * readable one other than the launcher's the marker records, and that
 * namespace has exactly one link, loopback. An observation it cannot read
 * refuses.
 */
export function isolationFault(view: IsolationView): string | null {
  const nonce = view.env[ISOLATION_ENV];
  if (!nonce) return "this process was not started inside its isolation";
  const [marked, launcher = ""] = (view.marker() ?? "").split("\n");
  if (marked !== nonce)
    return "its private /etc is not in place, so this host's managed Claude Code settings could apply";
  const own = view.netns() ?? "";
  if (!NAMESPACE.test(launcher) || !NAMESPACE.test(own))
    return "its network namespace cannot be told apart from its launcher's";
  if (own === launcher) return "it shares its launcher's network namespace";
  const links = view.links();
  if (!links || links.length === 0) return "its network links cannot be read";
  const open = links.filter((name) => name !== "lo");
  if (open.length > 0) return `it has a network other than loopback (${open.join(", ")})`;
  if (links.length !== 1) return "it lists its loopback link more than once";
  return null;
}

/**
 * The isolation's own variable in `env`, for a process inside it to hand on
 * to a child it starts with a cleared environment, so the child can show it
 * is inside too. The rest of the proof is in the private `/etc`, which the
 * child must see as well.
 */
export function isolationEnvironment(
  env: Record<string, string | undefined> = process.env,
): Array<[string, string]> {
  const nonce = env[ISOLATION_ENV];
  return nonce === undefined ? [] : [[ISOLATION_ENV, nonce]];
}

/** The relaunched process, as its launcher handles it. */
export interface IsolatedChild {
  exited: Promise<number>;
  kill(signal: NodeJS.Signals): void;
}

export interface IsolationDeps {
  view: IsolationView;
  which(name: string): string | null;
  spawn(
    argv: string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ): IsolatedChild;
  log(line: string): void;
  cwd(): string;
  /** The argv that starts `script` again with this run's runtime flags and arguments. */
  command(script: string): string[];
  /** Ends this process with `status`. */
  exit(status: number): never;
  /** Where a launcher stages its private `/etc`. */
  scratchRoot(): string;
  /** This process's id, which names the directory it stages. */
  pid: number;
  /** Whether the process with this id still runs. */
  alive(pid: number): boolean;
  /** Calls `handler` with each stopping signal this process receives, until the returned function is called. */
  onSignal(handler: (signal: NodeJS.Signals) => void): () => void;
  /** Whether `path` exists. Asked only of `WSL_PROGRAM_FILES` and `WSL_SYSTEM32`. */
  exists(path: string): boolean;
}

const STOPPING_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export const hostIsolation: IsolationDeps = {
  view: {
    env: process.env,
    marker() {
      try {
        return readFileSync(join("/etc", ISOLATION_MARKER), "utf8");
      } catch {
        return null;
      }
    },
    netns() {
      try {
        return readlinkSync("/proc/self/ns/net");
      } catch {
        return null;
      }
    },
    links() {
      try {
        return netDevLinks(readFileSync("/proc/self/net/dev", "utf8"));
      } catch {
        return null;
      }
    },
  },
  which: (name) => Bun.which(name),
  spawn: (argv, { cwd, env }) =>
    Bun.spawn(argv, {
      cwd,
      env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }),
  log: (line) => console.error(line),
  cwd: () => process.cwd(),
  command: (script) => [process.execPath, ...process.execArgv, script, ...process.argv.slice(2)],
  exit: (status) => process.exit(status),
  scratchRoot: () => tmpdir(),
  pid: process.pid,
  alive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM: it runs, as someone else.
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  },
  onSignal(handler) {
    for (const signal of STOPPING_SIGNALS) process.on(signal, handler);
    return () => {
      for (const signal of STOPPING_SIGNALS) process.off(signal, handler);
    };
  },
  exists: (path) => existsSync(path),
};

/**
 * Removes the private `/etc` a launcher left behind when it was killed
 * outright (a SIGKILL skips every cleanup): a staged directory named after a
 * process that no longer runs. Best effort; one it cannot remove stays.
 */
function sweepStaleScratch(deps: IsolationDeps): void {
  const root = deps.scratchRoot();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const owner = new RegExp(`^${SCRATCH_PREFIX}(\\d+)-`).exec(name);
    if (!owner) continue;
    const pid = Number(owner[1]);
    if (pid === deps.pid || deps.alive(pid)) continue;
    try {
      rmSync(join(root, name), { recursive: true, force: true });
    } catch {
      // Not this run's to remove.
    }
  }
}

/**
 * Starts `command`, which runs `script`, again inside the isolation and
 * returns its exit status, or refuses, spawning nothing, when bwrap is
 * missing, this process's network namespace is unreadable, or the argv
 * would not isolate it. A stopping signal is forwarded to the child. The
 * child's `TMPDIR` is a directory beside its private `/etc`; both are removed
 * once the child has exited, however it ends.
 */
export async function relaunchIsolated(
  script: string,
  command: readonly string[],
  deps: IsolationDeps = hostIsolation,
): Promise<number> {
  const bwrap = deps.which("bwrap");
  if (!bwrap) {
    deps.log(isolationRefusal(script, "bwrap (bubblewrap) is not installed"));
    return REFUSED;
  }
  const launcherNetns = deps.view.netns();
  if (!launcherNetns || !NAMESPACE.test(launcherNetns)) {
    deps.log(isolationRefusal(script, "this process cannot read its own network namespace"));
    return REFUSED;
  }
  sweepStaleScratch(deps);
  let child: IsolatedChild | undefined;
  // No await separates this from the spawn below, so a signal is never handled without a child.
  const stopForwarding = deps.onSignal((signal) => child?.kill(signal));
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(deps.scratchRoot(), `${SCRATCH_PREFIX}${deps.pid}-`));
    const nonce = randomUUID();
    const cwd = deps.cwd();
    const masks = wslPolicyMasks(deps.exists);
    const etc = stagePrivateEtc(scratch, nonce, launcherNetns);
    const temp = join(scratch, "tmp");
    mkdirSync(temp);
    const argv = isolatedArgv(bwrap, etc, cwd, command, masks);
    const problem = isolationArgvProblem(argv, masks);
    if (problem) {
      deps.log(isolationRefusal(script, problem));
      return REFUSED;
    }
    child = deps.spawn(argv, {
      cwd,
      env: { ...deps.view.env, [ISOLATION_ENV]: nonce, TMPDIR: temp },
    });
    return await child.exited;
  } finally {
    stopForwarding();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The first thing a keyless measurement script runs. It returns only inside
 * the isolation. Started outside it, it relaunches `script` inside and ends
 * this process with that run's status; claimed but not shown, it refuses and
 * ends this process with `REFUSED`. Neither measures.
 */
export async function enterIsolation(
  script: string,
  deps: IsolationDeps = hostIsolation,
): Promise<void> {
  if (deps.view.env[ISOLATION_ENV] === undefined)
    deps.exit(await relaunchIsolated(script, deps.command(script), deps));
  const fault = isolationFault(deps.view);
  if (fault) {
    deps.log(isolationRefusal(script, fault));
    deps.exit(REFUSED);
  }
}
