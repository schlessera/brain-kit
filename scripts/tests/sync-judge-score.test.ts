import { describe, expect, test } from "bun:test";

import {
  fileDestructive,
  fileHarm,
  meetsMinPrecision,
  pairDestructive,
  pairHarm,
  percentile,
  scoreJudge,
  wrongToFail,
  type JudgeSample,
  type JudgeScore,
} from "../measure/sync-judge-score";
import {
  FILE_DECISIONS,
  PAIR_DECISIONS,
  type FileDecision,
  type PairDecision,
} from "../../packages/core/src/lib/sync/types";

type L = "a" | "b";
const LABELS = ["a", "b"] as const;

const sample = (
  id: string,
  label: L,
  predicted: L | null,
  confidence: number | null,
  accepted: L | null,
  repeat = 0,
): JudgeSample<L> => ({
  id,
  label,
  repeat,
  predicted,
  confidence,
  accepted,
});

describe("scoreJudge", () => {
  test("a known mixed run yields the hand-computed numbers", () => {
    const samples = [
      sample("1", "a", "a", 0.95, "a"),
      sample("2", "a", "b", 0.85, "b"),
      sample("3", "b", "b", 0.55, null),
      sample("4", "b", null, null, null),
    ];
    const score = scoreJudge(samples, {
      labels: LABELS,
      harmful: (accepted, label) => accepted === "b" && label === "a",
      latenciesMs: [300, 100, 400, 200],
    });
    expect(score.samples).toBe(4);
    expect(score.answered).toBe(3);
    expect(score.accuracy).toBeCloseTo(2 / 3, 10);
    expect(score.perLabel.a).toEqual({ support: 2, predicted: 1, precision: 1, recall: 0.5 });
    expect(score.perLabel.b).toEqual({ support: 2, predicted: 2, precision: 0.5, recall: 1 });
    expect(score.confusion).toEqual({ a: { a: 1, b: 1 }, b: { a: 0, b: 1 } });
    expect(score.atThreshold).toMatchObject({
      accepted: 2,
      correct: 1,
      coverage: 0.5,
      precision: 0.5,
      harmful: 1,
    });
    expect(score.atThreshold.perLabel).toEqual({
      a: { accepted: 1, correct: 1, precision: 1 },
      b: { accepted: 1, correct: 0, precision: 0 },
    });
    const filled = score.calibration
      .filter((b) => b.n > 0)
      .map((b) => [b.lo, b.n, b.meanConfidence, b.accuracy]);
    expect(filled).toEqual([
      [0.5, 1, 0.55, 1],
      [0.8, 1, 0.85, 0],
      [0.9, 1, 0.95, 1],
    ]);
    expect(score.calibration).toHaveLength(10);
    expect(score.repeatAgreement).toEqual({ items: 0, unanimous: 0, rate: null });
    expect(score.orderConsistency).toBeNull();
    expect(score.latency).toEqual({ calls: 4, p50: 200, p95: 400 });
  });

  test("a confidence of exactly 1 lands in the last bucket", () => {
    const score = scoreJudge([sample("1", "a", "a", 1, "a")], { labels: LABELS });
    expect(score.calibration[9]!.n).toBe(1);
  });

  test("a perfect run scores 1.0", () => {
    const samples = [sample("1", "a", "a", 0.9, "a"), sample("2", "b", "b", 0.9, "b")];
    const score = scoreJudge(samples, { labels: LABELS });
    expect(score.accuracy).toBe(1);
    expect(score.atThreshold.precision).toBe(1);
    expect(score.atThreshold.coverage).toBe(1);
    expect(meetsMinPrecision(score, 0.99)).toBe(true);
  });

  test("an always-wrong run scores 0 and fails any positive minimum", () => {
    const samples = [sample("1", "a", "b", 0.9, "b"), sample("2", "b", "a", 0.9, "a")];
    const score = scoreJudge(samples, { labels: LABELS });
    expect(score.accuracy).toBe(0);
    expect(score.atThreshold.precision).toBe(0);
    expect(meetsMinPrecision(score, 0.01)).toBe(false);
  });

  test("a run that decided nothing does not pass the minimum", () => {
    const score = scoreJudge([sample("1", "a", "a", 0.3, null)], { labels: LABELS });
    expect(score.atThreshold.precision).toBeNull();
    expect(meetsMinPrecision(score, 0)).toBe(false);
  });

  test("repeat agreement and order consistency", () => {
    const samples: JudgeSample<L>[] = [
      { ...sample("1", "a", "a", 0.9, "a", 0), orderAgreed: true },
      { ...sample("1", "a", "a", 0.9, "a", 1), orderAgreed: true },
      { ...sample("2", "b", "b", 0.9, null, 0), orderAgreed: false },
      { ...sample("2", "b", "a", 0.9, null, 1), orderAgreed: null },
    ];
    const score = scoreJudge(samples, { labels: LABELS });
    expect(score.repeatAgreement).toEqual({ items: 2, unanimous: 1, rate: 0.5 });
    expect(score.orderConsistency).toEqual({ compared: 3, agreed: 2, rate: 2 / 3 });
  });
});

describe("coverage by true label", () => {
  const ask = <D extends string>(
    label: D,
    predicted: D | null,
    accepted: D | null,
    more: Partial<JudgeSample<D>> = {},
  ): JudgeSample<D> => ({
    id: "x",
    label,
    repeat: 0,
    predicted,
    confidence: predicted === null ? null : 0.9,
    accepted,
    ...more,
  });

  /** What each part of the report has to add up to, whichever way it is read. */
  const expectReconciled = (score: JudgeScore) => {
    const { byTrueLabel, perLabel, destructive, accepted, correct, coverage } = score.atThreshold;
    const rows = Object.entries(byTrueLabel);
    const total = (pick: (row: (typeof rows)[number][1]) => number) =>
      rows.reduce((n, [, row]) => n + pick(row), 0);
    for (const [label, row] of rows) {
      expect(row.samples).toBe(score.perLabel[label]!.support);
      expect(row.accepted + row.abstained + row.unanswered).toBe(row.samples);
      expect(Object.values(row.returned).reduce((n, x) => n + x, 0)).toBe(row.accepted);
      expect(row.returned[label]).toBe(row.correct);
      expect(perLabel[label]).toMatchObject({
        accepted: total((r) => r.returned[label]!),
        correct: row.correct,
      });
      for (const [as, n] of Object.entries(destructive.perLabel[label]!.as)) {
        expect(row.returned[as]).toBe(n);
      }
    }
    expect([total((r) => r.accepted), total((r) => r.correct)]).toEqual([accepted, correct]);
    expect(total((r) => r.accepted) / total((r) => r.samples)).toBeCloseTo(coverage, 10);
  };

  test("a wrong pair decision counts for its true label, destructive or not", () => {
    const score = scoreJudge<PairDecision>(
      [
        // Kept both although one was enough: wrong, accepted, and destroys nothing.
        ask("same-fact", "distinct", "distinct", { orderAgreed: true }),
        ask("same-fact", "distinct", "distinct", { orderAgreed: true }),
        ask("same-fact", "same-fact", "same-fact", { orderAgreed: true }),
        ask("same-fact", "same-fact", null, { orderAgreed: false }),
        // A destructive one, one below its line, and one with a single order answered.
        ask("ours-supersedes", "theirs-supersedes", "theirs-supersedes", { orderAgreed: true }),
        ask("ours-supersedes", "ours-supersedes", null, { orderAgreed: true }),
        ask("ours-supersedes", "ours-supersedes", null, { orderAgreed: null }),
        ask("ours-supersedes", null, null, { orderAgreed: null }),
        ask("ours-supersedes", null, null, { orderAgreed: null }),
        ask("distinct", "distinct", "distinct", { orderAgreed: true }),
      ],
      { labels: PAIR_DECISIONS, harmful: pairHarm, destructive: pairDestructive },
    );
    const none = { "same-fact": 0, "ours-supersedes": 0, "theirs-supersedes": 0, distinct: 0 };
    expect(score.atThreshold.byTrueLabel).toEqual({
      "same-fact": {
        samples: 4,
        accepted: 3,
        correct: 1,
        coverage: 3 / 4,
        abstained: 1,
        unanswered: 0,
        returned: { ...none, "same-fact": 1, distinct: 2 },
      },
      "ours-supersedes": {
        samples: 5,
        accepted: 1,
        correct: 0,
        coverage: 1 / 5,
        abstained: 1,
        unanswered: 3,
        returned: { ...none, "theirs-supersedes": 1 },
      },
      // No item has this label: there is no share to give, and 0% would claim one.
      "theirs-supersedes": {
        samples: 0,
        accepted: 0,
        correct: 0,
        coverage: null,
        abstained: 0,
        unanswered: 0,
        returned: none,
      },
      distinct: {
        samples: 1,
        accepted: 1,
        correct: 1,
        coverage: 1,
        abstained: 0,
        unanswered: 0,
        returned: { ...none, distinct: 1 },
      },
    });
    // Precision keeps reading the other way: by the decision that was returned.
    expect(score.atThreshold.perLabel).toEqual({
      "same-fact": { accepted: 1, correct: 1, precision: 1 },
      "ours-supersedes": { accepted: 0, correct: 0, precision: null },
      "theirs-supersedes": { accepted: 1, correct: 0, precision: 0 },
      distinct: { accepted: 3, correct: 1, precision: 1 / 3 },
    });
    expect(score.atThreshold.destructive.total).toBe(1);
    expectReconciled(score);
  });

  test("files count every repeat once, and an ambiguous file never", () => {
    const score = scoreJudge<FileDecision>(
      [
        ask("artifact", "track", "track", { id: "1", repeat: 0 }),
        ask("artifact", "artifact", "artifact", { id: "1", repeat: 1 }),
        ask("artifact", "artifact", null, { id: "1", repeat: 2 }),
        ask("track", null, null, { id: "2", repeat: 0 }),
        ask("track", "track", null, { id: "2", repeat: 1 }),
        ask("track", "track", "track", { id: "2", repeat: 2 }),
        ask("track", "artifact", "artifact", { id: "3", ambiguous: true }),
        ask("track", null, null, { id: "4", ambiguous: true }),
      ],
      { labels: FILE_DECISIONS, harmful: fileHarm, destructive: fileDestructive },
    );
    expect(score.atThreshold.byTrueLabel).toEqual({
      artifact: {
        samples: 3,
        accepted: 2,
        correct: 1,
        coverage: 2 / 3,
        abstained: 1,
        unanswered: 0,
        returned: { artifact: 1, track: 1 },
      },
      track: {
        samples: 3,
        accepted: 1,
        correct: 1,
        coverage: 1 / 3,
        abstained: 1,
        unanswered: 1,
        returned: { artifact: 0, track: 1 },
      },
    });
    expect(score.ambiguous).toEqual({ samples: 2, answered: 1, accepted: 1 });
    expectReconciled(score);
  });

  test("a label whose items are all ambiguous has no coverage", () => {
    const score = scoreJudge([{ ...sample("1", "a", "a", 0.9, "a"), ambiguous: true }], {
      labels: LABELS,
    });
    // The overall number has always been 0 for an empty set, and stays so.
    expect(score.atThreshold).toMatchObject({
      coverage: 0,
      byTrueLabel: { a: { samples: 0, coverage: null }, b: { samples: 0, coverage: null } },
    });
  });
});

describe("ambiguous samples", () => {
  test("change no quality number and are counted apart", () => {
    const settled = [sample("1", "a", "a", 0.9, "a"), sample("2", "b", "a", 0.9, "a")];
    const unsettled = [
      { ...sample("3", "b", "a", 0.9, "a"), ambiguous: true },
      { ...sample("4", "a", "a", 0.3, null), ambiguous: true },
      { ...sample("5", "a", null, null, null), ambiguous: true },
    ];
    const options = { labels: LABELS, harmful: () => true, destructive: () => true };
    const { ambiguous, ...score } = scoreJudge([...settled, ...unsettled], options);
    const { ambiguous: none, ...alone } = scoreJudge(settled, options);
    expect(score).toEqual(alone);
    expect(ambiguous).toEqual({ samples: 3, answered: 2, accepted: 1 });
    expect(none).toEqual({ samples: 0, answered: 0, accepted: 0 });
  });
});

describe("wrongToFail", () => {
  test("is the first count below the line, not one that only reaches it", () => {
    // 72 of 80 is exactly 0.9 and passes; 71 of 80 does not.
    expect(wrongToFail(80, 0.9)).toBe(9);
    expect(wrongToFail(1, 0.9)).toBe(1);
    expect(wrongToFail(80, 1)).toBe(1);
    expect(wrongToFail(80, 0)).toBeNull();
    expect(wrongToFail(0, 0.9)).toBe(0);
  });
});

describe("percentile", () => {
  test("nearest rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5], 95)).toBe(5);
    expect(
      percentile(
        Array.from({ length: 20 }, (_, i) => i + 1),
        95,
      ),
    ).toBe(19);
  });
});

describe("harm", () => {
  test("J1 loses content only when a tracked file is called an artifact", () => {
    expect(fileHarm("artifact", "track")).toBe(true);
    expect(fileHarm("track", "artifact")).toBe(false);
  });

  test("J2 loses content when it keeps one side and the truth needs the other or both", () => {
    expect(pairHarm("same-fact", "distinct")).toBe(true);
    expect(pairHarm("ours-supersedes", "theirs-supersedes")).toBe(true);
    expect(pairHarm("theirs-supersedes", "same-fact")).toBe(false);
    expect(pairHarm("distinct", "same-fact")).toBe(false);
    expect(pairHarm("same-fact", "ours-supersedes")).toBe(false);
  });

  test("a wrong file disposition is destructive either way", () => {
    expect(fileDestructive("artifact", "track")).toBe(true);
    expect(fileDestructive("track", "artifact")).toBe(true);
    expect(fileDestructive("track", "track")).toBe(false);
  });

  test("a wrong supersede is destructive even when it is harmless; keeping both never is", () => {
    expect(pairDestructive("theirs-supersedes", "same-fact")).toBe(true);
    expect(pairDestructive("ours-supersedes", "theirs-supersedes")).toBe(true);
    expect(pairDestructive("same-fact", "distinct")).toBe(true);
    expect(pairDestructive("same-fact", "ours-supersedes")).toBe(false);
    expect(pairDestructive("distinct", "ours-supersedes")).toBe(false);
    expect(pairDestructive("distinct", "distinct")).toBe(false);
  });
});
