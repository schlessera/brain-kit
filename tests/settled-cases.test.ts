/** A capped case ends before its fixture goes and before the next case starts (#6796). */
import { expect, test } from "bun:test";
import { join } from "node:path";

test("a capped body ends over its open fixture, keeps its late error, and is named when it never ends", async () => {
  const child = Bun.spawn(
    [process.execPath, "test", "--timeout", "30000", "./tests/fixtures/settled-cases.run.ts"],
    { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const seen = out + err;
  expect(seen, "THE_FIXTURE_OUTLIVES_THE_BODY").not.toContain("FIXTURE_GONE_UNDER_ITS_CASE");
  expect(seen).toContain("READ_OPEN_FIXTURE: late reader");
  expect(seen).toContain("READ_OPEN_FIXTURE: late thrower");
  expect(seen, "A_LATE_ERROR_NAMES_ITS_CASE").toContain(
    '"capped, then throws" passed its cap, then threw:',
  );
  expect(seen, "A_STUCK_BODY_IS_NAMED").toContain('waiting for the body of "never ends" to end');
  expect(seen, "NO_ERROR_BETWEEN_CASES").not.toContain("Unhandled error between tests");
  for (const name of ["capped, then ends", "capped, then throws", "never ends"])
    expect(seen, "THE_CAP_STILL_FAILS_ITS_CASE").toContain(`(fail) ${name}`);
  expect(seen, "A_BROKEN_ASSERTION_STILL_FAILS").toContain(
    "(fail) an ordinary failure is still one",
  );
  expect(seen).toContain("ORDINARY_ASSERTION");
  expect(seen).toContain("(pass) the next case starts clean");
  // Parameterized cases: the whole row, its own cap, and the row that failed.
  for (const row of ["Ithaca with harbor", "Ogygia with raft"])
    expect(seen, "A_ROW_IS_SPREAD_OVER_ITS_BODY").toContain(`READ_OPEN_FIXTURE: ${row}`);
  for (const row of ["row Ithaca holds", "row Ogygia holds", "row Scylla outlasts the wait"])
    expect(seen, "THE_ROW_CAP_STILL_FAILS_ITS_CASE").toContain(`(fail) ${row}`);
  expect(seen, "A_LATE_ERROR_NAMES_ITS_ROW").toContain(
    '"row Ogygia holds raft" passed its cap, then threw:',
  );
  expect(seen, "A_STUCK_ROW_IS_NAMED").toContain(
    'waiting for the body of "row Scylla outlasts the wait" to end',
  );
  expect(seen).toContain("(fail) a row of 12 keeps the ordinary cap");
  expect(seen).toContain("ORDINARY_ROW_ASSERTION");
  expect(seen).toContain("(pass) a row of 108 keeps the ordinary cap");
  expect(code).toBe(1);
});
