import { expect, test } from "bun:test";
import { day, labels } from "./day";
import { cap, eligible, measure, methods, rank } from "./compare";

test("the day has a rationale for each observation and four distinct opportunities", () => {
  expect(day.map(({ id }) => id)).toEqual(Object.keys(labels));
  expect(Object.values(labels).filter(([worth]) => worth)).toHaveLength(4);
  expect(Object.values(labels).every(([, why]) => why.length > 0)).toBe(true);
});

test("saved, dismissed, syndicated and unverified items never reach a judge", () => {
  expect(eligible(day).map(({ id }) => id)).toEqual([
    "A",
    "C",
    "D",
    "G",
    "H",
    "J",
    "K",
    "L",
    "M",
    "N",
  ]);
});

test("a full day stops at three even when another opportunity would score", () => {
  expect(measure(rank(day, methods.agentStub), cap)).toEqual({
    shown: ["D", "C", "G"],
    hits: 3,
    precision: 1,
  });
});

test("quiet days are never padded and unused slots do not earn credit", () => {
  expect(
    measure(
      rank(
        day.filter(({ id }) => id === "K" || id === "J"),
        methods.agentStub,
      ),
      cap,
    ),
  ).toEqual({ shown: ["K"], hits: 1, precision: 1 / 3 });
  expect(measure(rank([], methods.literal), cap)).toEqual({ shown: [], hits: 0, precision: 0 });
});

test.each([
  ["literal", ["A", "H", "D", "G", "L"], 1],
  ["classify", ["D", "C", "K", "G", "H"], 3],
  ["agentStub", ["D", "C", "G", "L", "K"], 3],
] as const)("%s reproduces the reported shortlist and precision", (method, topFive, hits) => {
  const ranked = rank(day, methods[method]);
  expect(measure(ranked, 5).shown).toEqual([...topFive]);
  expect(measure(ranked, cap)).toEqual({ shown: topFive.slice(0, 3), hits, precision: hits / 3 });
});
