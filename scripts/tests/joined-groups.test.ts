/** Counting groups that look alike as one item (`scripts/measure/joined-groups.ts`). */
import { describe, expect, test } from "bun:test";
import {
  deriveLikenesses,
  describeLimits,
  joinGroups,
  likenessTable,
} from "../measure/joined-groups";

// a and b are a minimal pair, and so are c and d.
const groupOf = new Map([
  ["a", "one"],
  ["b", "one"],
  ["c", "two"],
  ["d", "two"],
  ["e", "three"],
  ["f", "four"],
]);
const left = (...joins: string[][]) => joinGroups(groupOf, joins).length;

describe("joining groups", () => {
  test("a row brings its group along, so joins are counted in groups and not in rows", () => {
    expect(left()).toBe(4);
    expect(left(["a", "c"])).toBe(3);
    // Two joins of two rows, but one pair of groups.
    expect(left(["a", "c"], ["b", "d"])).toBe(3);
    expect(left(["a", "b"])).toBe(4);
  });

  test("joins that meet in a group chain, in any order", () => {
    expect(left(["a", "c"], ["d", "e"])).toBe(2);
    expect(left(["a", "c"], ["e", "f"], ["b", "f"])).toBe(1);
    expect(left(["b", "f"], ["e", "f"], ["a", "c"])).toBe(1);
  });

  test("an unknown row, and a join of one row, are refused", () => {
    expect(() => left(["a", "z"])).toThrow("z is not a scored row");
    expect(() => left(["a", "a"])).toThrow("a+a joins nothing");
  });
});

describe("the table of likenesses", () => {
  const markdown = [
    "| rows alike | Joined rows | Alone | With the lines above |",
    "| --- | --- | --- | --- |",
    "| first | a+c | x | y |",
    "| second | d+e, e+f | x | y |",
    "",
    "| other | Joined rows | Alone | With the lines above |",
  ].join("\n");

  test("is read by its heading, up to its end", () => {
    expect(likenessTable(markdown, "rows alike")).toEqual([
      { rows: [["a", "c"]], alone: "x", cumulative: "y" },
      {
        rows: [
          ["d", "e"],
          ["e", "f"],
        ],
        alone: "x",
        cumulative: "y",
      },
    ]);
    expect(() => likenessTable(markdown, "missing")).toThrow("no table is headed missing");
  });

  test("a line alone and with the lines above are two counts", () => {
    const derived = deriveLikenesses(likenessTable(markdown, "rows alike"), groupOf);
    expect(derived.map((line) => [line.alone, line.cumulative])).toEqual([
      [describeLimits(3), describeLimits(3)],
      [describeLimits(2), describeLimits(1)],
    ]);
  });

  test("the limits are the ones detectable-difference prints", () => {
    expect(describeLimits(50)).toBe("50: 15.4 / 19.8 / 23.0");
    expect(describeLimits(1)).toBe("1: none / none / none");
  });
});
