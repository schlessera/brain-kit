/** A capped case ends before its fixture goes and before the next case starts (#6796). */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { watchdogMs } from "../scripts/test-deadlines";

async function run(...files: string[]) {
  const child = Bun.spawn(
    [
      process.execPath,
      "test",
      "--timeout",
      String(watchdogMs(30_000)),
      ...files.map((file) => `./tests/fixtures/${file}.run.ts`),
    ],
    {
      cwd: join(import.meta.dir, ".."),
      // Under an agent, Bun leaves passing cases out of the output read below.
      env: { ...process.env, AGENT: "0" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { seen: out + err, code };
}

test("a capped body ends over its open fixture, keeps its late error, and is named and cleaned up after when it never ends", async () => {
  const { seen, code } = await run("settled-cases", "settled-next-file");
  expect(seen, "THE_FIXTURE_OUTLIVES_THE_BODY").not.toContain("FIXTURE_GONE_UNDER_ITS_CASE");
  expect(seen).toContain("READ_OPEN_FIXTURE: late reader");
  expect(seen).toContain("READ_OPEN_FIXTURE: late thrower");
  expect(seen, "A_LATE_ERROR_NAMES_ITS_CASE").toContain(
    '"capped, then throws" passed its cap, then threw:',
  );
  expect(seen, "A_STUCK_BODY_IS_NAMED").toContain('waiting for the body of "never ends" to end');
  expect(seen, "NO_ERROR_BETWEEN_CASES").not.toContain("Unhandled error between tests");
  expect(seen, "TEARDOWN_FOLLOWS_A_STUCK_BODY").toContain(
    "(pass) a case after a stuck one starts clean",
  );
  expect(seen, "TEARDOWN_FOLLOWS_A_STUCK_LAST_CASE").toContain(
    "(pass) the next file has the real clock",
  );
  expect(seen, "AN_ERROR_AFTER_THE_WAIT_NAMES_ITS_CASE").toContain(
    '"outlasts the wait, then throws" passed its cap, then threw:',
  );
  expect(seen).toContain("(pass) a case during a very late error stays its own");
  for (const name of [
    "capped, then ends",
    "capped, then throws",
    "never ends",
    "outlasts the wait, then throws",
  ])
    expect(seen, "THE_CAP_STILL_FAILS_ITS_CASE").toContain(`(fail) ${name}`);
  expect(seen, "A_BROKEN_ASSERTION_STILL_FAILS").toContain(
    "(fail) an ordinary failure is still one",
  );
  expect(seen).toContain("ORDINARY_ASSERTION");
  expect(seen).toContain("(pass) the next case starts clean");
  // Parameterized cases: the whole row, its own cap, and the row that failed.
  for (const row of ["Ithaca with harbor", "Ogygia with raft"])
    expect(seen, "A_ROW_IS_SPREAD_OVER_ITS_BODY").toContain(`READ_OPEN_FIXTURE: ${row}`);
  for (const row of [
    "row Ithaca holds",
    "row Ogygia holds",
    "row Scylla outlasts the wait",
    "row Charybdis never ends",
  ])
    expect(seen, "THE_ROW_CAP_STILL_FAILS_ITS_CASE").toContain(`(fail) ${row}`);
  expect(seen, "A_LATE_ERROR_NAMES_ITS_ROW").toContain(
    '"row Ogygia holds raft" passed its cap, then threw:',
  );
  for (const row of ["row Scylla outlasts the wait", "row Charybdis never ends"])
    expect(seen, "A_STUCK_ROW_IS_NAMED").toContain(`waiting for the body of "${row}" to end`);
  expect(seen).toContain("(fail) a row of 12 keeps the ordinary cap");
  expect(seen).toContain("ORDINARY_ROW_ASSERTION");
  expect(seen).toContain("(pass) a row of 108 keeps the ordinary cap");
  expect(code).toBe(1);
});

test("a capped body is still reported while a command in this process captures the console", async () => {
  const { seen, code } = await run("settled-capture");
  for (const name of ["row Circe holds a command", "holds a command for good"])
    expect(seen, "A_CAPTURED_STUCK_BODY_IS_NAMED").toContain(
      `"${name}" passed its cap and is still running:`,
    );
  expect(seen, "A_LATE_ERROR_ESCAPES_ANOTHER_CAPTURE").toContain(
    '"throws during the next command" passed its cap, then threw:',
  );
  expect(seen).toContain("LATE_UNDER_CAPTURE");
  expect(seen, "AN_UNPRINTABLE_ERROR_NAMES_ITS_CASE").toContain(
    '"throws what cannot be printed" passed its cap, then threw:',
  );
  expect(seen, "NO_ERROR_BETWEEN_CASES").not.toContain("Unhandled error between tests");
  for (const name of [
    "row Circe holds a command",
    "throws during the next command",
    "throws what cannot be printed",
    "holds a command for good",
  ])
    expect(seen, "THE_CAP_STILL_FAILS_ITS_CASE").toContain(`(fail) ${name}`);
  for (const name of [
    "the held command returns its own output",
    "a command that ran meanwhile returns its own output",
    "a case after an unprintable error starts clean",
  ])
    expect(seen, "THE_CAPTURE_KEEPS_ONLY_ITS_OWN_OUTPUT").toContain(`(pass) ${name}`);
  expect(seen, "CAPTURED_OUTPUT_STAYS_CAPTURED").not.toMatch(/^CLI_/m);
  expect(code).toBe(1);
});
