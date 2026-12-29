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
