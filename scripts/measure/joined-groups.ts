/**
 * How many independent items are left when groups that look alike are counted as
 * one (#918). The README of a labelled set has a table of the likenesses its
 * readers named: what is alike, the rows, and the groups and detection limits
 * that remain. This derives the numbers from the rows, so a test can hold the
 * table to them.
 */

import { minimumDetectableDifference } from "./detectable-difference";

/** One line of the table: `3+5+7, 23+27` names two likenesses by the numbers in the row ids. */
export interface Likeness {
  rows: string[][];
  /** The groups and limits when only this line is joined. */
  alone: string;
  /** The same when every line above it is joined too. */
  cumulative: string;
}

/** The table under the heading cell `title`. */
export function likenessTable(markdown: string, title: string): Likeness[] {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`| ${title} |`));
  if (start === -1) throw new Error(`no table is headed ${title}`);
  const end = lines.findIndex((line, i) => i > start && !line.startsWith("|"));
  return lines.slice(start + 2, end === -1 ? undefined : end).map((line) => {
    const [, joined, alone, cumulative] = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (!joined || !alone || !cumulative) throw new Error(`not a likeness: ${line}`);
    return { rows: joined.split(", ").map((ids) => ids.split("+")), alone, cumulative };
  });
}

/**
 * The groups left when each of `joins` counts as one item. Rows bring their whole
 * group along, and joins that share a group chain.
 */
export function joinGroups(
  groupOf: ReadonlyMap<string, string>,
  joins: readonly (readonly string[])[],
): Set<string>[] {
  let groups = [...new Set(groupOf.values())].map((group) => new Set([group]));
  for (const join of joins) {
    if (new Set(join).size < 2) throw new Error(`${join.join("+")} joins nothing`);
    const wanted = join.map((id) => {
      const group = groupOf.get(id);
      if (group === undefined) throw new Error(`${id} is not a scored row`);
      return group;
    });
    const hit = groups.filter((set) => wanted.some((group) => set.has(group)));
    groups = [
      ...groups.filter((set) => !hit.includes(set)),
      new Set(hit.flatMap((set) => [...set])),
    ];
  }
  return groups;
}

/** The exact arithmetic is slow, and a table repeats its counts. */
const described = new Map<number, string>();

/** `46: 16.7 / 21.1 / 24.5`: the items, and the points detected at 0, 2.5 and 5% lost. */
export function describeLimits(items: number): string {
  const known = described.get(items);
  if (known !== undefined) return known;
  const points = [0, 0.025, 0.05].map((lost) => {
    const difference = minimumDetectableDifference(items, lost);
    return difference === null ? "none" : (difference * 100).toFixed(1);
  });
  const text = `${items}: ${points.join(" / ")}`;
  described.set(items, text);
  return text;
}

/** What each line of the table has to say, given the rows. */
export function deriveLikenesses(
  table: readonly Pick<Likeness, "rows">[],
  groupOf: ReadonlyMap<string, string>,
): Likeness[] {
  return table.map(({ rows }, i) => ({
    rows,
    alone: describeLimits(joinGroups(groupOf, rows).length),
    cumulative: describeLimits(
      joinGroups(
        groupOf,
        table.slice(0, i + 1).flatMap((line) => line.rows),
      ).length,
    ),
  }));
}
