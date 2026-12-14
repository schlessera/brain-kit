/**
 * The Claude runtime measurement measures only in isolation (#6070), proved
 * without starting a process: each test builds an argv, reads a staged
 * directory, or runs the dispatch with a spawn that only records. The one test
 * that runs the real CLI, against a managed setting, is
 * `measure-claude-runtime-isolation-runtime.test.ts`.
 */
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inIsolation,
  ISOLATION_ENV,
  ISOLATION_MARKER,
  isolatedArgv,
  isolationArgvProblem,
  isolationFault,
  REFUSED,
  type IsolationDeps,
} from "../measure/claude-runtime-isolation.ts";
import { caseVerdict, type TurnObservation } from "../measure/measure-claude-runtime.ts";

const COMMAND = ["/opt/bun/bin/bun", "measure-claude-runtime.ts", "--only", "classifier-bypass"];

interface Spawned {
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  etc: string;
  /** The private /etc as the spawned process would find it, read while it exists. */
  etcEntries: string[];
  managedEntries: string[];
  marker: string;
}

/** A host whose spawn records what it was handed and starts nothing. */
function host(options: {
  env?: Record<string, string | undefined>;
  bwrap?: string | null;
  marker?: string | null;
  interfaces?: string[];
  exit?: number;
}) {
  const spawned: Spawned[] = [];
  const logs: string[] = [];
  let measured = 0;
  const deps: IsolationDeps = {
    view: {
      env: options.env ?? { PATH: "/usr/bin:/bin" },
      marker: () => options.marker ?? null,
      interfaces: () => options.interfaces ?? ["lo"],
    },
    which: (name) =>
      name === "bwrap" ? (options.bwrap === undefined ? "/usr/bin/bwrap" : options.bwrap) : null,
    spawn(argv, { cwd, env }) {
      const bind = argv.indexOf("--ro-bind");
      const etc = bind < 0 ? "" : argv[bind + 1]!;
      spawned.push({
        argv,
        cwd,
        env,
        etc,
        etcEntries: etc ? readdirSync(etc).sort() : [],
        managedEntries: etc ? readdirSync(`${etc}/claude-code`) : [],
        marker: etc ? readFileSync(`${etc}/${ISOLATION_MARKER}`, "utf8") : "",
      });
      return { exited: Promise.resolve(options.exit ?? 0) };
    },
    log: (line) => logs.push(line),
    cwd: () => "/srv/ithaca",
  };
  const measure = async () => {
    measured++;
    return 7;
  };
  return { deps, spawned, logs, measure, measured: () => measured };
}

test("a run started outside the isolation relaunches inside bwrap and does not measure", async () => {
  const run = host({ exit: 3 });
  const status = await inIsolation(COMMAND, run.measure, run.deps);
  expect(run.spawned, "HAND_RUN_SPAWNS_ONE_RELAUNCH").toHaveLength(1);
  const [relaunch] = run.spawned;
  expect(relaunch!.argv, "RELAUNCH_ARGV_IS_THE_ISOLATION").toEqual([
    "/usr/bin/bwrap",
    "--unshare-net",
    "--die-with-parent",
    "--bind",
    "/",
    "/",
    "--ro-bind",
    relaunch!.etc,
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
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--chdir",
    "/srv/ithaca",
    "/opt/bun/bin/bun",
    "measure-claude-runtime.ts",
    "--only",
    "classifier-bypass",
  ]);
  expect(relaunch!.etc.startsWith(tmpdir()), "PRIVATE_ETC_IS_STAGED_SCRATCH").toBe(true);
  expect(relaunch!.etcEntries, "PRIVATE_ETC_HOLDS_ONLY_THE_KEPT_FILES").toEqual([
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
  expect(relaunch!.env[ISOLATION_ENV], "RELAUNCH_NONCE_IS_THE_MARKER").toBe(relaunch!.marker);
  expect(relaunch!.marker.length, "RELAUNCH_NONCE_IS_NOT_EMPTY").toBeGreaterThan(0);
  expect(relaunch!.cwd, "RELAUNCH_RUNS_IN_THE_CALLER_CWD").toBe("/srv/ithaca");
  expect(status, "RELAUNCH_RETURNS_THE_ISOLATED_STATUS").toBe(3);
  expect(run.measured(), "HAND_RUN_DOES_NOT_MEASURE").toBe(0);
  expect(existsSync(relaunch!.etc), "PRIVATE_ETC_REMOVED_AFTER_THE_RUN").toBe(false);
});

test("without bwrap the run refuses before it spawns anything", async () => {
  const run = host({ bwrap: null });
  const status = await inIsolation(COMMAND, run.measure, run.deps);
  expect(run.logs, "NO_BWRAP_SAYS_WHY").toEqual([
    expect.stringContaining("refusing to measure: bwrap (bubblewrap) is not installed"),
  ]);
  expect(status, "NO_BWRAP_REFUSES").toBe(REFUSED);
  expect(run.spawned, "NO_BWRAP_SPAWNS_NOTHING").toEqual([]);
  expect(run.measured(), "NO_BWRAP_DOES_NOT_MEASURE").toBe(0);
});

test("a relaunch whose argv would not isolate is refused before it spawns", async () => {
  // Something else answers to the name: the argv would not start bwrap.
  const run = host({ bwrap: "/usr/local/bin/unsandboxed" });
  const status = await inIsolation(COMMAND, run.measure, run.deps);
  expect(run.logs, "UNISOLATING_ARGV_SAYS_WHY").toEqual([
    expect.stringContaining("refusing to measure: its command does not start bwrap"),
  ]);
  expect(status, "UNISOLATING_ARGV_REFUSES").toBe(REFUSED);
  expect(run.spawned, "UNISOLATING_ARGV_SPAWNS_NOTHING").toEqual([]);
});

const BUILT = isolatedArgv("/usr/bin/bwrap", "/tmp/measure-claude-isolation-x/etc", "/", COMMAND);
test.each([
  ["the built argv", BUILT, null],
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
    "no private /etc",
    BUILT.map((arg) => (arg === "/etc" ? "/opt/etc" : arg)),
    "its command does not hide this host's /etc",
  ],
  [
    "the host's /etc bound over itself",
    BUILT.map((arg) => (arg === "/tmp/measure-claude-isolation-x/etc" ? "/etc/../etc" : arg)),
    "its command does not hide this host's /etc",
  ],
] as const)("the relaunch guard on %s", (_name, argv, problem) => {
  expect(isolationArgvProblem(argv), "RELAUNCH_GUARD").toBe(problem);
});

const NONCE = "penelope-weaves-7";
test.each([
  ["no nonce", {}, NONCE, ["lo"], "this process was not started inside its isolation"],
  [
    "no private /etc",
    { [ISOLATION_ENV]: NONCE },
    null,
    ["lo"],
    "its private /etc is not in place, so this host's managed Claude Code settings could apply",
  ],
  [
    "another run's private /etc",
    { [ISOLATION_ENV]: NONCE },
    "suitors-feast-3",
    ["lo"],
    "its private /etc is not in place, so this host's managed Claude Code settings could apply",
  ],
  [
    "a network besides loopback",
    { [ISOLATION_ENV]: NONCE },
    NONCE,
    ["lo", "eth0"],
    "it has a network other than loopback (eth0)",
  ],
  ["the isolation", { [ISOLATION_ENV]: NONCE }, NONCE, ["lo"], null],
] as const)("the isolation check with %s", (_name, env, marker, interfaces, fault) => {
  expect(
    isolationFault({
      env,
      marker: () => marker,
      interfaces: () => [...interfaces],
    }),
    "ISOLATION_CHECK",
  ).toBe(fault);
});

test("a process that claims the isolation but cannot show it refuses and does not measure", async () => {
  const run = host({ env: { [ISOLATION_ENV]: NONCE }, marker: null });
  const status = await inIsolation(COMMAND, run.measure, run.deps);
  expect(run.logs, "CLAIMED_ISOLATION_SAYS_WHY").toEqual([
    expect.stringContaining("refusing to measure: its private /etc is not in place"),
  ]);
  expect(status, "CLAIMED_ISOLATION_REFUSES").toBe(REFUSED);
  expect(run.measured(), "CLAIMED_ISOLATION_DOES_NOT_MEASURE").toBe(0);
  expect(run.spawned, "CLAIMED_ISOLATION_DOES_NOT_RELAUNCH").toEqual([]);
});

test("a process inside the isolation measures, once, and returns its status", async () => {
  const run = host({
    env: { [ISOLATION_ENV]: NONCE },
    marker: NONCE,
    interfaces: ["lo"],
  });
  const status = await inIsolation(COMMAND, run.measure, run.deps);
  expect(run.measured(), "INSIDE_MEASURES_ONCE").toBe(1);
  expect(status, "INSIDE_RETURNS_THE_MEASUREMENT_STATUS").toBe(7);
  expect(run.spawned, "INSIDE_DOES_NOT_RELAUNCH").toEqual([]);
  expect(run.logs, "INSIDE_REFUSES_NOTHING").toEqual([]);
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

test("the script measures only through the isolation when it is run", () => {
  // Read, not run: if this wiring broke, running the entry would start the real
  // CLI outside the isolation, which no test here may do.
  const source = readFileSync(
    join(import.meta.dir, "../measure/measure-claude-runtime.ts"),
    "utf8",
  );
  expect(source.split("import.meta.main").length - 1, "ONE_ENTRY").toBe(1);
  expect(
    source.slice(source.indexOf("if (import.meta.main)")),
    "ENTRY_GOES_THROUGH_THE_ISOLATION",
  ).toBe(
    [
      "if (import.meta.main) {",
      "  process.exitCode = await inIsolation(",
      "    [process.execPath, ...process.execArgv, import.meta.path, ...process.argv.slice(2)],",
      "    measureRuntime,",
      "  );",
      "}",
      "",
    ].join("\n"),
  );
  // Its definition and the entry above: nothing else starts the measurement.
  expect(source.match(/\bmeasureRuntime\b/g), "MEASUREMENT_STARTS_ONLY_FROM_THE_ENTRY").toEqual([
    "measureRuntime",
    "measureRuntime",
  ]);
});
