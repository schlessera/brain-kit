/**
 * Run by `settled-cases.test.ts`: capped cases over a fixture that later hooks remove.
 * `settled-next-file.run.ts` runs after it and sees what its last case left.
 */
import { afterEach, beforeEach, expect, spyOn } from "bun:test";
import { watchdogMs } from "../../scripts/test-deadlines";
import { installSettledCases } from "../helpers/settled-cases";

const test = installSettledCases(1_000);
let open = false;
let restoreClock = () => {};
beforeEach(() => {
  const clock = spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 6, 12, 12));
  restoreClock = () => clock.mockRestore();
});
afterEach(() => {
  open = false;
});
// A second hook: a wait that gives up must not cost any of those behind it.
afterEach(() => restoreClock());
function read(from: string) {
  if (!open) throw new Error(`FIXTURE_GONE_UNDER_ITS_CASE: ${from}`);
  console.log(`READ_OPEN_FIXTURE: ${from}`);
}

test(
  "capped, then ends",
  async () => {
    open = true;
    await Bun.sleep(300);
    read("late reader");
  },
  50,
);
test(
  "capped, then throws",
  async () => {
    open = true;
    await Bun.sleep(300);
    read("late thrower");
    expect("late", "LATE_ASSERTION").toBe("early");
  },
  50,
);
test(
  "never ends",
  () => {
    open = true;
    return new Promise<void>(() => {});
  },
  50,
);
test("a case after a stuck one starts clean", () => {
  expect(open).toBe(false);
});
// Released by the next case, so it ends after the wait under every load factor.
let release = () => {};
test(
  "outlasts the wait, then throws",
  async () => {
    open = true;
    await new Promise<void>((resolve) => (release = resolve));
    throw new Error("LATER_THAN_THE_WAIT");
  },
  50,
);
test("a case during a very late error stays its own", async () => {
  expect(open).toBe(false);
  release();
  await Bun.sleep(50);
});
test("an ordinary failure is still one", async () => {
  await Bun.sleep(1);
  expect("wrong", "ORDINARY_ASSERTION").toBe("right");
});
test("the next case starts clean", async () => {
  expect(open).toBe(false);
  await Bun.sleep(500);
});
test.each([
  ["Ithaca", "harbor"],
  ["Ogygia", "raft"],
] as const)(
  "row %s holds",
  async (island, cargo) => {
    open = true;
    await Bun.sleep(300);
    read(`${island} with ${cargo}`);
    if (island === "Ogygia") throw new Error("LATE_ROW");
  },
  50,
);
// Far past the helper's wait, which the load factor scales too, yet finite: a lost cap then fails by
// name instead of hanging the run.
test.each(["Scylla"])(
  "row %s outlasts the wait",
  () => {
    open = true;
    return Bun.sleep(watchdogMs(15_000));
  },
  50,
);
test.each([12, 108])("a row of %i keeps the ordinary cap", async (suitors) => {
  await Bun.sleep(200);
  expect(open).toBe(false);
  expect(suitors, "ORDINARY_ROW_ASSERTION").toBe(108);
});
// The file's last case: no later case of this file can hide what its teardown left.
test.each(["Charybdis"])("row %s never ends", () => new Promise<void>(() => {}), 50);
