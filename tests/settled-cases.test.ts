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
  expect(code).toBe(1);
});
