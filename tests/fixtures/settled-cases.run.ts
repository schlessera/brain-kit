/** Run by `settled-cases.test.ts`: capped cases over a fixture that a later hook removes. */
import { afterEach, expect } from "bun:test";
import { installSettledCases } from "../helpers/settled-cases";

const test = installSettledCases(1_000);
let open = false;
afterEach(() => {
  open = false;
});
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
test("never ends", () => new Promise<void>(() => {}), 50);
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
// Far past the helper's wait, yet finite: a lost cap then fails by name instead of hanging the run.
test.each(["Scylla"])("row %s outlasts the wait", () => Bun.sleep(15_000), 50);
test.each([12, 108])("a row of %i keeps the ordinary cap", async (suitors) => {
  await Bun.sleep(200);
  expect(open).toBe(false);
  expect(suitors, "ORDINARY_ROW_ASSERTION").toBe(108);
});
