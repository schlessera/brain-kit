import { expect, test } from "bun:test";
import { apply, pending } from "../evals/judge";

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
