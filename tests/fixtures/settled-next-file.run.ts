/** Run by `settled-cases.test.ts` after `settled-cases.run.ts`, whose last case never ends. */
import { expect, test } from "bun:test";

test("the next file has the real clock", () => {
  expect(Date.now()).not.toBe(Date.UTC(2026, 6, 12, 12));
});
