import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { cleanup, makeTempBrain } from "./cli-harness";
import { hygieneCliClock } from "./hygiene-clock";
import { indexFixture } from "./index-fixture";
import { STATS_HISTORY_FILE } from "../src/lib/stats-history";
import { readStatsTrends } from "../src/lib/stats-trends";

const roots: string[] = [];
afterEach(() => {
  while (roots.length) cleanup(roots.pop()!);
});

const now = new Date("2026-07-12T12:00:00.000Z");

async function fixture() {
  const root = makeTempBrain();
  const scratch = makeTempBrain({ empty: true });
  roots.push(root, scratch);
  const documents = await indexFixture(root);
  const clock = hygieneCliClock(scratch);
  const run = (args: string[]) => clock(root, args, now.toISOString());
  return { root, documents, run };
}

test("real stats, history, briefing and maintain reuse nonempty core verdicts; evaluation never writes history", async () => {
  const { root, documents, run } = await fixture();
  const rows = Array.from({ length: 14 }, (_, i) => {
    const date = new Date(Date.UTC(2026, 5, 29 + i)).toISOString().slice(0, 10);
    return {
      date,
      at: date + "T00:00:00.000Z",
      version: "0.40.0",
      links: 100,
      brokenLinks: i < 7 ? 0 : 10,
      health: {
        embeddingCoverage: i < 7 ? 1 : 0.7,
        brokenLinkRate: i < 7 ? 0 : 0.1,
        orphans: i < 7 ? 10 : 15,
      },
    };
  });
  const path = join(root, STATS_HISTORY_FILE);
  const original = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(path, original);
  const expected = readStatsTrends(root, { coverageFloor: 0.9, brokenLinkCeiling: 0.05 }, now);
  expect(expected.evaluatedAt).toBe(now.toISOString());
  expect(
    expected.verdicts.map((v) => [v.metric, v.state, v.baseline.median, v.recent.median]),
  ).toEqual([
    ["embeddingCoverage", "warning", 1, 0.7],
    ["brokenLinks", "warning", 0, 0.1],
    ["orphans", "warning", 10, 15],
  ]);
  for (const command of [
    ["stats"],
    ["stats", "--json"],
    ["stats", "--history", "--since", rows[13].date, "--json"],
  ]) {
    const result = await run(command);
    expect(result.code, result.stderr).toBe(0);
    const value = JSON.parse(result.stdout);
    expect(value.trends).toEqual(expected);
    if (command.includes("--history")) {
      expect(value.dates).toEqual(["2026-07-12"]);
      expect(value.brokenLinks).toEqual([10]);
    } else {
      expect(value.documents).toBe(documents);
    }
    expect(readFileSync(path, "utf8")).toBe(original);
  }
  // Piped stats defaults to JSON. Exercise the human renderer explicitly.
  for (const command of [["stats", "--human"], ["briefing"]]) {
    const result = await run(command);
    expect(result.code, result.stderr).toBe(0);
    const prefix = command[0] === "briefing" ? "> **Warning:** " : "Trend: ";
    const lines = result.stdout.split("\n").map((line) => line.trim());
    for (const v of expected.verdicts) {
      expect(
        lines.filter((line) => line === prefix + v.message),
        v.metric,
      ).toHaveLength(1);
    }
    expect(readFileSync(path, "utf8")).toBe(original);
  }
  const maintain = await run(["maintain", "--no-git", "--json"]);
  expect(maintain.code, maintain.stderr).toBe(0);
  const stats = JSON.parse(maintain.stdout).find((r: { step: string }) => r.step === "stats");
  expect(stats.trends).toEqual(expected);
  expect(stats.result).toBe("ok — replaced 2026-07-12 in .stats-history.jsonl (14 snapshots kept)");
  const recorded = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((r) => JSON.parse(r));
  expect(recorded).toHaveLength(14);
  expect(recorded.at(-1)).toMatchObject({
    date: "2026-07-12",
    at: now.toISOString(),
    documents,
    links: 37,
    brokenLinks: 2,
    health: { orphans: 1, embeddingCoverage: null },
  });
  expect(recorded.at(-1)).not.toHaveProperty("trends");
  expect(recorded.slice(0, 13)).toEqual(rows.slice(0, 13));
}, 120_000);

test("no history is an explicit insufficient verdict with no briefing warnings or new file", async () => {
  const { root, run } = await fixture();
  const result = await run(["stats", "--json"]);
  expect(result.code).toBe(0);
  const { trends } = JSON.parse(result.stdout);
  expect(trends.verdicts.map((v: { state: string }) => v.state)).toEqual([
    "insufficient",
    "insufficient",
    "insufficient",
  ]);
  const briefing = await run(["briefing"]);
  expect(briefing.code, briefing.stderr).toBe(0);
  expect(briefing.stdout).toContain("## Current Focus");
  expect(briefing.stdout).not.toContain("Initial policy thresholds");
  for (const v of trends.verdicts) expect(briefing.stdout).not.toContain(v.message);
  expect(existsSync(join(root, STATS_HISTORY_FILE))).toBe(false);
});
