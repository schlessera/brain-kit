// The isolation `measure-claude-runtime.ts` runs in (#6070).
//
// The script points the real Claude CLI at a scripted model on loopback, with
// bogus credentials. A host's managed Claude Code settings (an `env` block or
// an `apiKeyHelper` in `/etc/claude-code/managed-settings.json`) apply to every
// CLI process and win over that environment, and on such a host a run once sent
// its turns to a real model. So the script runs whole inside the isolation
// `captureOffline` (`tests/helpers/provider-history.ts`) gives a probe: a
// private network namespace with only loopback (`bwrap --unshare-net`), and a
// private `/etc` without the host's managed settings. The namespace wraps the
// whole script, not each CLI process, because the CLI must reach the scripted
// model's loopback port: the model, every CLI process and the production
// backend's worker share one namespace.
//
// The script never measures outside it. Started by hand it relaunches itself
// inside; without `bwrap` it refuses before it starts anything, and a process
// that says it is inside but cannot show it refuses too.

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

/** Carries the nonce a relaunched process must find again in its private `/etc`. */
export const ISOLATION_ENV = "BRAIN_MEASURE_CLAUDE_ISOLATION";

/** The file, present only in the private `/etc`, that holds the nonce. */
export const ISOLATION_MARKER = "brain-measure-claude-isolation";

/**
 * Basic OS and account resolution files the private `/etc` keeps from the
 * host's, the same list `captureOffline` keeps. Nothing of the host's managed
 * CLI policy is among them.
 */
const HOST_ETC_FILES = [
  "passwd",
  "group",
  "nsswitch.conf",
  "os-release",
  "localtime",
  "hosts",
  "resolv.conf",
] as const;

/** The exit status of a run that refused to measure. */
export const REFUSED = 2;

/** What a refused run prints: the cause, and what keeps the run safe. */
function isolationRefusal(cause: string): string {
  return (
    `measure-claude-runtime: refusing to measure: ${cause}. ` +
    "Every Claude CLI process this script starts must run in a private network namespace " +
    "with only loopback and without this host's managed Claude Code settings, which could " +
    "otherwise send its turns to a real model. Start it as " +
    "`bun scripts/measure/measure-claude-runtime.ts`, with bubblewrap (bwrap) installed and " +
    `without ${ISOLATION_ENV} set, and it isolates itself (#6070).`
  );
}

/**
 * Stages a private `/etc` in `scratch`: an empty `claude-code` directory, an
 * empty bind target for each kept host file, and the marker holding `nonce`.
 * Returns its path.
 */
function stagePrivateEtc(scratch: string, nonce: string): string {
  const etc = join(scratch, "etc");
  mkdirSync(join(etc, "claude-code"), { recursive: true });
  for (const name of HOST_ETC_FILES) writeFileSync(join(etc, name), "");
  writeFileSync(join(etc, ISOLATION_MARKER), nonce);
  return etc;
}

/**
 * The argv that runs `command` in `cwd` inside the isolation: the private
 * `/etc` over the host's, with only the kept host files bound back, in a new
 * network namespace.
 */
export function isolatedArgv(
  bwrap: string,
  etc: string,
  cwd: string,
  command: readonly string[],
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
    ...HOST_ETC_FILES.flatMap((name) => ["--ro-bind-try", `/etc/${name}`, `/etc/${name}`]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--chdir",
    cwd,
    ...command,
  ];
}

/**
 * Why `argv` would not start the isolation, or null when it would. The
 * relaunch spawns nothing this refuses: it must start bwrap, unshare the
 * network first, and lay a private directory over `/etc`.
 */
export function isolationArgvProblem(argv: readonly string[]): string | null {
  if (basename(argv[0] ?? "") !== "bwrap") return "its command does not start bwrap";
  if (argv[1] !== "--unshare-net") return "its command does not unshare the network";
  const etc = argv.findIndex((arg, i) => arg === "--ro-bind" && argv[i + 2] === "/etc");
  // Binding the host's own /etc over itself hides nothing.
  if (etc < 0 || resolve(argv[etc + 1]!) === "/etc")
    return "its command does not hide this host's /etc";
  return null;
}

/** What a process can see of its own isolation. */
export interface IsolationView {
  env: Record<string, string | undefined>;
  /** The marker in this process's `/etc`, or null when there is none. */
  marker(): string | null;
  /** The network interfaces this process has. */
  interfaces(): string[];
}

/**
 * Why this process is not inside the isolation, or null when it is: it was
 * relaunched with a nonce, its `/etc` holds the marker with that same nonce
 * (only the private `/etc` has one), and it has no network but loopback.
 */
export function isolationFault(view: IsolationView): string | null {
  const nonce = view.env[ISOLATION_ENV];
  if (!nonce) return "this process was not started inside its isolation";
  if (view.marker() !== nonce)
    return "its private /etc is not in place, so this host's managed Claude Code settings could apply";
  const open = view.interfaces().filter((name) => name !== "lo");
  if (open.length > 0) return `it has a network other than loopback (${open.join(", ")})`;
  return null;
}

export interface IsolationDeps {
  view: IsolationView;
  which(name: string): string | null;
  spawn(
    argv: string[],
    options: { cwd: string; env: Record<string, string | undefined> },
  ): {
    exited: Promise<number>;
  };
  log(line: string): void;
  cwd(): string;
}

const hostIsolation: IsolationDeps = {
  view: {
    env: process.env,
    marker() {
      try {
        return readFileSync(join("/etc", ISOLATION_MARKER), "utf8");
      } catch {
        return null;
      }
    },
    interfaces: () => Object.keys(networkInterfaces()),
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
};

/**
 * Starts `command` again inside the isolation and returns its exit status,
 * or refuses, spawning nothing, when bwrap is missing or the argv would not
 * isolate it.
 */
export async function relaunchIsolated(
  command: readonly string[],
  deps: IsolationDeps = hostIsolation,
): Promise<number> {
  const bwrap = deps.which("bwrap");
  if (!bwrap) {
    deps.log(isolationRefusal("bwrap (bubblewrap) is not installed"));
    return REFUSED;
  }
  const scratch = mkdtempSync(join(tmpdir(), "measure-claude-isolation-"));
  try {
    const nonce = randomUUID();
    const cwd = deps.cwd();
    const argv = isolatedArgv(bwrap, stagePrivateEtc(scratch, nonce), cwd, command);
    const problem = isolationArgvProblem(argv);
    if (problem) {
      deps.log(isolationRefusal(problem));
      return REFUSED;
    }
    return await deps.spawn(argv, {
      cwd,
      env: { ...deps.view.env, [ISOLATION_ENV]: nonce },
    }).exited;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Runs `measure` only inside the isolation. A process started without it
 * relaunches `command` inside and returns that run's status; one that says
 * it is inside but cannot show it refuses. Neither measures.
 */
export async function inIsolation(
  command: readonly string[],
  measure: () => Promise<number>,
  deps: IsolationDeps = hostIsolation,
): Promise<number> {
  if (deps.view.env[ISOLATION_ENV] === undefined) return relaunchIsolated(command, deps);
  const fault = isolationFault(deps.view);
  if (fault) {
    deps.log(isolationRefusal(fault));
    return REFUSED;
  }
  return measure();
}
