/**
 * The stats history (#581): one snapshot per day in `.stats-history.jsonl`,
 * recorded by `brain maintain` and `brain stats --record`, read back by
 * `brain stats --history` as one series per field.
 */
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { hygieneCliClock } from "./hygiene-clock";
import { indexFixture } from "./index-fixture";
import {
  DAILY_DAYS,
  historySeries,
  parseHistory,
  readHistory,
  recordSnapshot,
  snapshotOf,
  STATS_HISTORY_FILE,
  thin,
  type StatsSnapshot,
} from "../src/lib/stats-history";
import type { BrainStats } from "../src/lib/stats";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) cleanup(temps.pop()!);
});

function tempBrain(opts: { empty?: boolean } = {}): string {
  const root = makeTempBrain(opts);
  temps.push(root);
  return root;
}

function stats(overrides: Partial<BrainStats> = {}): BrainStats {
  return {
    documents: 10,
    byType: { note: 6, project: 4 },
    byStatus: { active: 10 },
    byRelevance: { primary: 10 },
    tags: 5,
    links: 20,
    brokenLinks: 1,
    chunks: 30,
    embeddings: 30,
    health: {
      brokenLinkRate: 0.05,
      embeddingCoverage: 1,
      stale: 2,
      orphans: 3,
      untagged: 1,
      thresholds: { coverageFloor: 0.9, brokenLinkCeiling: 0.05 },
    },
    size: {
      corpus: { bytes: 1000, files: 11 },
      db: {
        bytes: 4096,
        tables: { documents: 10, links: 20, chunks: 30 },
        vectorSlots: { live: 30, allocated: 1024 },
      },
      freeBytes: 999,
    },
    ...overrides,
  };
}

const at = (iso: string) => new Date(`${iso}T03:00:00Z`);
const snap = (date: string, s: BrainStats = stats()) =>
  snapshotOf(s, { now: at(date), version: "0.40.0" });

function lines(root: string): string[] {
  return readFileSync(join(root, STATS_HISTORY_FILE), "utf8").split("\n").filter(Boolean);
}

describe("snapshotOf", () => {
  test("keeps the counts, health ratios and size totals, and drops the thresholds", () => {
    const s = snap("2026-09-29");
    expect(s).toStrictEqual({
      date: "2026-09-29",
      at: "2026-09-29T03:00:00.000Z",
      version: "0.40.0",
      documents: 10,
      byType: { note: 6, project: 4 },
      byStatus: { active: 10 },
      byRelevance: { primary: 10 },
      tags: 5,
      links: 20,
      brokenLinks: 1,
      chunks: 30,
      embeddings: 30,
      health: { brokenLinkRate: 0.05, embeddingCoverage: 1, stale: 2, orphans: 3, untagged: 1 },
      size: {
        corpusBytes: 1000,
        corpusFiles: 11,
        dbBytes: 4096,
        // documents + links + chunks: the tables reduced to their total
        dbRows: 60,
        vectorsLive: 30,
        vectorsAllocated: 1024,
        freeBytes: 999,
      },
    });
  });

  test("an unreadable corpus stays null, not 0", () => {
    const s = snap("2026-09-29", stats({ size: { ...stats().size, corpus: null } }));
    expect(s.size.corpusBytes).toBeNull();
    expect(s.size.corpusFiles).toBeNull();
  });
});

describe("recordSnapshot", () => {
  test("a second recording the same day replaces that day's entry", () => {
    const root = tempBrain({ empty: true });
    expect(recordSnapshot(root, snap("2026-09-28")).replaced).toBe(false);
    recordSnapshot(root, snap("2026-09-29", stats({ documents: 10 })));
    const second = recordSnapshot(root, snap("2026-09-29", stats({ documents: 12 })));
    expect(second).toEqual({ date: "2026-09-29", replaced: true, kept: 2, thinned: 0 });

    const stored = lines(root).map((l) => JSON.parse(l) as StatsSnapshot);
    expect(stored).toEqual([snap("2026-09-28"), snap("2026-09-29", stats({ documents: 12 }))]);
  });

  test("the file is one line per day, sorted by date, whatever order they were recorded in", () => {
    const root = tempBrain({ empty: true });
    recordSnapshot(root, snap("2026-09-29"));
    recordSnapshot(root, snap("2026-09-27"));
    recordSnapshot(root, snap("2026-09-28"));
    expect(lines(root).map((l) => JSON.parse(l).date)).toEqual([
      "2026-09-27",
      "2026-09-28",
      "2026-09-29",
    ]);
    expect(readFileSync(join(root, STATS_HISTORY_FILE), "utf8").slice(-2)).toBe("}\n");
  });

  test("refuses to rewrite a file with a line that is not a snapshot, and leaves it as it was", () => {
    const root = tempBrain({ empty: true });
    recordSnapshot(root, snap("2026-09-28"));
    const path = join(root, STATS_HISTORY_FILE);
    const conflicted = `<<<<<<< HEAD\n${readFileSync(path, "utf8")}=======\n>>>>>>> theirs\n`;
    writeFileSync(path, conflicted);
    expect(() => recordSnapshot(root, snap("2026-09-29"))).toThrow(/line 1 is not JSON/);
    expect(readFileSync(path, "utf8")).toBe(conflicted);

    // Valid JSON can still be an invalid snapshot. Preserve the good first line too.
    const invalid = JSON.stringify(snap("2026-09-28")) + '\n{"date":"2026-02-29"}\n';
    writeFileSync(path, invalid);
    expect(() => recordSnapshot(root, snap("2026-09-29"))).toThrow("line 2 is not a snapshot");
    expect(readFileSync(path, "utf8")).toBe(invalid);
  });
});

describe("retention", () => {
  const days = (from: string, count: number, step = 1) =>
    Array.from({ length: count }, (_, i) => ({
      date: new Date(Date.parse(`${from}T00:00:00Z`) + i * step * 86_400_000)
        .toISOString()
        .slice(0, 10),
    }));

  test("keeps every day of the last 90, then the latest of each ISO week", () => {
    // 2026-03-02 is a Monday; 210 days runs to 2026-09-27.
    const all = days("2026-03-02", 210);
    const today = "2026-09-27";
    const kept = thin(all, today).map((s) => s.date);

    // 17 full weeks precede the inclusive cutoff on Monday 2026-06-29.
    const sundays = days("2026-03-08", 17, 7);
    expect(kept).toEqual([...sundays, ...days("2026-06-29", 91)].map((s) => s.date));
  });

  test("is idempotent as the window moves: nothing it kept is dropped later", () => {
    let kept = days("2026-01-05", 120);
    let today = "2026-05-04";
    kept = thin(kept, today);
    for (let i = 0; i < 60; i++) {
      today = new Date(Date.parse(`${today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      // Everything already past yesterday's daily window was kept for good, a week straddling it included.
      const before = kept.filter(
        (s) => Date.parse(s.date) < Date.parse(today) - (DAILY_DAYS + 1) * 86_400_000,
      );
      expect(before.length).toBeGreaterThan(0);
      kept = thin([...kept, { date: today }], today);
      expect(kept.slice(0, before.length)).toEqual(before);
      expect(kept.at(-1)?.date).toBe(today);
    }
  });

  test("a week with a gap keeps whichever day it has last", () => {
    const kept = thin(
      [{ date: "2026-01-05" }, { date: "2026-01-07" }, { date: "2026-09-29" }],
      "2026-09-29",
    );
    expect(kept.map((s) => s.date)).toEqual(["2026-01-07", "2026-09-29"]);
  });

  test("recording thins in the same write", () => {
    const root = tempBrain({ empty: true });
    writeFileSync(
      join(root, STATS_HISTORY_FILE),
      ["2026-01-05", "2026-01-06", "2026-01-07"].map((d) => JSON.stringify(snap(d))).join("\n") +
        "\n",
    );
    const result = recordSnapshot(root, snap("2026-09-29"));
    expect(result).toEqual({ date: "2026-09-29", replaced: false, kept: 2, thinned: 2 });
    expect(lines(root).map((l) => JSON.parse(l).date)).toEqual(["2026-01-07", "2026-09-29"]);
  });
});

describe("historySeries", () => {
  test("one array per field, oldest first", () => {
    const h = historySeries([
      snap("2026-09-27", stats({ documents: 8 })),
      snap("2026-09-28", stats({ documents: 9 })),
    ]);
    expect(h.dates).toEqual(["2026-09-27", "2026-09-28"]);
    expect(h.recordedAt).toEqual(["2026-09-27T03:00:00.000Z", "2026-09-28T03:00:00.000Z"]);
    expect(h.versions).toEqual(["0.40.0", "0.40.0"]);
    expect(h.documents).toEqual([8, 9]);
    expect(h.health.orphans).toEqual([3, 3]);
    expect(h.health.embeddingCoverage).toEqual([1, 1]);
    expect(h.size.dbRows).toEqual([60, 60]);
    expect(h.byType).toEqual({ note: [6, 6], project: [4, 4] });
  });

  test("a field an older snapshot lacks reads null, never 0", () => {
    // An older line: no health block at all, no size, no byRelevance.
    const old = {
      date: "2026-09-01",
      at: "2026-09-01T03:00:00.000Z",
      version: "0.39.0",
      documents: 7,
      byType: { note: 7 },
    };
    const h = historySeries(
      parseHistory(`${JSON.stringify(old)}\n${JSON.stringify(snap("2026-09-02"))}\n`),
    );
    expect(h.versions).toEqual(["0.39.0", "0.40.0"]);
    expect(h.health.orphans).toEqual([null, 3]);
    expect(h.health.stale).toEqual([null, 2]);
    expect(h.size.freeBytes).toEqual([null, 999]);
    expect(h.tags).toEqual([null, 5]);
    expect(h.byRelevance).toEqual({ primary: [null, 10] });
    // A type the older snapshot did not have is a real zero there: it has a byType.
    expect(h.byType).toEqual({ note: [7, 6], project: [0, 4] });
  });

  test("a measured null stays null", () => {
    const h = historySeries([snap("2026-09-01", stats({ embeddings: null }))]);
    expect(h.embeddings).toEqual([null]);
  });

  test("--since keeps snapshots on and after the day", () => {
    const all = [
      snap("2026-09-01", stats({ byType: { study: 10 } })),
      snap("2026-09-02"),
      snap("2026-09-03", stats({ documents: 11, byType: { note: 11 } })),
    ];
    const filtered = historySeries(all, "2026-09-02");
    expect(filtered.dates).toEqual(["2026-09-02", "2026-09-03"]);
    expect(filtered.documents).toEqual([10, 11]);
    expect(filtered.byType).toEqual({ note: [6, 11], project: [4, 0] });
    const empty = historySeries(all, "2026-10-01");
    expect(empty.dates).toEqual([]);
    expect(empty.documents).toEqual([]);
    expect(empty.byType).toEqual({});
  });

  test("two lines for one day (a merge of two clones) resolve to the later recording", () => {
    const early = snapshotOf(stats({ documents: 1 }), {
      now: new Date("2026-09-02T01:00:00Z"),
      version: "0.40.0",
    });
    const late = snapshotOf(stats({ documents: 2 }), {
      now: new Date("2026-09-02T23:00:00Z"),
      version: "0.40.0",
    });
    for (const text of [
      `${JSON.stringify(late)}\n${JSON.stringify(early)}\n`,
      `${JSON.stringify(early)}\n${JSON.stringify(late)}\n`,
    ]) {
      const parsed = parseHistory(text);
      expect(parsed).toEqual([late]);
      expect(historySeries(parsed).documents).toEqual([2]);
    }
  });
});

describe("the CLI", () => {
  test("brain maintain run twice on the same day leaves exactly one snapshot", async () => {
    const root = tempBrain();
    const run = hygieneCliClock(tempBrain({ empty: true }));
    for (const [action, instant] of [
      ["recorded", "2026-07-12T00:00:00.000Z"],
      ["replaced", "2026-07-12T23:59:59.999Z"],
    ]) {
      const { stdout, code, stderr } = await run(root, ["maintain", "--no-git", "--json"], instant);
      expect(code, stderr).toBe(0);
      const steps = JSON.parse(stdout).filter((s: { step: string }) => s.step === "stats");
      expect(steps.map((s: { result: string }) => s.result)).toEqual([
        `ok — ${action} 2026-07-12 in .stats-history.jsonl (1 snapshot kept)`,
      ]);
      const stored = lines(root);
      expect(stored).toHaveLength(1);
      expect(JSON.parse(stored[0])).toMatchObject({
        date: "2026-07-12",
        at: instant,
        documents: 25,
      });
    }
    // Two full maintain runs: past the 30s default under a loaded suite.
  }, 120_000);

  test("brain index --force leaves the history intact", async () => {
    const root = tempBrain();
    const documents = await indexFixture(root);
    const recorded = await runCliInProcess(root, ["stats", "--record", "--json"]);
    expect(recorded.code, recorded.stderr).toBe(0);
    const before = readFileSync(join(root, STATS_HISTORY_FILE), "utf8");
    expect(JSON.parse(before).documents).toBe(documents);
    const rebuilt = await runCli(root, ["index", "--force", "--json"]);
    expect(rebuilt.code, rebuilt.stderr).toBe(0);
    expect(JSON.parse(rebuilt.stdout)).toMatchObject({ updated: documents, unchanged: 0 });
    expect(readFileSync(join(root, STATS_HISTORY_FILE), "utf8")).toBe(before);
  });

  test("recording preserves current figures; trend evidence reflects the history available before the write", async () => {
    const root = tempBrain();
    const documents = await indexFixture(root);
    const instant = "2026-07-12T12:00:00.000Z";
    const run = hygieneCliClock(tempBrain({ empty: true }));
    const read = async () => {
      setSystemTime(new Date(instant));
      try {
        const result = await runCliInProcess(root, ["stats", "--json"]);
        expect(result.code, result.stderr).toBe(0);
        return JSON.parse(result.stdout);
      } finally {
        setSystemTime();
      }
    };
    const plain = await read();
    expect(existsSync(join(root, STATS_HISTORY_FILE))).toBe(false);
    const recording = await run(root, ["stats", "--record", "--json"], instant);
    expect(recording.code, recording.stderr).toBe(0);
    const recorded = JSON.parse(recording.stdout);
    const stored = readFileSync(join(root, STATS_HISTORY_FILE), "utf8");
    expect(JSON.parse(stored)).toMatchObject({ at: instant, documents, links: 37, brokenLinks: 2 });
    const after = await read();
    expect(readFileSync(join(root, STATS_HISTORY_FILE), "utf8")).toBe(stored);

    // Only the free space on the shared volume can move between measurements.
    const figures = ({ trends: _trends, ...stats }: BrainStats) => ({
      ...stats,
      size: { ...stats.size, freeBytes: null },
    });
    expect(figures(recorded)).toEqual(figures(plain));
    expect(figures(after)).toEqual(figures(plain));
    expect(plain.trends.verdicts).toHaveLength(3);
    expect(recorded.trends).toEqual(plain.trends);
    expect(
      after.trends.verdicts.find((v: { metric: string }) => v.metric === "orphans").recent,
    ).toMatchObject({ samples: 1, dates: ["2026-07-12"], median: 1 });
    expect(recording.stderr.trim()).toBe(
      "History: recorded 2026-07-12 in .stats-history.jsonl (1 snapshot kept)",
    );
  });

  test("the history file is not indexed, validated or audited", async () => {
    const root = tempBrain();
    const indexed = await indexFixture(root);
    const recorded = await runCliInProcess(root, ["stats", "--record", "--json"]);
    expect(recorded.code, recorded.stderr).toBe(0);
    const docs = JSON.parse(recorded.stdout).documents;
    expect(docs).toBe(indexed);
    // A history line that would be a finding anywhere it was read as a document.
    writeFileSync(
      join(root, STATS_HISTORY_FILE),
      `${JSON.stringify({ date: "2026-01-01", note: "# Title [[nowhere]] #tag" })}\n` +
        readFileSync(join(root, STATS_HISTORY_FILE), "utf8"),
    );
    const rebuilt = await runCli(root, ["index", "--force", "--json"]);
    expect(rebuilt.code, rebuilt.stderr).toBe(0);
    expect(JSON.parse(rebuilt.stdout)).toMatchObject({ updated: docs, unchanged: 0 });
    const current = await runCliInProcess(root, ["stats", "--json"]);
    expect(current.code, current.stderr).toBe(0);
    expect(JSON.parse(current.stdout).documents).toBe(docs);
    for (const command of [
      ["validate", "--json"],
      ["audit", "--json"],
      ["list", "--json", "--limit", "100"],
    ]) {
      const { stdout, code, stderr } = await runCliInProcess(root, command);
      expect(code, stderr).toBe(0);
      const report = JSON.parse(stdout);
      if (command[0] === "list") {
        expect(report).toContainEqual(
          expect.objectContaining({ path: "context/current-focus.md" }),
        );
      } else {
        expect(report.errors).toBe(0);
        expect(report.issues.length).toBeGreaterThan(0);
      }
      expect(stdout, command.join(" ")).not.toContain("stats-history");
    }
  });

  test("brain stats --history --json returns the recorded series, and --since filters it", async () => {
    const root = tempBrain();
    writeFileSync(
      join(root, STATS_HISTORY_FILE),
      [snap("2026-09-01", stats({ documents: 8 })), snap("2026-09-02", stats({ documents: 9 }))]
        .map((s) => JSON.stringify(s))
        .join("\n") + "\n",
    );
    // Independent views of the same immutable history. Wait for every
    // process before any assertion can trigger fixture cleanup.
    const [full, human] = await Promise.all([
      runCli(root, ["stats", "--history", "--json"]),
      runCli(root, ["stats", "--history", "--human"]),
    ]);
    const filtered = await runCliInProcess(root, [
      "stats",
      "--history",
      "--since",
      "2026-09-02",
      "--json",
    ]);
    for (const result of [full, filtered, human]) expect(result.code, result.stderr).toBe(0);
    const all = JSON.parse(full.stdout);
    expect(all.dates).toEqual(["2026-09-01", "2026-09-02"]);
    expect(all.documents).toEqual([8, 9]);
    expect(all.health.orphans).toEqual([3, 3]);
    const since = JSON.parse(filtered.stdout);
    expect(since.dates).toEqual(["2026-09-02"]);
    expect(since.documents).toEqual([9]);
    expect(since.recordedAt).toEqual(["2026-09-02T03:00:00.000Z"]);
    expect(
      human.stdout
        .trim()
        .split("\n")
        .slice(2, 5)
        .map((line) => line.trim().split(/\s+/)),
    ).toEqual([
      ["date", "documents", "orphans", "stale", "coverage", "broken"],
      ["2026-09-01", "8", "3", "2", "100.0%", "5.0%"],
      ["2026-09-02", "9", "3", "2", "100.0%", "5.0%"],
    ]);
    expect(human.stdout).toContain("Stats history (2 snapshots, 2026-09-01 – 2026-09-02)");
  });

  test("no history is an empty series, not an error", async () => {
    const root = tempBrain();
    const { stdout, code } = await runCli(root, ["stats", "--history", "--json"]);
    expect(code).toBe(0);
    const h = JSON.parse(stdout);
    expect(h.dates).toEqual([]);
    expect(h.documents).toEqual([]);
    expect(readHistory(root)).toEqual([]);
    expect(existsSync(join(root, STATS_HISTORY_FILE))).toBe(false);
  });

  test("usage errors: --since needs a real date and --history; --history and --record do not mix", async () => {
    const root = tempBrain();
    for (const [args, reason] of [
      [["--history", "--since", "2026-13-01"], "--since takes a date as YYYY-MM-DD"],
      [["--history", "--since", "2026-02-29"], "--since takes a date as YYYY-MM-DD"],
      [["--since", "2026-09-01"], "--since only applies with --history"],
      [
        ["--history", "--record"],
        "--history reads the snapshots; it cannot be combined with --record",
      ],
    ] satisfies [string[], string][]) {
      const run = args.includes("--record") ? runCli : runCliInProcess;
      const result = await run(root, ["stats", ...args, "--json"]);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(reason);
      expect(existsSync(join(root, STATS_HISTORY_FILE))).toBe(false);
    }
  });
});
