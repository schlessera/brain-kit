import { expect, test } from "bun:test";
import { cls } from "../probes/reload-stability/observe.ts";

const shift = (startTime: number, hadRecentInput = false) => ({
  startTime,
  hadRecentInput,
  value: 0.125,
  sources: [],
});

test("CLS picks the largest window and recent input cannot bridge a one-second gap", () => {
  expect(cls([shift(10), shift(940, true), shift(1010), shift(2009), shift(4100)])).toBe(0.25);
});

test("CLS starts a new window at five seconds even with short gaps", () => {
  expect(cls([0, 900, 1800, 2700, 3600, 4500, 4999, 5000].map((t) => shift(t)))).toBe(0.875);
});
