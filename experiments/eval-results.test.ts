import { fixtureRun, registeredCatalog } from "./eval-fixtures";
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discover, evidence, repo, sha256, verifiedBytes } from "../evals/catalog";
import {
  canonical,
  current,
  groupKey,
  importResult,
  results,
  validate,
  type Run,
} from "../evals/results";
import { metrics as conflicts } from "../evals/843-canonical-conflicts/score";
import { metrics as triage } from "../evals/3445-propagation-triage/score";
import { score as extraction } from "../evals/849-candidate-extraction/run";
import { metrics as classify } from "../evals/3434-extraction-classifier/score";

const catalog = discover();
// The archive checks read historical fields. Registered measurements have their own schema and tests.
const legacy = (r: Run) => r.completedAt === null;
const runs = catalog.flatMap(results).filter(legacy);
const forIssue = (id: number) => runs.filter((r) => r.identity.issue === id);
// The same facts must hold before and after the first measurement is registered.
const measured = await registeredCatalog();
afterAll(() => rmSync(measured.dir, { recursive: true }));
const catalogs = { "checked-in": catalog, "with a registered measurement": measured.catalog };
for (const [name, homes] of Object.entries(catalogs))
  test("each immutable record imports stably with no inferred completion · " + name, () => {
    const files = homes.flatMap((s) => s.sets.flatMap(evidence));
    const originals = new Set(
      homes.flatMap((s) => s.sets.flatMap((t) => t.records)).map((r) => r.path),
    );
    const all = homes.flatMap(results);
    expect(new Set(all.map((r) => r.evidence.path)).size).toBe(files.length);
    expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
    expect(canonical(homes.flatMap(results))).toBe(canonical(all));
    // An original has no completion time, so it can never be selected as current.
    const [old, registered] = [true, false].map((k) =>
      all.filter((r) => originals.has(r.evidence.path) === k),
    );
    expect(old.length).toBeGreaterThan(90);
    expect(old.every((r) => r.completedAt === null)).toBe(true);
    expect(old.every((r) => r.identity.observedEffort === null)).toBe(true);
    expect(registered.every((r) => r.completedAt !== null)).toBe(true);
    expect(registered.length > 0).toBe(files.length > originals.size);
    const chosen = current(all).map((r) => r.id);
    expect(registered.map((r) => r.id)).toEqual(expect.arrayContaining(chosen));
    expect(chosen.length > 0).toBe(registered.length > 0);
  });
test("recorded efforts, case sets and variants stay separate", () => {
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
  for (const r of measured.catalog.flatMap(results)) {
    if (!legacy(r)) continue;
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
    if (r.identity.arm === "routing-839") continue; // This arm chose no tags.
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
      expect(r.outcomes).toMatchObject({ destructive: { bandLeaked: 6 }, bandDenominator: 66 });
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

test("the separate routing regression keeps its own counts without a second independent run", () => {
  const regression = forIssue(1593).filter((r) => r.identity.arm === "routing-839");
  expect(regression.map((r) => r.kind)).toEqual(["comparison", "reused"]);
  for (const r of regression) {
    expect(r.identity).toMatchObject({
      split: "regression-839",
      repetitions: 3,
      model: "jev-1.13.0",
      answeredModel: "jev-1.13.0",
    });
    expect(r.metrics.map((m) => [m.id, m.value, m.denominator])).toEqual([
      ["type", 56, 57],
      ["target", 57, 57],
    ]);
    expect(r.observations).toHaveLength(57);
    expect(new Set(r.observations.map((o) => o.caseId)).size).toBe(19);
    expect(r.observations.every((o) => o.reference.startsWith("/regression/"))).toBe(true);
    expect(r.evidence.review).toBeUndefined();
  }
  // The scored #1593 arms do not absorb those rows.
  for (const r of forIssue(1593))
    if (r.identity.arm !== "routing-839") expect(r.metrics[0].denominator).toBe(78);
});
test("the two-stage briefing arm records its selector and its writer", () => {
  const hybrid = forIssue(1416).filter((r) => r.identity.arm === "jev-haiku");
  expect(hybrid.map((r) => r.kind)).toEqual(["comparison", ...Array(4).fill("reused")]);
  for (const r of hybrid) {
    expect(r.identity.model).toBe("claude-haiku-5-5");
    expect(r.identity.parameters.selectionModel).toBe("jev-1.13.0");
    expect(r.identity.parameters.requestSource).toMatch(/^[a-f0-9]{40}$/);
    expect(r.identity.answeredModel).toBeNull();
  }
});
test("file-level model observations stay at their recorded scope", () => {
  const observed = runs.filter((r) => r.evidence.observedModels);
  expect(new Set(observed.map((r) => r.evidence.path))).toEqual(
    new Set(
      ["839-smart-capture", "850-import-enrichment"].map(
        (home) => "evals/" + home + "/results-2026-10-11.json",
      ),
    ),
  );
  for (const r of observed) {
    expect(r.evidence.observedModels).toEqual(
      r.identity.issue === 839
        ? { "audit.servedMainModels": ["claude-sonnet-5-5"] }
        : { observedClaudeModels: ["claude-haiku-5-5", "claude-sonnet-5-5"] },
    );
    // A file-level list cannot say which model answered one arm.
    if (r.identity.arm === "current") expect(r.identity.answeredModel).toBeNull();
  }
});

test("#1569 has no checked-in measurements yet and its adapter normalizes replay results", async () => {
  const home = catalog.find((h) => h.id === "1569-canonical-conflicts")!;
  expect(home.sets[0].records).toEqual([]);
  expect(results(home)).toEqual([]);
  const { cases: fresh } = await import("../evals/1569-canonical-conflicts/cases");
  const { summary: score1569 } = await import("../evals/1569-canonical-conflicts/run");
  const { shipped } = await import("../evals/838-lean");
  const makeRows = (arm: "deterministic" | "current" | "candidate") =>
    fresh.flatMap((c, i) =>
      [0, 1, 2].map((rep) => ({
        id: String(i),
        rep,
        gold: c.gold,
        split: "held-out",
        arm,
        label: arm === "current" && i === 8 && rep === 0 ? ("yes" as const) : c.gold,
        invalid: false,
        wrongTarget: arm === "current" && i === 8 && rep === 0,
        changedFiles: [] as string[],
      })),
    );
  const det = makeRows("deterministic"),
    cur = makeRows("current"),
    cand = makeRows("candidate");
  const payload = {
    inputHash: "a".repeat(64),
    shipped,
    floor: 0,
    mode: "live",
    fallbacks: { current: 0, candidate: 1 },
    decision: "no-go",
    rows: [...det, ...cur, ...cand],
    summary: {
      deterministic: score1569(det),
      current: score1569(cur),
      candidate: score1569(cand),
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "results-1569-"));
  try {
    cpSync(
      join(repo, "evals/1569-canonical-conflicts/cases.ts"),
      join(dir, "evals/1569-canonical-conflicts/cases.ts"),
    );
    const rel = "evals/1569-canonical-conflicts/results-2026-07-12.json";
    const text = JSON.stringify(payload);
    writeFileSync(join(dir, rel), text);
    const record = { path: rel, sha256: sha256(text), commit: "b".repeat(40) };
    const clone = structuredClone(home);
    clone.sets[0].records = [record];
    const imported = importResult(clone, clone.sets[0], record, dir);
    expect(imported.map((r) => r.identity.arm)).toEqual(["deterministic", "current", "candidate"]);
    const currentRun = imported.find((r) => r.identity.arm === "current")!;
    const candidateRun = imported.find((r) => r.identity.arm === "candidate")!;
    expect(currentRun).toMatchObject({
      kind: "shipped",
      mode: "live",
      status: "complete",
      completedAt: null,
      date: "2026-07-12",
      dateSource: "filename",
      identity: {
        issue: 1569,
        model: "claude-sonnet-5-5",
        answeredModel: null,
        repetitions: 3,
        parameters: { floor: null, shipped },
      },
      outcomes: {
        vetoes: 1,
        fallbacks: 0,
        destructive: { wrongTarget: 1, contentWrites: 0 },
      },
    });
    expect(candidateRun).toMatchObject({
      kind: "comparison",
      mode: "live",
      status: "complete",
      identity: {
        model: "jev-1.13.0",
        parameters: { floor: 0, shipped },
      },
      outcomes: { vetoes: 0, fallbacks: 1 },
    });
    expect(candidateRun.metrics.map((m) => [m.id, m.value, m.denominator])).toEqual([
      ["precision", 1, 21],
      ["recall", 1, 21],
      ["correct", 78, 78],
      ["agreement", 26, 26],
    ]);
    // Diagnostic-only output is never complete or selectable as a live measurement.
    const diagRel = "evals/1569-canonical-conflicts/results-diagnostic.json";
    const diagText = JSON.stringify({
      inputHash: "a".repeat(64),
      shipped,
      floor: 0,
      mode: "diagnostic",
      rows: det,
      summary: { deterministic: score1569(det) },
    });
    writeFileSync(join(dir, diagRel), diagText);
    const diagRec = { path: diagRel, sha256: sha256(diagText), commit: "b".repeat(40) };
    clone.sets[0].records = [diagRec];
    const diagRuns = importResult(clone, clone.sets[0], diagRec, dir);
    expect(diagRuns[0]).toMatchObject({
      mode: "offline",
      status: "partial",
      date: null,
      dateSource: "unknown",
    });
    expect(current(diagRuns)).toEqual([]);
    // Mismatched held-out denominator is refused.
    const badRel = "evals/1569-canonical-conflicts/results-bad.json";
    const badText = JSON.stringify({
      ...payload,
      summary: {
        ...payload.summary,
        candidate: { ...payload.summary.candidate, n: 77 },
      },
    });
    writeFileSync(join(dir, badRel), badText);
    const badRec = { path: badRel, sha256: sha256(badText), commit: "b".repeat(40) };
    clone.sets[0].records = [badRec];
    expect(() => importResult(clone, clone.sets[0], badRec, dir)).toThrow(
      "Invalid held-out denominator",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1579 has no checked-in measurements yet and its adapter normalizes paired comparisons", async () => {
  const home = catalog.find((h) => h.id === "1579-opportunity-lifecycle")!;
  expect(home.sets[0].records).toEqual([]);
  expect(results(home)).toEqual([]);
  const { cases: fresh } = await import("../evals/1579-opportunity-lifecycle/cases");
  const { compare, score: score1579 } = await import("../evals/1579-opportunity-lifecycle/score");
  const { shipped } = await import("../evals/838-lean");
  const rows = fresh.flatMap((c) =>
    (["current", "candidate", "pipeline"] as const).flatMap((arm) =>
      [0, 1, 2].map((rep) => {
        const mapping = { kind: c.expected.kind, opportunity: c.expected.opportunity };
        const base = score1579(c, c.files, mapping);
        const veto = arm === "current" && c.id === "12" && rep === 0;
        return {
          ...base,
          kind: c.expected.kind,
          mapping,
          arm,
          id: c.id,
          split: c.split,
          rep,
          invalid: false,
          checks: { ...base.checks, mapping: true },
          exact: !veto,
          vetoes: veto ? ["unrelated-focus-loss"] : [],
        };
      }),
    ),
  );
  const payload = {
    inputHash: "c".repeat(64),
    shipped,
    mode: "live",
    rows,
    ...compare(rows, fresh),
  };
  const dir = mkdtempSync(join(tmpdir(), "results-1579-"));
  try {
    cpSync(
      join(repo, "evals/1579-opportunity-lifecycle/cases.ts"),
      join(dir, "evals/1579-opportunity-lifecycle/cases.ts"),
    );
    const rel = "evals/1579-opportunity-lifecycle/results-2026-07-12.json";
    const text = JSON.stringify(payload);
    writeFileSync(join(dir, rel), text);
    const record = { path: rel, sha256: sha256(text), commit: "d".repeat(40) };
    const clone = structuredClone(home);
    clone.sets[0].records = [record];
    const imported = importResult(clone, clone.sets[0], record, dir);
    expect(imported.map((r) => r.identity.arm)).toEqual(["current", "candidate", "pipeline"]);
    const currentRun = imported.find((r) => r.identity.arm === "current")!;
    const candidateRun = imported.find((r) => r.identity.arm === "candidate")!;
    expect(currentRun).toMatchObject({
      kind: "shipped",
      mode: "live",
      status: "complete",
      completedAt: null,
      date: "2026-07-12",
      dateSource: "filename",
      identity: {
        issue: 1579,
        model: "claude-sonnet-5-5",
        answeredModel: null,
        repetitions: 3,
        parameters: { floor: null, shipped },
      },
      outcomes: {
        vetoes: 1,
        destructive: {
          wrongTarget: 0,
          contentLoss: 0,
          ambiguousTargetWrite: 0,
          unrelatedFocusLoss: 1,
          unrelatedWrite: 0,
          callHistoryLoss: 0,
        },
      },
    });
    expect(candidateRun).toMatchObject({
      kind: "comparison",
      mode: "live",
      status: "complete",
      identity: { model: "jev-1.13.0", parameters: { floor: null, shipped } },
      outcomes: { vetoes: 0 },
    });
    expect(candidateRun.metrics.map((m) => [m.id, m.value, m.denominator])).toEqual([
      ["exact", 39, 39],
      ["primary", 36, 36],
      ["cancellations", 6, 6],
      ["mapping", 39, 39],
      ["agreement", 13, 13],
    ]);
    // Diagnostic-only output without paired comparisons is refused.
    const diagRel = "evals/1579-opportunity-lifecycle/results-diagnostic.json";
    const diagText = JSON.stringify({
      inputHash: "c".repeat(64),
      shipped,
      mode: "diagnostic",
      rows: rows.filter((r) => r.arm === "pipeline"),
    });
    writeFileSync(join(dir, diagRel), diagText);
    const diagRec = { path: diagRel, sha256: sha256(diagText), commit: "d".repeat(40) };
    clone.sets[0].records = [diagRec];
    expect(() => importResult(clone, clone.sets[0], diagRec, dir)).toThrow(
      "Incomplete #1579 comparison",
    );
    // Mismatched held-out denominator is refused.
    const badRel = "evals/1579-opportunity-lifecycle/results-bad.json";
    const badText = JSON.stringify({
      ...payload,
      candidate: { ...payload.candidate, held: { ...payload.candidate.held, n: 38 } },
    });
    writeFileSync(join(dir, badRel), badText);
    const badRec = { path: badRel, sha256: sha256(badText), commit: "d".repeat(40) };
    clone.sets[0].records = [badRec];
    expect(() => importResult(clone, clone.sets[0], badRec, dir)).toThrow(
      "Invalid held-out denominator",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
