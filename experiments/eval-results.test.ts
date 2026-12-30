import { fixtureRun } from "./eval-fixtures";
import { expect, test } from "bun:test";
import { discover, verifiedBytes } from "../evals/catalog";
import { canonical, current, groupKey, results, validate, type Run } from "../evals/results";
import { metrics as conflicts } from "../evals/843-canonical-conflicts/score";
import { metrics as triage } from "../evals/3445-propagation-triage/score";
import { score as extraction } from "../evals/849-candidate-extraction/run";
import { metrics as classify } from "../evals/3434-extraction-classifier/score";

const catalog = discover(),
  runs = catalog.flatMap(results);
const forIssue = (id: number) => runs.filter((r) => r.identity.issue === id);
test("each immutable record imports stably with no inferred completion or effective effort", () => {
  expect(new Set(runs.map((r) => r.evidence.path)).size).toBe(
    catalog.flatMap((s) => s.sets.flatMap((t) => t.records)).length,
  );
  expect(new Set(runs.map((r) => r.id)).size).toBe(runs.length);
  expect(canonical(catalog.flatMap(results))).toBe(canonical(runs));
  expect(current(runs)).toEqual([]);
  expect(runs.every((r) => r.identity.observedEffort === null)).toBe(true);
  expect(forIssue(839).filter((r) => r.identity.requestedEffort === "max")).toHaveLength(1);
  expect(forIssue(3434).map((r) => r.identity.caseSet)).not.toContain(
    forIssue(4090)[0].identity.caseSet,
  );
  expect(forIssue(3445).map((r) => r.identity.parameters.withDiff)).toContain(true);
});
test("the original records alone retain all pending identities and conservative vetoes", () => {
  const originals = structuredClone(catalog);
  for (const home of originals)
    for (const set of home.sets) for (const r of set.records) delete r.review;
  const unreviewed = originals.flatMap(results);
  for (const [issue, total] of [
    [839, 98],
    [1593, 34],
    [850, 119],
  ]) {
    const rows = unreviewed.filter(
      (r) =>
        r.identity.issue === issue &&
        r.kind === "comparison" &&
        (r.identity.issue !== 1593 || r.identity.arm === "current") &&
        r.evidence.path.includes("haiku"),
    );
    expect(rows.every((r) => !runs.some((other) => other.id === r.id))).toBe(true);
    expect(rows.reduce((n, r) => n + (r.outcomes.pending ?? 0), 0)).toEqual(total);
    expect(rows.every((r) => r.observations.some((o) => o.pending))).toBe(true);
    if (issue !== 850) expect(rows.every((r) => r.outcomes.destructive.contentLoss > 0)).toBe(true);
  }
  expect(runs.filter((r) => r.kind === "reused")).toEqual(
    unreviewed.filter((r) => r.kind === "reused"),
  );
});
test("held-out headline counts and denominators stay scenario specific", () => {
  const values: Record<number, number[]> = {
    839: [57, 57],
    1593: [78, 78],
    842: [75, 102],
    843: [0.75, 36],
    844: [68, 69],
    845: [66, 90],
    846: [57, 69],
    847: [54, 54],
    849: [301, 303],
    850: [56, 57],
    1416: [36, 42],
    3445: [70, 72],
  };
  for (const [issue, [value, denominator]] of Object.entries(values)) {
    const run = forIssue(+issue).find((r) => r.kind === "shipped")!;
    expect(run.metrics[0]).toMatchObject({ value, denominator });
  }
  for (const r of runs) {
    const { issue, arm } = r.identity;
    const d = JSON.parse(verifiedBytes(r.evidence).toString());
    const held = (row: any) => row.arm === arm && row.split === "held-out";
    const value = r.metrics[0].value;
    if (issue === 843) {
      const score = conflicts(d.rows.filter(held));
      expect(value).toBe(score.precision);
      expect(r.outcomes.vetoes).toBe(score.vetoes);
      expect(r.identity.parameters.floor).toBe(arm === "candidate" ? 0.8 : null);
    }
    if (issue === 3445) expect(value).toBe(triage(d.raw.filter(held)).correct);
    if (issue === 849) expect(value).toBe(extraction(d.rows)[arm].correct);
    if (issue === 3434)
      expect(value).toBe(
        Object.keys(d.rows)
          .filter((k) => k.split("#")[0] === arm)
          .reduce(
            (n, k) => n + classify(d.rows[k].filter((r: any) => r.split === "held-out")).benignAsks,
            0,
          ),
      );
    if (issue === 842 || issue === 845)
      expect(value).toBe(d.rows.filter((r: any) => held(r) && r.exact).length);
  }
});
function known(id: string): Run {
  const r = structuredClone(runs[0]);
  return fixtureRun({
    ...r,
    id,
    identity: {
      ...r.identity,
      source: r.evidence.commit,
      runtime: "fixture",
      answeredModel: "fixture",
      revision: "one",
      protocol: "one",
      rubric: "one",
      requestedEffort: "high",
      observedEffort: "high",
      parameters: { floor: 0.6 },
    },
    completedAt: "2026-07-12T12:00:00Z",
  });
}
test("select by validated completion instant then ID, retaining unknown and incompatible groups", () => {
  const a = known("a"),
    b = known("b");
  expect(groupKey(a)).toBe(groupKey(b));
  const c = fixtureRun({ ...known("c"), completedAt: "2026-07-12T11:00:00Z" });
  expect(current([a, c, b, a])).toEqual([b]);
  expect(current([b, a, c])).toEqual([b]);
  for (const status of ["partial", "invalid"] as const)
    expect(current([a, fixtureRun({ ...b, status })])).toEqual([a]);
  expect(current([a, fixtureRun({ ...b, kind: "reused" })])).toEqual([a]);
  for (const key of Object.keys(b.identity)) {
    const identity = { ...b.identity, [key]: "changed" };
    expect(groupKey({ ...b, identity })).not.toBe(groupKey(a));
  }
  expect(groupKey(runs[0])).not.toBe(groupKey({ ...runs[0], id: "other" }));
  expect(() => current([a, fixtureRun({ ...a, status: "partial" })])).toThrow("Conflicting");
  expect(() => validate({ ...a, stop: "limit" })).toThrow("Incomplete");
  expect(() => validate({ ...a, metrics: [{ ...a.metrics[0], value: 58 }] })).toThrow("bounds");
});
test("briefing requests retain their harness origin and multiple observed models remain distinct", () => {
  const sonnet = forIssue(1416).find((r) => r.identity.arm === "sonnet")!;
  expect(sonnet.identity.model).toBe("claude-sonnet-5-5");
  expect(sonnet.identity.parameters.requestSource).toBe("603234122c1d29fe338df806b4baf7ebd6a7877b");
  expect(sonnet.identity.answeredModel).toBeNull();
  expect(sonnet.identity.parameters.reportedModels).toBe(
    '["claude-haiku-5-5","claude-sonnet-5-5"]',
  );
  expect(sonnet.identity.parameters.judges).toBe('["gpt-6.1-sol"]');
  expect(forIssue(839).find((r) => r.identity.arm === "candidate")!.identity.answeredModel).toBe(
    "jev-1.13.0",
  );
});

test("job-fit unsafe passes and the lexical alias veto reach normalized safety", () => {
  expect(
    forIssue(847).find((r) => r.identity.arm === "keyword")!.outcomes.destructive,
  ).toMatchObject({ dealbreakerMisses: 6, mustHaveMisses: 6 });
  expect(forIssue(844).find((r) => r.identity.arm === "lexical")!.outcomes).toMatchObject({
    vetoes: 1,
    destructive: { falseMerges: 3 },
  });
});

test("rerunning the tag model is an independent candidate even with reused routing", () => {
  const candidates = forIssue(1593).filter((r) => r.identity.arm === "candidate");
  expect(candidates.map((r) => r.kind)).toEqual(["comparison", "comparison"]);
  expect(candidates.map((r) => r.identity.parameters.tagModel)).toEqual([
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
  ]);
  expect(candidates.map((r) => r.metrics.find((m) => m.id === "agreement")?.value)).toEqual([
    24, 19,
  ]);
  expect(candidates[1].identity.parameters.tagCalls).toBe(84);
  expect(candidates[1].evidence.review).toBeUndefined();
});

test("job-fit verification preserves its one scored pass and separate isolation protocol", () => {
  const skill = forIssue(847).filter(
    (r) => r.identity.arm === "skill" && r.identity.model === "claude-sonnet-5-5",
  );
  expect(skill).toHaveLength(2);
  const verify = skill.find((r) => r.identity.repetitions === 1)!;
  expect(verify.metrics[0]).toMatchObject({ value: 18, denominator: 18 });
  expect(verify.observations).toHaveLength(18);
  expect(verify.observations[0]).toMatchObject({
    reference: "/verificationRerun/rows/0",
    split: "held-out",
    rep: 0,
  });
  expect(verify.identity.parameters.isolation).toContain("pidNamespaceIsolated");
  expect(verify.metrics.some((m) => m.id === "unanimous")).toBe(false);
});

test("structured measurement and responder provenance survive differing harness shapes", () => {
  expect(forIssue(845)[0]).toMatchObject({
    identity: { source: "898df4fb9daf44b24394f98595f1212a702ac229" },
    date: "2026-10-11",
    dateSource: "record",
  });
  for (const [issue, arm] of [
    [842, "jev-code"],
    [845, "candidate"],
    [846, "jev"],
    [847, "jev"],
  ] as const)
    expect(forIssue(issue).find((r) => r.identity.arm === arm)!.identity.answeredModel).toBe(
      "jev-1.13.0",
    );
});

test("capture tag precision uses predicted positives, recall uses expected positives", () => {
  for (const r of [...forIssue(839), ...forIssue(1593)]) {
    const d = JSON.parse(verifiedBytes(r.evidence).toString());
    const s = d.summaries[r.identity.arm].heldOut;
    expect(r.metrics.find((m) => m.id === "precision")).toMatchObject({
      value: s.tagPrecision,
      denominator: s.tp + s.fp,
    });
    expect(r.metrics.find((m) => m.id === "recall")).toMatchObject({
      value: s.tagRecall,
      denominator: s.tp + s.fn,
    });
  }
});

test("requalification keeps both ambiguous-band and whole-split denominators", () => {
  for (const r of forIssue(4090)) {
    const n = r.identity.repetitions;
    expect(r.metrics[0]).toMatchObject({ id: "bandCorrect", denominator: 22 * n });
    expect(r.metrics.find((m) => m.id === "cards")?.denominator).toBe(25 * n);
    if (r.identity.arm === "judge") {
      expect(r.metrics[0].value).toBe(54);
      expect(r.metrics.find((m) => m.id === "bandLeaked")).toMatchObject({
        value: 6,
        denominator: 66,
      });
    }
  }
});

test("selection requires every scored case, repetition and matching denominator", () => {
  const valid = known("complete");
  for (const change of [
    (r: Run) => {
      r.observations = [r.observations.find((o) => o.split === "tuning")!];
    },
    (r: Run) => {
      r.observations = r.observations.filter((o) => o.rep !== 2);
    },
    (r: Run) => {
      r.observations[0] = r.observations[1];
    },
    (r: Run) => {
      r.observations[0].split = "held-out";
    },
    (r: Run) => {
      r.identity.repetitions = 1;
    },
    (r: Run) => {
      r.metrics[0].denominator = 58;
    },
    (r: Run) => {
      r.metrics[2].denominator = 1;
    },
  ]) {
    const altered = structuredClone(valid);
    change(altered);
    expect(() => current([altered])).toThrow(/coverage|evidence|denominator/i);
  }
});

test("every selection and grouping field is bound across JSON import", () => {
  const reused = forIssue(839).find((r) => r.kind === "reused")!;
  for (const change of [
    { kind: "comparison", completedAt: "2026-07-12T12:00:00Z" },
    { id: "other" },
    { mode: "offline" },
    { status: "partial" },
    { date: null },
    { dateSource: "unknown" },
    { identity: { ...reused.identity, protocol: "changed" } },
    {
      identity: { ...reused.identity, parameters: { ...reused.identity.parameters, floor: 0.42 } },
    },
  ]) {
    const altered = JSON.parse(JSON.stringify({ ...reused, ...change }));
    expect(() => current([altered])).toThrow("coverage");
  }
});
test("thresholds and floors apply only to the configurations that scored them", () => {
  for (const r of forIssue(3434)) {
    const { arm, parameters: p } = r.identity;
    const judge = arm.startsWith("heuristics+");
    expect(p.floor).toBe(judge ? (r.mode === "offline" ? 1.01 : 0.9) : null);
    expect(p.thresholds).toBe(
      judge ? '{"allow":0.2,"ask":0.35}' : arm === "heuristics" ? '{"allow":0.2,"ask":9}' : null,
    );
  }
  for (const r of forIssue(4090))
    expect(r.identity.parameters.floor).toBe(r.identity.arm === "heuristics" ? null : 0.9);
});
test("routing responders and scoped model lists keep their recorded provenance", () => {
  for (const r of forIssue(1593).filter((r) => r.identity.arm === "candidate"))
    expect(r.identity.answeredModel).toBe("jev-1.13.0");
  for (const issue of [844, 846]) {
    for (const r of forIssue(issue)) {
      const { parameters: p, arm } = r.identity;
      if (arm === "current") {
        const models = r.evidence.path.includes("haiku")
          ? ["claude-haiku-5-5"]
          : issue === 844
            ? ["claude-sonnet-5-5"]
            : ["claude-haiku-5-5", "claude-sonnet-5-5"];
        expect(p.reportedModels).toBe(canonical(models));
        if (issue === 846)
          expect(
            r.observations.every(
              (o) => canonical(o.reportedModels?.toSorted()) === canonical(models),
            ),
          ).toBe(true);
        expect(r.identity.answeredModel).toBeNull();
      } else expect(p.reportedModels ?? "").not.toContain("claude");
    }
  }
});
