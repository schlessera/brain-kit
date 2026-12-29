/**
 * The macOS proof of the SQLite library (scripts/prove-sqlite-library.ts,
 * #2776), run on this platform with stand-in libraries: the real server starts
 * five times in processes of its own, and only the answers about the library
 * are simulated. It shows that the proof accepts a server that is right and
 * refuses one that is wrong. It is no evidence about macOS.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { StartReport } from "../../packages/ui-server/tests/fixtures/sqlite-library/report";
import {
  disagreements,
  judge,
  lintProblems,
  proveStarts,
  type Start,
} from "../prove-sqlite-library";

const ROOT = resolve(import.meta.dir, "../..");
const PRETEND = join(
  ROOT,
  "packages/ui-server/tests/fixtures/sqlite-library/pretends-to-be-macos.preload.ts",
);
const OLD = { version: "3.42.0", sourceId: "2023-05-16 ithaca" };
const CURRENT = { version: "3.43.2", sourceId: "2023-10-10 pylos" };
const SYSTEM = { version: "3.39.5", sourceId: "2022-10-14 sparta" };
let directory: string, starts: Start[];
const of = (name: Start["case"]) => starts.find((start) => start.case === name)!;
const reportOf = (name: Start["case"]) => of(name).report!;

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), "odysseus-libraries-"));
  const library = (name: string, content: object) => {
    const path = join(directory, name);
    writeFileSync(path, JSON.stringify(content));
    return path;
  };
  starts = await proveStarts(
    { old: library("old.json", OLD), current: library("current.json", CURRENT) },
    { preloads: [PRETEND], env: { SQLITE_START_SYSTEM: JSON.stringify(SYSTEM) } },
  );
}, 180_000);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("the five starts, with stand-in libraries", () => {
  test("every case holds, and the server that names the requested version is caught", () => {
    expect(starts.map(({ case: name, problems }) => [name, problems])).toEqual([
      ["P1", []],
      ["P2", []],
      ["P3", []],
      ["C1", []],
      ["C2", []],
      ["C1 mutation", []],
    ]);
  });

  test("each start ran on the library its case is about", () => {
    const seen = (name: Start["case"]) => {
      const { connection, exported } = reportOf(name);
      return [connection.version, connection.octetLength, exported.state];
    };
    expect([seen("P1"), seen("P2"), seen("P3"), seen("C1"), seen("C2")]).toEqual([
      [OLD.version, false, "refused"],
      [CURRENT.version, true, "ready"],
      [SYSTEM.version, false, "refused"],
      [SYSTEM.version, false, "refused"],
      [SYSTEM.version, false, "refused"],
    ]);
    expect(reportOf("C1").log.join("\n")).toContain("was not loaded (SQLite already loaded)");
    expect(reportOf("C1 mutation").status.version).toBe(CURRENT.version);
  });
});

describe("a start that is wrong is refused", () => {
  const change = (name: Start["case"], more: Partial<StartReport>): StartReport => ({
    ...reportOf(name),
    ...more,
  });

  test("each of the four places that name the library is compared with the connection", () => {
    const p1 = reportOf("P1");
    for (const [what, changed] of [
      ["the startup line", { log: p1.log.map((line) => line.replace("3.42.0", "3.43.2")) }],
      ["the startup line", { log: [] }],
      ["limits.sqlite", { status: { ...p1.status, version: "3.43.2" } }],
      ["limits.sqlite", { status: { ...p1.status, octetLength: "supported" } }],
      ["the export was not refused", { exported: reportOf("P2").exported }],
      ["the explanation", { explanation: "Nothing was made." }],
    ] as const)
      expect(
        disagreements(change("P1", changed as Partial<StartReport>)).map((problem) =>
          problem.startsWith(what),
        ),
        what,
      ).toContain(true);
    const refused = disagreements(change("P2", { exported: p1.exported }));
    expect(refused[0]).toStartWith("the export was not made");
  });

  test("a library of the wrong version, a silent refusal and indistinguishable libraries fail", () => {
    expect(judge("P1", reportOf("P2"))).toEqual([expect.stringContaining("expected 3.42.x")]);
    expect(judge("P2", reportOf("P1"))).toEqual([expect.stringContaining("expected 3.43.x")]);
    expect(judge("P3", reportOf("C1"))).toEqual([expect.stringContaining("was refused")]);
    const c1 = reportOf("C1");
    const quiet = c1.log.filter((line) => !line.includes("was not loaded"));
    const requested = { ...CURRENT, octetLength: true };
    expect(judge("C1", { ...c1, log: quiet }, requested)).toEqual([
      expect.stringContaining("not reported as refused"),
    ]);
    expect(judge("C1", { ...c1, first: requested }, { ...SYSTEM, octetLength: false })).toEqual([
      expect.stringContaining("loaded first"),
    ]);
    expect(judge("C1", c1, c1.connection)).toEqual([expect.stringContaining("cannot tell")]);
  });

  test("lint must refuse the wrong import order and pass the restored one", () => {
    expect(lintProblems()).toEqual([]);
    const right =
      'import "../db/sqlite-bootstrap.js";\nimport { first } from "./opens-a-database.js";\n';
    expect(lintProblems(right)).toEqual(["lint does not refuse the wrong import order"]);
  });

  test.skipIf(process.platform === "darwin")(
    "the script itself refuses a platform where Bun ignores the setting",
    () => {
      const run = Bun.spawnSync(
        [process.execPath, "scripts/prove-sqlite-library.ts", "--sqlite-3.42=a", "--sqlite-3.43=b"],
        { cwd: ROOT },
      );
      expect([run.exitCode, run.stdout.toString()]).toEqual([2, ""]);
      expect(run.stderr.toString()).toContain("needs macOS");
    },
  );
});
