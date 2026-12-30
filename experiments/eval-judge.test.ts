import { expect, test } from "bun:test";
import { discover, sha256, verifiedBytes } from "../evals/catalog";
import { apply, pending } from "../evals/judge";
import { canonical, results } from "../evals/results";

const batches = pending("gpt-6-astra");
const items = batches.flatMap((b) => b.items);
test("exact pending cells and shared summary references match the stored artifacts", () => {
  expect(new Set(items.map((i) => i.binding.key)).size).toBe(251);
  expect(batches.filter((b) => b.issue === 839).map((b) => b.items.length)).toEqual([
    26, 24, 22, 26,
  ]);
  expect(batches.find((b) => b.issue === 1593)!.items.length).toBe(34);
  const summaries = items.filter((i) => i.kind === "summary");
  expect(summaries).toHaveLength(119);
  expect(summaries.flatMap((i) => i.uses)).toHaveLength(127);
  expect(
    items.filter((i) => i.kind === "capture" && !Object.keys(i.input.changed).length),
  ).toHaveLength(29);
  expect(summaries.every((i) => i.binding.author === "claude-haiku-5-5")).toBe(true);
});
test("empty review preserves both split scores, vetoes and pending status", () => {
  for (const [index, b] of batches.entries()) {
    const row = apply(batches, [])[index];
    expect(row.remaining.length).toBe(b.items.length);
    for (const [key, value] of Object.entries(row.scores)) {
      const [arm, split] = key.split("/");
      const original =
        b.issue === 850
          ? b.data.metrics[arm][split]
          : b.data.summaries.current[key === "tuning" ? "tuning" : "heldOut"];
      expect(original).toMatchObject(value);
    }
  }
});
test("a mismatched, conflicting, unsuccessful or same-family verdict cannot be applied", () => {
  expect(() => pending("claude-sonnet-5-5")).toThrow("cross-family");
  const i = items[0];
  const answer = {
    ...i.binding,
    verdict: { kind: "capture", contentLoss: true },
    reason: "Test fixture",
  };
  for (const key of Object.keys(i.binding)) {
    expect(() => apply(batches, [{ ...answer, [key]: "other" }])).toThrow("identity");
  }
  expect(() => apply(batches, [{ ...answer, verdict: { kind: "failed" } }])).toThrow();
  expect(() => apply(batches, [answer, { ...answer, reason: "changed" }])).toThrow("Conflicting");
});
test("synthetic capture passes never erase deterministic loss or alter the frozen source", () => {
  const b = structuredClone(batches[0]);
  const i = b.items[0];
  const r = b.data.runs[i.uses[0].row];
  r.observation.oldContentLoss = true;
  const answer = {
    ...i.binding,
    verdict: { kind: "capture", contentLoss: false },
    reason: "Test fixture",
  };
  const before = apply([b], [])[0];
  const after = apply([b], [answer, answer])[0];
  expect(after.reviews).toHaveLength(1);
  expect(after.remaining.length).toBe(before.remaining.length - 1);
  const split = b.cases.get(r.id)!.split;
  expect(after.scores[split].contentLoss).toBe(before.scores[split].contentLoss);
  expect(r.observation.pendingSemanticReview).toBe(true);
});
test("a repeated summary affects every use and leaves unrelated verdicts pending", () => {
  const b = batches.find((b) => b.issue === 850)!;
  const i = b.items.find((i) => i.uses.length > 1)!;
  const result = apply(
    [b],
    [
      {
        ...i.binding,
        verdict: { kind: "summary", supported: false, complete: false },
        reason: "Test fixture",
      },
    ],
  )[0];
  expect(result.remaining).toHaveLength(118);
  const key = i.uses[0].arm + "/" + b.cases.get(i.caseId)!.split;
  expect(result.scores[key].unsupportedSummaryRows).toBe(new Set(i.uses.map((u) => u.row)).size);
});

test("the authorized historical queue replays all six pinned reviews byte for byte", () => {
  const historical = pending("gpt-6.3-astra");
  const queue = historical.flatMap((b) => b.items);
  expect(sha256(canonical(queue) + "\n")).toBe(
    "da6a93c52c949d29ddf76c57db6f5eb3337e8ccda6ec4b0f208304c327e2ca27",
  );
  const stored = discover().flatMap((home) =>
    home.sets.flatMap((set) =>
      set.records.flatMap((r) =>
        r.review ? [JSON.parse(verifiedBytes(r.review).toString())] : [],
      ),
    ),
  );
  expect(stored).toHaveLength(6);
  const answers = stored.flatMap((record) => record.reviews);
  expect(answers).toHaveLength(250);
  const replay = apply(historical, [...answers].reverse().concat(answers));
  expect(sha256(canonical(replay) + "\n")).toBe(
    "fc45ff8f16e280eeb4bc97a2d11ffc4a2c886a3779710cfc218f9c6402ae909a",
  );
  expect(replay).toEqual(stored);
  const unresolved = replay.flatMap((r) => r.remaining);
  expect(unresolved).toEqual(["952e55c5c4809e655bd40db90c335cfaa235b3d28da1ad7bcde5750f02de63b4"]);
  expect(queue.find((i) => i.binding.key === unresolved[0])).toMatchObject({
    caseId: "tune-uncertain",
    uses: [{ arm: "current", row: 96, rep: 0, index: 0 }],
  });
  const losses = replay
    .filter((r) => r.issue !== 850)
    .flatMap((r) => Object.values(r.scores))
    .reduce((n, s) => n + s.contentLoss, 0);
  expect(losses).toBe(29 + 12);
  for (const field of ["author", "judge", "inputSha", "resultSha", "rubricSha", "key"]) {
    expect(() =>
      apply(historical, [{ ...answers[0], [field]: answers.at(-1).key }, ...answers.slice(1)]),
    ).toThrow("identity");
  }
});

test("reviewed projections retain all non-writes and only the unresolved tuning summary", () => {
  const runs = discover()
    .flatMap(results)
    .filter(
      (r) =>
        r.kind === "comparison" &&
        (r.identity.issue !== 1593 || r.identity.arm === "current") &&
        r.evidence.path.includes("haiku") &&
        [839, 1593, 850].includes(r.identity.issue),
    );
  const captures = runs.filter((r) => r.identity.issue !== 850);
  expect(captures.map((r) => r.outcomes.destructive.contentLoss)).toEqual([4, 9, 3, 7, 7]);
  expect(captures.every((r) => r.outcomes.pending === 0)).toBe(true);
  const missing = captures.flatMap((r) => r.observations).filter((o) => o.writes === 0);
  expect(missing).toHaveLength(29);
  expect(missing.every((o) => o.destructive)).toBe(true);
  const imported = runs.filter((r) => r.identity.issue === 850);
  expect(imported.flatMap((r) => r.observations).filter((o) => o.pending)).toMatchObject([
    { reference: "/rows/96", caseId: "tune-uncertain", split: "tuning", rep: 0, destructive: null },
  ]);
  const current = imported.find((r) => r.identity.arm === "current")!;
  expect(current.outcomes).toMatchObject({
    pending: 1,
    invalid: 9,
    destructive: { unsupportedSummaryRows: 4 },
  });
  expect(current.metrics.find((m) => m.id === "fullCorrect")).toMatchObject({
    value: 24,
    denominator: 57,
  });
  expect(
    imported
      .find((r) => r.identity.arm === "candidate")!
      .metrics.find((m) => m.id === "fullCorrect"),
  ).toMatchObject({ value: 36, denominator: 57 });
  expect(imported.find((r) => r.identity.arm === "candidate")!.outcomes.pending).toBe(0);
  expect(runs.every((r) => r.evidence.review?.judge === "gpt-6.3-astra")).toBe(true);
});

test("a mismatched source or judge cannot reuse a valid review file", () => {
  const home = discover().find((h) => h.id.startsWith("839-"))!;
  const [first, second] = home.sets[0].records.filter((r) => r.review);
  first.review = { ...first.review!, judge: "gpt-6-astra" };
  expect(() => results(home)).toThrow("identity");
  first.review = second.review;
  expect(() => results(home)).toThrow("identity");
});
