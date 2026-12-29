/**
 * The macOS proof that a session export follows the SQLite library the server
 * really loaded (#2776, epic #1767). Bun loads the system's SQLite on macOS
 * and lets a process name another one once, before anything opens a database.
 * Each case is a fresh process that starts the real server with a written
 * session, no key, no model and no network:
 *
 *   P1  3.42.x through the bootstrap: named, unsupported, every export refused
 *   P2  3.43.x through the bootstrap: named, supported, the export is made
 *   P3  no setting: whatever the system has, recorded and not expected
 *   C1  a database opened before the bootstrap: the late library is refused and
 *       logged, and the server names the one it has. A server changed to name
 *       the requested version must fail this case
 *   C2  the same through a wrong import order, which the lint gate must refuse
 *
 * In every case the startup line, `limits.sqlite`, the export's outcome and its
 * explanation must agree with the app's own connection.
 *
 *   bun scripts/prove-sqlite-library.ts --sqlite-3.42=<dylib> --sqlite-3.43=<dylib>
 *
 * It installs and downloads nothing: both libraries must already be on the
 * machine. The receipt goes to stdout and names no path. Bun carries its own
 * SQLite on every other platform, so the script refuses to run there.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LoadedLibrary } from "../packages/ui-server/tests/fixtures/sqlite-library/ask-connection.js";
import type { StartReport } from "../packages/ui-server/tests/fixtures/sqlite-library/report.js";
import { check } from "./checks/check-sqlite-open.js";
import { git } from "./lib/git.js";

const ROOT = resolve(import.meta.dir, "..");
const SERVER = join(ROOT, "packages/ui-server");
const CASES = "tests/fixtures/sqlite-library";
/** A start seeds a database and boots the whole server; this only stops a hang. */
const WATCHDOG_MS = 180_000;

type CaseName = "P1" | "P2" | "P3" | "C1" | "C2";
export interface Libraries {
  /** An SQLite 3.42.x, the last without `octet_length`. */
  readonly old: string;
  /** An SQLite 3.43.x, the first with it. */
  readonly current: string;
}
export interface Start {
  readonly case: CaseName | "C1 mutation";
  readonly report: StartReport | null;
  /** What was wrong. Empty: the case holds. */
  readonly problems: readonly string[];
}
interface StartOptions {
  readonly preloads?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

const same = (a: LoadedLibrary, b: LoadedLibrary) =>
  a.version === b.version && a.sourceId === b.sourceId;

/** Everything the server said about its library, held against its own connection. */
export function disagreements({ connection, log, status, exported, explanation }: StartReport) {
  const problems: string[] = [];
  const must = (holds: boolean, problem: string) => void (holds || problems.push(problem));
  const { version, sourceId, octetLength } = connection;
  const support = octetLength ? "supported" : "unsupported";
  const named = log.filter((line) => line.startsWith("session export: SQLite "));
  must(
    named.length === 1 &&
      named[0]!.startsWith(
        `session export: SQLite ${version} (${sourceId}) — octet_length ${support}`,
      ),
    `the startup line does not name the library of the connection: ${JSON.stringify(named)}`,
  );
  must(
    status.version === version && status.sourceId === sourceId && status.octetLength === support,
    `limits.sqlite differs from the connection: ${JSON.stringify(status)}`,
  );
  const { state, outcome, artifact } = exported;
  if (octetLength) {
    must(state === "ready", `the export was not made: ${JSON.stringify(outcome ?? state)}`);
    must((artifact?.coverage.activity.events ?? 0) > 0, "the export holds no Activity");
    must(explanation === null, "an export that was made is explained as a refusal");
  } else {
    must(
      state === "refused" &&
        !artifact &&
        outcome?.code === "activity-size-unenforceable" &&
        outcome.reason === "sqlite-version" &&
        outcome.sqlite?.version === version,
      `the export was not refused for its SQLite version: ${JSON.stringify(outcome ?? state)}`,
    );
    must(
      !!explanation?.includes(`It has ${version}`),
      `the explanation does not name the version: ${explanation}`,
    );
  }
  return problems;
}

/** The whole expectation of one case. `requested` is what P2 found in the library C1 and C2 ask for. */
export function judge(
  name: CaseName,
  report: StartReport,
  requested?: LoadedLibrary,
): readonly string[] {
  const problems = disagreements(report);
  const refused = report.log.filter((line) => line.includes("BRAIN_SQLITE_LIBRARY was not loaded"));
  const { connection, first } = report;
  if (name === "P1" && !(connection.version.startsWith("3.42.") && !connection.octetLength))
    problems.push(`expected 3.42.x without octet_length, and found ${connection.version}`);
  if (name === "P2" && !(connection.version.startsWith("3.43.") && connection.octetLength))
    problems.push(`expected 3.43.x with octet_length, and found ${connection.version}`);
  if (name === "C1" || name === "C2") {
    if (refused.length !== 1) problems.push("the late library was not reported as refused");
    if (!first || !same(first, connection))
      problems.push("the app's connection does not run on the library that was loaded first");
    if (!requested || !first || requested.version === first.version)
      problems.push(
        `this case cannot tell the libraries apart: both are ${first?.version}. Use another 3.43.x`,
      );
  } else if (refused.length) problems.push(`the library was refused: ${refused[0]}`);
  return problems;
}

/** The import order of C2 as the lint gate sees it: refused as written, and passed once restored. */
export function lintProblems(
  text: string = readFileSync(join(SERVER, CASES, "wrong-order.case.ts"), "utf8"),
): string[] {
  const file = "packages/ui-server/src/wrong-order.ts";
  const findings = (source: string) =>
    check(new Map([[file, source]])).filter(({ message }) => message.includes("sqlite-bootstrap"));
  const opens = /^import .*opens-a-database.*$\n/m;
  return [
    ...(findings(text).length === 1 ? [] : ["lint does not refuse the wrong import order"]),
    ...(opens.test(text) && findings(text.replace(opens, "")).length === 0
      ? []
      : ["lint still refuses the restored order"]),
  ];
}

/** Runs one case in a process of its own. */
async function start(
  file: string,
  library: string | undefined,
  { preloads = [], env = {} }: StartOptions,
): Promise<StartReport | string> {
  const directory = mkdtempSync(join(tmpdir(), "sqlite-library-"));
  const report = join(directory, "report.json");
  const { BRAIN_SQLITE_LIBRARY: _, ...inherited } = process.env;
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "test",
        ...preloads.flatMap((preload) => ["--preload", preload]),
        "--timeout",
        String(WATCHDOG_MS),
        `./${CASES}/${file}`,
      ],
      {
        cwd: SERVER,
        env: {
          ...inherited,
          ...env,
          ...(library === undefined ? {} : { BRAIN_SQLITE_LIBRARY: library }),
          SQLITE_START_REPORT: report,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: WATCHDOG_MS,
      },
    );
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return code === 0
      ? (JSON.parse(readFileSync(report, "utf8")) as StartReport)
      : `the start failed with exit ${code}:\n${(out + err).slice(-4_000)}`;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** All five starts and the mutation of C1, one after another. */
export async function proveStarts(
  libraries: Libraries,
  options: StartOptions = {},
): Promise<Start[]> {
  const starts: Start[] = [];
  let requested: LoadedLibrary | undefined;
  for (const [name, file, library] of [
    ["P1", "configured.case.ts", libraries.old],
    ["P2", "configured.case.ts", libraries.current],
    ["P3", "configured.case.ts", undefined],
    ["C1", "late.case.ts", libraries.current],
    ["C2", "wrong-order.case.ts", libraries.current],
  ] as const) {
    const report = await start(file, library, options);
    if (typeof report === "string") {
      starts.push({ case: name, report: null, problems: [report] });
      continue;
    }
    if (name === "P2") requested = report.connection;
    starts.push({
      case: name,
      report,
      problems: [...judge(name, report, requested), ...(name === "C2" ? lintProblems() : [])],
    });
  }
  const mutant = await start("late.case.ts", libraries.current, {
    preloads: [...(options.preloads ?? []), join(SERVER, CASES, "reports-the-request.preload.ts")],
    env: { ...options.env, SQLITE_START_REQUESTED: requested?.version ?? "" },
  });
  starts.push(
    typeof mutant === "string"
      ? { case: "C1 mutation", report: null, problems: [mutant] }
      : {
          case: "C1 mutation",
          report: mutant,
          problems:
            requested && caught(mutant) ? [] : ["a server that names the requested version passes"],
        },
  );
  return starts;
}

/** The mutation counts as caught only by the two places that name the version. */
const caught = (report: StartReport): boolean => {
  const problems = disagreements(report);
  return (
    problems.some((problem) => problem.startsWith("the startup line")) &&
    problems.some((problem) => problem.startsWith("limits.sqlite"))
  );
};

const digest = (path: string) =>
  new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");

async function main(): Promise<number> {
  const usage =
    "Usage: bun scripts/prove-sqlite-library.ts --sqlite-3.42=<dylib> --sqlite-3.43=<dylib>";
  const option = (name: string) =>
    process.argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
  const old = option("--sqlite-3.42"),
    current = option("--sqlite-3.43");
  if (process.platform !== "darwin") {
    console.error(
      `This proof needs macOS: on ${process.platform} Bun carries its own SQLite and ignores the setting.`,
    );
    return 2;
  }
  if (!old || !current || process.argv.length !== 4) {
    console.error(usage);
    return 2;
  }
  const libraries = { old: resolve(old), current: resolve(current) };
  const starts = await proveStarts(libraries);
  console.log(
    JSON.stringify(
      {
        commit: git(ROOT, ["rev-parse", "HEAD"]).trim(),
        clean: git(ROOT, ["status", "--porcelain"]).trim() === "",
        platform: `darwin ${release()} ${process.arch}`,
        bun: Bun.version_with_sha,
        libraries: { "3.42": digest(libraries.old), "3.43": digest(libraries.current) },
        holds: starts.every(({ problems }) => problems.length === 0),
        starts,
      },
      null,
      2,
    ),
  );
  return starts.every(({ problems }) => problems.length === 0) ? 0 : 1;
}

if (import.meta.main) process.exit(await main());
