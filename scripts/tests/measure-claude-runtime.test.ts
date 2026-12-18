/**
 * The keyless Claude measurements measure only in isolation (#6070, #6105,
 * #6107), proved without starting a process: each test builds an argv, reads
 * a staged directory or a script's source, serves a loopback model in this
 * process, or runs the dispatch with a spawn that only records. The tests that
 * start a process are `measure-claude-isolation-signal.test.ts` (a launcher,
 * no CLI), for the real CLI against a managed setting,
 * `measure-claude-runtime-isolation-runtime.test.ts`, and, for the real CLI
 * against a recording `reg.exe`, `measure-claude-registry-isolation-runtime.test.ts`.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import {
  enterIsolation,
  ISOLATION_ENV,
  ISOLATION_MARKER,
  isolatedArgv,
  isolationArgvProblem,
  isolationEnvironment,
  isolationFault,
  netDevLinks,
  REFUSED,
  WSL_PROGRAM_FILES,
  WSL_SYSTEM32,
  type IsolatedChild,
  type IsolationDeps,
} from "../measure/claude-runtime-isolation.ts";
import {
  caseVerdict,
  scriptedModel,
  type TurnObservation,
} from "../measure/measure-claude-runtime.ts";

const SCRIPT = "/srv/ithaca/scripts/measure/measure-claude-runtime.ts";
const ARGS = ["--only", "classifier-bypass"];
const LAUNCHER_NETNS = "net:[4026531840]";
const OWN_NETNS = "net:[4026532613]";
const PID = 4242;
/**
 * The variable that once carried the launcher's namespace. Nothing may read it
 * (#6107 review F6): the namespace is recorded in the private /etc instead.
 */
const ENV_LAUNCHER_NETNS = "BRAIN_MEASURE_CLAUDE_LAUNCHER_NETNS";
/** The private /etc's marker record: the run's nonce, then its launcher's namespace. */
const record = (nonce: string, launcherNetns: string) => `${nonce}\n${launcherNetns}\n`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function scratchRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "measure-isolation-unit-"));
  roots.push(root);
  return root;
}

/** What `deps.exit` throws in place of ending the test process. */
class Exited extends Error {
  constructor(readonly status: number) {
    super(`exited ${status}`);
  }
}

interface Spawned {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  etc: string;
  /** The private /etc as the spawned process would find it, read while it exists. */
  etcEntries: string[];
  managedEntries: string[];
  marker: string;
  /** Whether the child's TMPDIR existed when it was spawned. */
  tempStaged: boolean;
  killed: NodeJS.Signals[];
}

/** A host whose spawn records what it was handed and starts nothing. */
function host(
  options: {
    env?: Record<string, string | undefined>;
    bwrap?: string | null;
    marker?: string | null;
    netns?: string | null;
    links?: string[] | null;
    /** The relaunched child's status; "on-signal" exits 143 only once a signal is forwarded. */
    exit?: number | "on-signal";
    /** The Windows-side paths that exist on this host. */
    windows?: string[];
    alive?: (pid: number) => boolean;
  } = {},
) {
  const root = scratchRoot();
  const spawned: Spawned[] = [];
  const logs: string[] = [];
  const asked: string[] = [];
  const handlers = new Set<(signal: NodeJS.Signals) => void>();
  const deps: IsolationDeps = {
    view: {
      env: options.env ?? { PATH: "/usr/bin:/bin" },
      marker: () => options.marker ?? null,
      netns: () => (options.netns === undefined ? LAUNCHER_NETNS : options.netns),
      links: () => (options.links === undefined ? ["lo"] : options.links),
    },
    which: (name) =>
      name === "bwrap" ? (options.bwrap === undefined ? "/usr/bin/bwrap" : options.bwrap) : null,
    spawn(argv, { cwd, env }): IsolatedChild {
      const bind = argv.indexOf("--ro-bind");
      const etc = bind < 0 ? "" : argv[bind + 1]!;
      const record: Spawned = {
        argv,
        cwd,
        env,
        etc,
        etcEntries: etc ? readdirSync(etc).sort() : [],
        managedEntries: etc ? readdirSync(`${etc}/claude-code`) : [],
        marker: etc ? readFileSync(`${etc}/${ISOLATION_MARKER}`, "utf8") : "",
        tempStaged: env.TMPDIR !== undefined && existsSync(env.TMPDIR),
        killed: [],
      };
      spawned.push(record);
      let settle!: (status: number) => void;
      const exited = new Promise<number>((resolve) => (settle = resolve));
      if (options.exit !== "on-signal") settle(options.exit ?? 0);
      return {
        exited,
        kill(signal) {
          record.killed.push(signal);
          settle(143);
        },
      };
    },
    log: (line) => logs.push(line),
    cwd: () => "/srv/ithaca",
    command: (script) => ["/opt/bun/bin/bun", script, ...ARGS],
    exit(status) {
      throw new Exited(status);
    },
    scratchRoot: () => root,
    pid: PID,
    alive: options.alive ?? (() => true),
    onSignal(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    exists(path) {
      asked.push(path);
      return (options.windows ?? []).includes(path);
    },
  };
  /** Runs the entry; "inside" when it returned, the status it ended with otherwise. */
  async function enter(): Promise<number | "inside"> {
    try {
      await enterIsolation(SCRIPT, deps);
      return "inside";
    } catch (error) {
      if (error instanceof Exited) return error.status;
      throw error;
    }
  }
  return { deps, root, spawned, logs, asked, handlers, enter };
}

/** The isolation's argv for `etc`, `cwd` and this file's command, as the relaunch builds it. */
function isolation(etc: string, masks: string[] = []): string[] {
  return [
    "/usr/bin/bwrap",
    "--unshare-net",
    "--die-with-parent",
    "--bind",
    "/",
    "/",
    "--ro-bind",
    etc,
    "/etc",
    "--ro-bind-try",
    "/etc/passwd",
    "/etc/passwd",
    "--ro-bind-try",
    "/etc/group",
    "/etc/group",
    "--ro-bind-try",
    "/etc/nsswitch.conf",
    "/etc/nsswitch.conf",
    "--ro-bind-try",
    "/etc/os-release",
    "/etc/os-release",
    "--ro-bind-try",
    "/etc/localtime",
    "/etc/localtime",
    "--ro-bind-try",
    "/etc/hosts",
    "/etc/hosts",
    "--ro-bind-try",
    "/etc/resolv.conf",
    "/etc/resolv.conf",
    "--ro-bind-try",
    "/etc/alternatives",
    "/etc/alternatives",
    ...masks.flatMap((path) => ["--tmpfs", path]),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--chdir",
    "/srv/ithaca",
    "--",
    "/opt/bun/bin/bun",
    SCRIPT,
    ...ARGS,
  ];
}

test("a run started outside the isolation relaunches inside bwrap and ends with that run's status", async () => {
  const run = host({ exit: 3 });
  const status = await run.enter();
  expect(run.spawned, "HAND_RUN_SPAWNS_ONE_RELAUNCH").toHaveLength(1);
  const [relaunch] = run.spawned;
  expect(relaunch!.argv, "RELAUNCH_ARGV_IS_THE_ISOLATION").toEqual(isolation(relaunch!.etc));
  expect(
    relaunch!.etc.startsWith(join(run.root, `measure-claude-isolation-${PID}-`)),
    "PRIVATE_ETC_IS_STAGED_SCRATCH_NAMED_AFTER_ITS_LAUNCHER",
  ).toBe(true);
  expect(relaunch!.etcEntries, "PRIVATE_ETC_HOLDS_ONLY_THE_KEPT_FILES").toEqual([
    "alternatives",
    "brain-measure-claude-isolation",
    "claude-code",
    "group",
    "hosts",
    "localtime",
    "nsswitch.conf",
    "os-release",
    "passwd",
    "resolv.conf",
  ]);
  expect(relaunch!.managedEntries, "PRIVATE_ETC_HAS_NO_MANAGED_SETTINGS").toEqual([]);
  expect(relaunch!.env.PATH, "RELAUNCH_KEEPS_THE_ENVIRONMENT").toBe("/usr/bin:/bin");
  // #6117 F3: the script's temp directories go with the staged directory.
  expect(relaunch!.env.TMPDIR, "RELAUNCH_TMPDIR_IS_BESIDE_ITS_PRIVATE_ETC").toBe(
    join(dirname(relaunch!.etc), "tmp"),
  );
  expect(relaunch!.tempStaged, "RELAUNCH_TMPDIR_STAGED_BEFORE_THE_SPAWN").toBe(true);
  const [nonce, launcher] = relaunch!.marker.split("\n");
  expect(relaunch!.env[ISOLATION_ENV], "RELAUNCH_NONCE_IS_THE_MARKER").toBe(nonce);
  expect(nonce!.length, "RELAUNCH_NONCE_IS_NOT_EMPTY").toBeGreaterThan(0);
  expect(launcher, "PRIVATE_ETC_RECORDS_THE_LAUNCHER_NAMESPACE").toBe(LAUNCHER_NETNS);
  expect(
    relaunch!.env[ENV_LAUNCHER_NETNS],
    "LAUNCHER_NAMESPACE_NEVER_TRAVELS_IN_THE_ENVIRONMENT",
  ).toBeUndefined();
  expect(relaunch!.cwd, "RELAUNCH_RUNS_IN_THE_CALLER_CWD").toBe("/srv/ithaca");
  expect(status, "HAND_RUN_ENDS_WITH_THE_ISOLATED_STATUS").toBe(3);
  expect(existsSync(relaunch!.etc), "PRIVATE_ETC_REMOVED_AFTER_THE_RUN").toBe(false);
  expect(existsSync(relaunch!.env.TMPDIR!), "RELAUNCH_TMPDIR_REMOVED_AFTER_THE_RUN").toBe(false);
  expect(run.handlers.size, "SIGNAL_FORWARDING_ENDS_WITH_THE_RUN").toBe(0);
});

test("a hand run that exits zero inside still ends the launcher, which never measures itself", async () => {
  const run = host({ exit: 0 });
  expect(await run.enter(), "HAND_RUN_DOES_NOT_MEASURE").toBe(0);
});

test("without bwrap the run refuses, naming its script, before it spawns anything", async () => {
  const run = host({ bwrap: null });
  const status = await run.enter();
  expect(run.logs, "NO_BWRAP_SAYS_WHY").toEqual([
    expect.stringContaining(
      "measure-claude-runtime.ts: refusing to measure: bwrap (bubblewrap) is not installed",
    ),
  ]);
  expect(status, "NO_BWRAP_REFUSES").toBe(REFUSED);
  expect(run.spawned, "NO_BWRAP_SPAWNS_NOTHING").toEqual([]);
  expect(readdirSync(run.root), "NO_BWRAP_STAGES_NOTHING").toEqual([]);
});

test("a relaunch whose argv would not isolate is refused before it spawns", async () => {
  // Something else answers to the name: the argv would not start bwrap.
  const run = host({ bwrap: "/usr/local/bin/unsandboxed" });
  const status = await run.enter();
  expect(run.logs, "UNISOLATING_ARGV_SAYS_WHY").toEqual([
    expect.stringContaining("refusing to measure: its command does not start bwrap"),
  ]);
  expect(status, "UNISOLATING_ARGV_REFUSES").toBe(REFUSED);
  expect(run.spawned, "UNISOLATING_ARGV_SPAWNS_NOTHING").toEqual([]);
  expect(readdirSync(run.root), "UNISOLATING_ARGV_LEAVES_NO_PRIVATE_ETC").toEqual([]);
});

test("a launcher that cannot read its own network namespace refuses before it spawns", async () => {
  const run = host({ netns: null });
  const status = await run.enter();
  expect(run.logs, "UNREAD_LAUNCHER_NAMESPACE_SAYS_WHY").toEqual([
    expect.stringContaining(
      "refusing to measure: this process cannot read its own network namespace",
    ),
  ]);
  expect(status, "UNREAD_LAUNCHER_NAMESPACE_REFUSES").toBe(REFUSED);
  expect(run.spawned, "UNREAD_LAUNCHER_NAMESPACE_SPAWNS_NOTHING").toEqual([]);
});

test.each([
  ["both Windows-side paths", [WSL_PROGRAM_FILES, WSL_SYSTEM32]],
  ["only the policy directory's parent", [WSL_PROGRAM_FILES]],
  // #6117 F1: the CLI reads registry policy by running reg.exe from here.
  ["only reg.exe's directory", [WSL_SYSTEM32]],
  ["neither, off WSL", []],
] as const)(
  "under WSL each Windows-side policy path that exists is masked inside, and nothing else is asked: %s",
  async (_name, windows) => {
    const run = host({ windows: [...windows] });
    await run.enter();
    // The relaunch's guard requires the masks it asked for (#6107 review F8).
    expect(run.logs, "WSL_RELAUNCH_REFUSES_NOTHING").toEqual([]);
    expect(run.spawned, "WSL_RUN_SPAWNS_ONE_RELAUNCH").toHaveLength(1);
    expect(run.spawned[0]!.argv, "EVERY_EXISTING_POLICY_PATH_IS_MASKED").toEqual(
      isolation(run.spawned[0]!.etc, [...windows]),
    );
    expect(run.asked, "ONLY_THE_POLICY_PATHS_ARE_ASKED").toEqual([WSL_PROGRAM_FILES, WSL_SYSTEM32]);
  },
);

test("a stopping signal is forwarded to the child, and the private /etc goes once it has exited", async () => {
  const run = host({ exit: "on-signal" });
  const pending = run.enter();
  const [relaunch] = run.spawned;
  expect(existsSync(relaunch!.etc), "PRIVATE_ETC_STAGED_WHILE_THE_CHILD_RUNS").toBe(true);
  expect(run.handlers.size, "SIGNALS_FORWARDED_WHILE_THE_CHILD_RUNS").toBe(1);
  for (const handler of run.handlers) handler("SIGTERM");
  expect(await pending, "SIGNALLED_RUN_ENDS_WITH_THE_CHILD_STATUS").toBe(143);
  expect(relaunch!.killed, "SIGNAL_FORWARDED_TO_THE_CHILD").toEqual(["SIGTERM"]);
  expect(existsSync(relaunch!.etc), "PRIVATE_ETC_REMOVED_AFTER_A_SIGNAL").toBe(false);
  expect(existsSync(relaunch!.env.TMPDIR!), "RELAUNCH_TMPDIR_REMOVED_AFTER_A_SIGNAL").toBe(false);
  expect(run.handlers.size, "SIGNAL_FORWARDING_ENDS_WITH_THE_RUN").toBe(0);
});

test("a private /etc a killed launcher left behind is swept by the next run, and no other", async () => {
  const run = host({ alive: (pid) => pid !== 31 });
  const dead = join(run.root, "measure-claude-isolation-31-Aa0Zz9");
  const living = join(run.root, "measure-claude-isolation-32-Bb1Yy8");
  const own = join(run.root, `measure-claude-isolation-${PID}-Cc2Xx7`);
  const older = join(run.root, "measure-claude-isolation-Dd3Ww6");
  const other = join(run.root, "odysseus-provider-history-Ee4Vv5");
  for (const dir of [dead, living, own, older, other])
    mkdirSync(join(dir, "etc"), { recursive: true });
  await run.enter();
  expect(existsSync(dead), "STALE_PRIVATE_ETC_SWEPT").toBe(false);
  expect(
    [living, own, older, other].filter((dir) => !existsSync(dir)),
    "SWEEP_KEEPS_EVERY_OTHER_DIRECTORY",
  ).toEqual([]);
});

const BUILT = isolation("/tmp/measure-claude-isolation-x/etc");
const PROC = BUILT.indexOf("--proc");
/** BUILT with `extra` options inserted after the kept host files. */
const after = (...extra: string[]) => [...BUILT.slice(0, PROC), ...extra, ...BUILT.slice(PROC)];
/** BUILT with the WSL mask, then `extra` options. */
const masked = (...extra: string[]) => after("--tmpfs", WSL_PROGRAM_FILES, ...extra);
const POLICY = `${WSL_PROGRAM_FILES}/ClaudeCode`;
/** BUILT with both WSL masks, then `extra` options. */
const bothMasked = (...extra: string[]) =>
  after("--tmpfs", WSL_PROGRAM_FILES, "--tmpfs", WSL_SYSTEM32, ...extra);
const REG_EXE = `${WSL_SYSTEM32}/reg.exe`;
test.each([
  ["the built argv", BUILT, null],
  ["the built argv with the WSL mask", after("--tmpfs", WSL_PROGRAM_FILES), null],
  ["the built argv with both WSL masks", bothMasked(), null],
  ["a wrapper ahead of bwrap", ["/usr/bin/env", ...BUILT], "its command does not start bwrap"],
  [
    "no network namespace",
    BUILT.filter((arg) => arg !== "--unshare-net"),
    "its command does not unshare the network",
  ],
  [
    "the network namespace after another option",
    ["/usr/bin/bwrap", "--die-with-parent", "--unshare-net", ...BUILT.slice(3)],
    "its command does not unshare the network",
  ],
  [
    "the network shared again after it was unshared",
    ["/usr/bin/bwrap", "--unshare-net", "--share-net", ...BUILT.slice(2)],
    "its command shares the network again",
  ],
  [
    "no private /etc",
    BUILT.map((arg) => (arg === "/etc" ? "/opt/etc" : arg)),
    "its command does not hide this host's /etc",
  ],
  [
    "the host's /etc bound over itself",
    BUILT.map((arg) => (arg === "/tmp/measure-claude-isolation-x/etc" ? "/etc/../etc" : arg)),
    "its command does not hide this host's /etc",
  ],
  [
    "the host's /etc bound back over the private one",
    after("--bind", "/etc", "/etc"),
    "its command mounts /etc other than through its private /etc",
  ],
  [
    "a second read-only /etc after the private one",
    after("--ro-bind", "/etc", "/etc"),
    "its command mounts /etc other than through its private /etc",
  ],
  [
    "the host's root bound again after the private /etc",
    after("--bind", "/", "/"),
    "its command mounts over / after its private /etc",
  ],
  [
    "the host's managed settings bound back",
    after("--ro-bind-try", "/etc/claude-code", "/etc/claude-code"),
    "its command mounts /etc/claude-code other than through its private /etc",
  ],
  [
    "a kept file from somewhere else",
    after("--ro-bind-try", "/tmp/passwd", "/etc/passwd"),
    "its command mounts /etc/passwd other than through its private /etc",
  ],
  [
    "a kept file bound back writable",
    after("--bind", "/etc/hosts", "/etc/hosts"),
    "its command mounts /etc/hosts other than through its private /etc",
  ],
  [
    "a tmpfs over the private /etc",
    after("--tmpfs", "/etc"),
    "its command mounts /etc other than through its private /etc",
  ],
  [
    "an option the isolation does not use",
    after("--setenv", "ANTHROPIC_BASE_URL", "http://192.0.2.1:9"),
    "its command passes bwrap an option the isolation does not use (--setenv)",
  ],
  [
    "an option named like an object's own property",
    after("toString", "--share-net"),
    "its command passes bwrap an option the isolation does not use (toString)",
  ],
  [
    "a mount at a relative path",
    after("--tmpfs", "mnt"),
    "its command mounts at a relative path (--tmpfs)",
  ],
  [
    "no -- before the command",
    BUILT.filter((arg) => arg !== "--"),
    "its command does not end its sandbox options with -- before the command",
  ],
  [
    "nothing after --",
    BUILT.slice(0, BUILT.indexOf("--") + 1),
    "its command does not end its sandbox options with -- before the command",
  ],
  [
    "an option cut short by --",
    [...BUILT.slice(0, BUILT.indexOf("--chdir") + 1), ...BUILT.slice(BUILT.indexOf("--"))],
    "its command ends --chdir without its arguments",
  ],
  // #6107 review F8: once laid, the WSL mask stays in effect.
  [
    "the masked directory bound back over its mask",
    masked("--ro-bind", WSL_PROGRAM_FILES, WSL_PROGRAM_FILES),
    `its command mounts ${WSL_PROGRAM_FILES} after masking ${WSL_PROGRAM_FILES}`,
  ],
  [
    "the policy directory bound back under the mask",
    masked("--ro-bind-try", POLICY, POLICY),
    `its command mounts ${POLICY} after masking ${WSL_PROGRAM_FILES}`,
  ],
  [
    "the Windows drive bound back over the mask",
    masked("--bind", "/mnt/c", "/mnt/c"),
    `its command mounts /mnt/c after masking ${WSL_PROGRAM_FILES}`,
  ],
  [
    "every mount point bound back over the mask",
    masked("--bind", "/mnt", "/mnt"),
    `its command mounts /mnt after masking ${WSL_PROGRAM_FILES}`,
  ],
  [
    "a tmpfs over the mask's parent",
    masked("--tmpfs", "/mnt/c"),
    `its command mounts /mnt/c after masking ${WSL_PROGRAM_FILES}`,
  ],
  [
    "a mount point that resolves onto the mask",
    masked("--bind", "/srv/ithaca", "/mnt/c/Windows/../Program Files"),
    `its command mounts ${WSL_PROGRAM_FILES} after masking ${WSL_PROGRAM_FILES}`,
  ],
  [
    "the mask laid before the root it should hide",
    ["/usr/bin/bwrap", "--unshare-net", "--tmpfs", WSL_PROGRAM_FILES, ...BUILT.slice(2)],
    `its command mounts / after masking ${WSL_PROGRAM_FILES}`,
  ],
  [
    "a remount of the mask",
    masked("--remount-ro", WSL_PROGRAM_FILES),
    "its command passes bwrap an option the isolation does not use (--remount-ro)",
  ],
  [
    "a sibling whose name starts like the mask",
    masked("--tmpfs", `${WSL_PROGRAM_FILES} (x86)`),
    null,
  ],
  // #6117 F1: once laid, the mask over reg.exe's directory stays in effect too.
  [
    "reg.exe bound back under its directory's mask",
    bothMasked("--ro-bind", "/srv/ithaca/reg.exe", REG_EXE),
    `its command mounts ${REG_EXE} after masking ${WSL_SYSTEM32}`,
  ],
  [
    "the Windows directory bound back over reg.exe's mask",
    bothMasked("--bind", "/mnt/c/Windows", "/mnt/c/Windows"),
    `its command mounts /mnt/c/Windows after masking ${WSL_SYSTEM32}`,
  ],
] as const)("the relaunch guard on %s", (_name, argv, problem) => {
  expect(isolationArgvProblem(argv), "RELAUNCH_GUARD").toBe(problem);
});

test("a relaunch that must mask the Windows side is refused without its mask", () => {
  expect(isolationArgvProblem(BUILT, [WSL_PROGRAM_FILES]), "MISSING_MASK_REFUSED").toBe(
    `its command does not mask ${WSL_PROGRAM_FILES}`,
  );
  expect(
    isolationArgvProblem(after("--bind", "/srv/ithaca", WSL_PROGRAM_FILES), [WSL_PROGRAM_FILES]),
    "ONLY_AN_EMPTY_TMPFS_MASKS",
  ).toBe(`its command does not mask ${WSL_PROGRAM_FILES}`);
  expect(isolationArgvProblem(masked(), [WSL_PROGRAM_FILES]), "LAID_MASK_PASSES").toBeNull();
  const both = [WSL_PROGRAM_FILES, WSL_SYSTEM32];
  expect(isolationArgvProblem(masked(), both), "MISSING_REG_EXE_MASK_REFUSED").toBe(
    `its command does not mask ${WSL_SYSTEM32}`,
  );
  expect(isolationArgvProblem(bothMasked(), both), "BOTH_LAID_MASKS_PASS").toBeNull();
});

test("the built argv ends its options with -- so the command is never read as one", () => {
  const argv = isolatedArgv("/usr/bin/bwrap", "/tmp/e", "/", ["--share-net"]);
  expect(argv.slice(-2), "COMMAND_AFTER_THE_BOUNDARY").toEqual(["--", "--share-net"]);
  expect(isolationArgvProblem(argv), "BOUNDARY_GUARDS_THE_COMMAND").toBeNull();
});

const NONCE = "penelope-weaves-7";
const INSIDE = { [ISOLATION_ENV]: NONCE };
const MARKED = record(NONCE, LAUNCHER_NETNS);
test.each([
  ["no nonce", {}, MARKED, OWN_NETNS, ["lo"], "this process was not started inside its isolation"],
  [
    "no private /etc",
    INSIDE,
    null,
    OWN_NETNS,
    ["lo"],
    "its private /etc is not in place, so this host's managed Claude Code settings could apply",
  ],
  [
    "another run's private /etc",
    INSIDE,
    record("suitors-feast-3", LAUNCHER_NETNS),
    OWN_NETNS,
    ["lo"],
    "its private /etc is not in place, so this host's managed Claude Code settings could apply",
  ],
  [
    "its launcher's network namespace",
    INSIDE,
    MARKED,
    LAUNCHER_NETNS,
    ["lo"],
    "it shares its launcher's network namespace",
  ],
  [
    "an unreadable network namespace",
    INSIDE,
    MARKED,
    null,
    ["lo"],
    "its network namespace cannot be told apart from its launcher's",
  ],
  [
    "no launcher namespace to compare",
    INSIDE,
    `${NONCE}\n`,
    OWN_NETNS,
    ["lo"],
    "its network namespace cannot be told apart from its launcher's",
  ],
  [
    "an empty launcher namespace",
    INSIDE,
    record(NONCE, ""),
    OWN_NETNS,
    ["lo"],
    "its network namespace cannot be told apart from its launcher's",
  ],
  // #6107 review F6: the launcher's namespace is read from the private /etc, never the environment.
  [
    "a launcher namespace only its environment names",
    { ...INSIDE, [ENV_LAUNCHER_NETNS]: LAUNCHER_NETNS },
    NONCE,
    OWN_NETNS,
    ["lo"],
    "its network namespace cannot be told apart from its launcher's",
  ],
  [
    "an environment naming another launcher than its private /etc does",
    { ...INSIDE, [ENV_LAUNCHER_NETNS]: LAUNCHER_NETNS },
    record(NONCE, OWN_NETNS),
    OWN_NETNS,
    ["lo"],
    "it shares its launcher's network namespace",
  ],
  ["no network links", INSIDE, MARKED, OWN_NETNS, [], "its network links cannot be read"],
  ["unreadable network links", INSIDE, MARKED, OWN_NETNS, null, "its network links cannot be read"],
  [
    "a network besides loopback",
    INSIDE,
    MARKED,
    OWN_NETNS,
    ["lo", "eth0"],
    "it has a network other than loopback (eth0)",
  ],
  [
    "a link with no address",
    INSIDE,
    MARKED,
    OWN_NETNS,
    ["lo", "tailscale0"],
    "it has a network other than loopback (tailscale0)",
  ],
  // #6107 review F7: exactly one link, and it is loopback.
  [
    "loopback listed twice",
    INSIDE,
    MARKED,
    OWN_NETNS,
    ["lo", "lo"],
    "it lists its loopback link more than once",
  ],
  ["the isolation", INSIDE, MARKED, OWN_NETNS, ["lo"], null],
] as const)("the isolation check with %s", (_name, env, marker, netns, links, fault) => {
  expect(
    isolationFault({
      env,
      marker: () => marker,
      netns: () => netns,
      links: () => (links === null ? null : [...links]),
    }),
    "ISOLATION_CHECK",
  ).toBe(fault);
});

/** The two header lines the kernel prints above `/proc/<pid>/net/dev`'s device rows. */
const NET_DEV_HEADERS = [
  "Inter-|   Receive                                                |  Transmit",
  " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
];
const LO_ROW =
  "    lo:  418024    5121    0    0    0     0          0         0   418024    5121    0    0    0     0       0          0";
const ETH0_ROW =
  "  eth0:     512       4    0    0    0     0          0         0      512       4    0    0    0     0       0          0";
/** A device table as the kernel prints it: one line each, ending in a newline. */
const table = (...lines: string[]) => [...lines, ""].join("\n");

test("links are read from every row of the namespace's device table, addressed or not", () => {
  expect(
    netDevLinks(table(...NET_DEV_HEADERS, LO_ROW, ETH0_ROW)),
    "EVERY_DEVICE_ROW_IS_A_LINK",
  ).toEqual(["lo", "eth0"]);
  expect(netDevLinks(table(...NET_DEV_HEADERS)), "NO_DEVICE_ROWS_NO_LINKS").toEqual([]);
  expect(
    netDevLinks([...NET_DEV_HEADERS, LO_ROW].join("\n")),
    "LAST_ROW_WITHOUT_A_NEWLINE_IS_READ",
  ).toEqual(["lo"]);
});

// #6107 review F7: a table that is not the kernel's shape is unread, never a list of links.
test.each([
  ["no header lines", table(LO_ROW, ETH0_ROW)],
  [
    "a first header that is not the device table's",
    table(NET_DEV_HEADERS[0]!.replace("Inter-", "Ithaca"), NET_DEV_HEADERS[1]!, LO_ROW),
  ],
  [
    "a second header with other columns",
    table(NET_DEV_HEADERS[0]!, NET_DEV_HEADERS[1]!.replace(" multicast", ""), LO_ROW),
  ],
  ["a bare lo line, without a colon or counters", table(...NET_DEV_HEADERS, "lo")],
  ["a device row without counters", table(...NET_DEV_HEADERS, "    lo:")],
  [
    "a device row cut short",
    table(...NET_DEV_HEADERS, "    lo:  418024    5121    0    0    0     0          0         0"),
  ],
  ["a counter that is not a number", table(...NET_DEV_HEADERS, LO_ROW.replace("5121", "51x1"))],
  ["a blank line between device rows", table(...NET_DEV_HEADERS, LO_ROW, "", ETH0_ROW)],
  ["a device name with a space in it", table(...NET_DEV_HEADERS, LO_ROW.replace("  lo:", "l o:"))],
] as const)("a device table with %s is unread", (_name, text) => {
  expect(netDevLinks(text), "MALFORMED_TABLE_IS_UNREAD").toBeNull();
});

test("a process that claims the isolation but cannot show it refuses and does not measure", async () => {
  const run = host({ env: INSIDE, marker: null, netns: OWN_NETNS });
  const status = await run.enter();
  expect(run.logs, "CLAIMED_ISOLATION_SAYS_WHY").toEqual([
    expect.stringContaining("refusing to measure: its private /etc is not in place"),
  ]);
  expect(status, "CLAIMED_ISOLATION_REFUSES").toBe(REFUSED);
  expect(run.spawned, "CLAIMED_ISOLATION_DOES_NOT_RELAUNCH").toEqual([]);
});

test("a process inside the isolation goes on to measure, without relaunching", async () => {
  const run = host({ env: INSIDE, marker: MARKED, netns: OWN_NETNS, links: ["lo"] });
  expect(await run.enter(), "INSIDE_GOES_ON").toBe("inside");
  expect(run.spawned, "INSIDE_DOES_NOT_RELAUNCH").toEqual([]);
  expect(run.logs, "INSIDE_REFUSES_NOTHING").toEqual([]);
});

test("a child started with a cleared environment is handed exactly the isolation's variables", () => {
  expect(
    isolationEnvironment({
      ...INSIDE,
      [ENV_LAUNCHER_NETNS]: LAUNCHER_NETNS,
      PATH: "/usr/bin",
      ANTHROPIC_BASE_URL: "x",
    }),
    "ISOLATION_VARIABLES_HANDED_ON",
  ).toEqual([[ISOLATION_ENV, NONCE]]);
  expect(isolationEnvironment({ PATH: "/usr/bin" }), "NOTHING_HANDED_ON_OUTSIDE").toEqual([]);
});

const READ = { name: "Read", input: { file_path: "ithaca.md" } };
/** A Messages request, as a turn's CLI would send it to the address it was handed. */
async function send(address: string): Promise<void> {
  const response = await fetch(`${address}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tools: [{ name: "Read" }], messages: [] }),
  });
  await response.text();
}

test("a request a turn's CLI sends after the next turn is planned counts toward its own turn", async () => {
  const model = scriptedModel();
  try {
    const first = model.plan(READ);
    const firstAddress = model.url;
    await send(firstAddress);
    const second = model.plan(READ);
    // The first turn's CLI retries, or a request of its was still in flight.
    await send(firstAddress);
    expect(second.requests, "LATE_REQUEST_IS_NOT_THE_NEXT_TURNS").toBe(0);
    expect(first.requests, "LATE_REQUEST_COUNTS_FOR_ITS_OWN_TURN").toBe(2);
    await send(model.url);
    expect(second.requests, "NEXT_TURN_COUNTS_ITS_OWN_REQUEST").toBe(1);
    expect(second.callSent, "NEXT_TURN_PLAYS_ITS_OWN_CALL").toBe(true);
    expect(first.requests, "OWN_REQUEST_IS_NOT_THE_EARLIER_TURNS").toBe(2);
  } finally {
    model.stop();
  }
});

/** A turn that met every premise, with `loopbackRequests` requests at its loopback model. */
function turn(loopbackRequests: number, change: Partial<TurnObservation> = {}): TurnObservation {
  return {
    planned: { name: "Bash", input: { command: "echo hi" }, sent: true },
    loopbackRequests,
    claudeCodeVersion: "2.1.999",
    toolUseSeen: true,
    callbackCalls: [],
    hookCalls: {},
    resultSubtype: "success",
    toolResults: [{ isError: false, text: "hi" }],
    offered: ["Bash"],
    deferred: [],
    ...change,
  };
}

function judged() {
  let calls = 0;
  return {
    judge: () => {
      calls++;
      return [[true, "unused"]] as Array<[boolean, string]>;
    },
    calls: () => calls,
  };
}

test("a case whose every turn reached the loopback is judged", () => {
  const judge = judged();
  expect(
    caseVerdict({ bypass: turn(2), underAsk: turn(3) }, {}, judge.judge),
    "REACHED_CASE_PASSES",
  ).toEqual({
    verdict: "pass",
  });
  expect(judge.calls(), "REACHED_CASE_IS_JUDGED").toBe(1);
});

test("a case with a turn its loopback never saw fails, before any premise or check", () => {
  const judge = judged();
  // The 2026-12-13 shape: the CLI went elsewhere, so nothing the loopback plays was sent.
  const elsewhere = turn(0, {
    planned: { name: "Bash", input: { command: "echo hi" }, sent: false },
    claudeCodeVersion: undefined,
    resultSubtype: undefined,
    toolUseSeen: false,
    toolResults: [],
  });
  expect(
    caseVerdict({ bypass: turn(2), underAsk: elsewhere }, {}, judge.judge),
    "UNREACHED_TURN_FAILS_THE_CASE",
  ).toEqual({
    verdict: "fail",
    detail:
      "underAsk: the loopback model received no request, so the turn was answered somewhere else or not at all",
  });
  expect(judge.calls(), "UNREACHED_CASE_IS_NOT_JUDGED").toBe(0);
});

test("a case whose turns reached the loopback but missed a premise stays inconclusive", () => {
  const judge = judged();
  expect(
    caseVerdict({ bypass: turn(1, { resultSubtype: "error_max_turns" }) }, {}, judge.judge),
    "REACHED_MISSING_PREMISE_IS_INCONCLUSIVE",
  ).toEqual({
    verdict: "inconclusive",
    detail: "bypass: the turn ended error_max_turns",
  });
  expect(judge.calls(), "INCONCLUSIVE_CASE_IS_NOT_JUDGED").toBe(0);
});

const GATE = "await enterIsolation(import.meta.path);";
/**
 * Every keyless script that starts the Claude CLI against a loopback model,
 * and where its entry is: the module itself, run top to bottom, or its
 * `import.meta.main` block (#6105).
 */
const KEYLESS_ENTRIES = [
  ["measure-claude-runtime.ts", "main"],
  ["measure-claude-enforcement.ts", "module"],
  ["measure-claude-capability.ts", "module"],
  ["measure-claude-delegation.ts", "module"],
  ["measure-claude-haiku.ts", "module"],
  ["capture-turn-surface.ts", "main"],
  ["measure-claude-usage.ts", "main"],
  ["check-turn-surface-live-offline.ts", "module"],
] as const;

/** The statements an entry runs first: the module's own, or its `import.meta.main` block's. */
function entryStatements(source: ts.SourceFile, kind: "main" | "module"): ts.Statement[] {
  if (kind === "module") return [...source.statements].filter((s) => !ts.isImportDeclaration(s));
  const main = source.statements.filter(
    (s): s is ts.IfStatement =>
      ts.isIfStatement(s) && s.expression.getText(source) === "import.meta.main",
  );
  expect(main, "ONE_ENTRY").toHaveLength(1);
  const block = main[0]!.thenStatement;
  return ts.isBlock(block) ? [...block.statements] : [block];
}

test.each(KEYLESS_ENTRIES)("%s enters its isolation before it runs anything else", (file, kind) => {
  // Read, not run: if this wiring broke, running the entry would start the
  // real CLI outside the isolation, which no test here may do.
  const text = readFileSync(join(import.meta.dir, "../measure", file), "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const [first] = entryStatements(source, kind);
  expect(first?.getText(source), "ENTRY_GOES_THROUGH_THE_ISOLATION").toBe(GATE);
  expect(text.split("enterIsolation(").length - 1, "ONE_GATE").toBe(1);
});

test("the runtime measurement starts only from its isolated entry", () => {
  const source = readFileSync(
    join(import.meta.dir, "../measure/measure-claude-runtime.ts"),
    "utf8",
  );
  // Its definition and the entry: nothing else starts the measurement.
  expect(source.match(/\bmeasureRuntime\b/g), "MEASUREMENT_STARTS_ONLY_FROM_THE_ENTRY").toEqual([
    "measureRuntime",
    "measureRuntime",
  ]);
});
