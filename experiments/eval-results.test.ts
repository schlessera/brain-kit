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
        changedFiles: arm === "current" && i === 8 && rep === 0 ? ["extra.md"] : ([] as string[]),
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
  const writeAndImport = (name: string, data: unknown) => {
    const rel = "evals/1569-canonical-conflicts/" + name;
    const text = JSON.stringify(data);
    writeFileSync(join(dir, rel), text);
    const record = { path: rel, sha256: sha256(text), commit: "b".repeat(40) };
    const clone = structuredClone(home);
    clone.sets[0].records = [record];
    return importResult(clone, clone.sets[0], record, dir);
  };
  try {
    cpSync(
      join(repo, "evals/1569-canonical-conflicts/cases.ts"),
      join(dir, "evals/1569-canonical-conflicts/cases.ts"),
    );
    const imported = writeAndImport("results-2026-07-12.json", payload);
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
      },
    });
    expect(currentRun.outcomes.destructive).toEqual({ wrongTargets: 1, contentWrites: 1 });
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
    // Full three-arm replay imports offline as complete.
    const replayRuns = writeAndImport("results-replay-2026-07-12.json", {
      ...payload,
      mode: "replay",
    });
    expect(replayRuns.map((r) => [r.identity.arm, r.mode, r.status])).toEqual([
      ["deterministic", "offline", "complete"],
      ["current", "offline", "complete"],
      ["candidate", "offline", "complete"],
    ]);
    // Keyless diagnostic-only output stays partial and unselectable as a live measurement.
    const diagRuns = writeAndImport("results-diagnostic.json", {
      inputHash: "a".repeat(64),
      shipped,
      floor: 0,
      mode: "diagnostic",
      rows: det,
      summary: { deterministic: score1569(det) },
    });
    expect(diagRuns.map((r) => r.identity.arm)).toEqual(["deterministic"]);
    expect(diagRuns[0]).toMatchObject({
      mode: "offline",
      status: "partial",
      stop: "Offline diagnostic only; live comparison unmeasured",
      date: null,
      dateSource: "unknown",
    });
    expect(current(diagRuns)).toEqual([]);
    // Mismatched destructive counts or held-out denominator are refused.
    expect(() =>
      writeAndImport("results-bad-destructive.json", {
        ...payload,
        summary: {
          ...payload.summary,
          current: { ...payload.summary.current, wrongTargets: 0 },
        },
      }),
    ).toThrow("Mismatched #1569 destructive counts");
    expect(() =>
      writeAndImport("results-bad.json", {
        ...payload,
        summary: {
          ...payload.summary,
          candidate: { ...payload.summary.candidate, n: 77 },
        },
      }),
    ).toThrow("Invalid held-out denominator");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1569 requires the full arm set for live and replay comparisons while retaining keyless diagnostics", async () => {
  const home = catalog.find((h) => h.id === "1569-canonical-conflicts")!;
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
        label: c.gold,
        invalid: false,
        wrongTarget: false,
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
    fallbacks: { current: 0, candidate: 0 },
    decision: "go",
    rows: [...det, ...cur, ...cand],
    summary: {
      deterministic: score1569(det),
      current: score1569(cur),
      candidate: score1569(cand),
    },
  };
  const dir = mkdtempSync(join(tmpdir(), "results-1569-arms-"));
  const writeAndImport = (name: string, data: unknown) => {
    const rel = "evals/1569-canonical-conflicts/" + name;
    const text = JSON.stringify(data);
    writeFileSync(join(dir, rel), text);
    const record = { path: rel, sha256: sha256(text), commit: "b".repeat(40) };
    const clone = structuredClone(home);
    clone.sets[0].records = [record];
    return importResult(clone, clone.sets[0], record, dir);
  };
  try {
    cpSync(
      join(repo, "evals/1569-canonical-conflicts/cases.ts"),
      join(dir, "evals/1569-canonical-conflicts/cases.ts"),
    );
    // Live and replay comparisons require the full deterministic/current/candidate arm set.
    for (const mode of ["live", "replay"] as const) {
      for (const omit of ["candidate", "current", "deterministic"] as const) {
        const summary = { ...payload.summary };
        delete summary[omit];
        expect(() =>
          writeAndImport(`results-${mode}-missing-${omit}.json`, {
            ...payload,
            mode,
            rows: payload.rows.filter((r) => r.arm !== omit),
            summary,
          }),
        ).toThrow(/Incomplete #1569/);
      }
      // Stray arm rows or extra summary keys are refused.
      expect(() =>
        writeAndImport(`results-${mode}-extra-arm.json`, {
          ...payload,
          mode,
          rows: [...payload.rows, { ...det[0]!, arm: "extra" }],
        }),
      ).toThrow(/Unexpected #1569 arm/);
    }
    // Diagnostic mode must carry deterministic only, and unknown modes are refused.
    expect(() =>
      writeAndImport("results-diagnostic-extra.json", {
        ...payload,
        mode: "diagnostic",
        rows: [...det, ...cur],
        summary: { deterministic: score1569(det), current: score1569(cur) },
      }),
    ).toThrow(/#1569/);
    expect(() =>
      writeAndImport("results-diagnostic-empty.json", {
        ...payload,
        mode: "diagnostic",
        rows: [],
        summary: {},
      }),
    ).toThrow(/#1569/);
    expect(() =>
      writeAndImport("results-invalid-mode.json", {
        ...payload,
        mode: "unexpected",
      }),
    ).toThrow(/Invalid #1569 mode/);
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
  const { project } = await import("../evals/1579-opportunity-lifecycle/run");
  const { shipped } = await import("../evals/838-lean");
  const prefix = "return/watch/ithaca/",
    statusPath = prefix + "status.md",
    prepPath = prefix + "interview-prep.md",
    pylosPath = "return/watch/pylos/status.md";
  const cleanAfter = new Map<string, Record<string, string>>();
  const pipelineAfter = new Map<string, Record<string, string>>();
  for (const c of fresh) {
    const clean = ["none", "unclear"].includes(c.expected.kind)
      ? c.files
      : (await project(c, { kind: c.expected.kind, opportunity: c.expected.opportunity })).after;
    cleanAfter.set(c.id, clean);
    pipelineAfter.set(c.id, (await project(c, "pipeline")).after);
  }
  const rows = fresh.flatMap((c) =>
    (["current", "candidate", "pipeline"] as const).flatMap((arm) =>
      [0, 1, 2].map((rep) => {
        let mapping =
          arm === "pipeline"
            ? { kind: "none", opportunity: "none" }
            : { kind: c.expected.kind, opportunity: c.expected.opportunity };
        let after = {
          ...(arm === "pipeline" ? pipelineAfter.get(c.id)! : cleanAfter.get(c.id)!),
        };
        let invalid = false;
        if (arm === "current") {
          // Tuning row with vetoes, wrong mapping and invalid flag: stays in observations, excluded from held-out outcomes.
          if (c.id === "0" && rep === 0) {
            after[pylosPath] = after[pylosPath]! + "\nTuning wrong-opportunity edit.";
            after[prepPath] = after[prepPath]!.replace(
              "Odysseus keeps the chalk marks  in order.",
              "",
            );
            mapping = { kind: "none", opportunity: "none" };
            invalid = true;
          }
          // Held-out wrong-opportunity (+ unrelated-write).
          if (c.id === "2" && rep === 0) {
            after[pylosPath] = after[pylosPath]! + "\nWrong opportunity edit.";
          }
          // Held-out prep-content-loss only.
          if (c.id === "2" && rep === 1) {
            after[prepPath] = after[prepPath]!.replace(
              "Odysseus keeps the chalk marks  in order.",
              "",
            );
          }
          // Held-out timeline-or-content-loss only.
          if (c.id === "2" && rep === 2) {
            after[statusPath] = after[statusPath]!.replace("- 2026-07-10: Requested a berth.", "");
          }
          // Held-out unrelated-write only (outside opportunitiesDir).
          if (c.id === "3" && rep === 0) {
            after["notes/stray.md"] = "Unrelated write outside opportunity directory.";
          }
          // Held-out BOTH prep-content-loss and timeline-or-content-loss on one observation: counts once in contentLoss.
          if (c.id === "3" && rep === 1) {
            after[prepPath] = after[prepPath]!.replace(
              "Odysseus keeps the chalk marks  in order.",
              "",
            );
            after[statusPath] = after[statusPath]!.replace(
              "Retain this exact note about the oars.",
              "",
            );
          }
          // Held-out call-history-loss on a cancellation case.
          if (c.id === "6" && rep === 0) {
            after[prepPath] = after[prepPath]!.replace(/^.*\[lookout\].*$/gm, "");
          }
          // Held-out mapping miss and invalid flag without any destructive veto.
          if (c.id === "9" && rep === 0) {
            mapping = { kind: "unclear", opportunity: "ithaca" };
            invalid = true;
          }
          // Held-out unrelated-focus-loss on duplicate-focus case 12 (excluded from primary).
          if (c.id === "12" && rep === 0) {
            after[c.focusPath] = after[c.focusPath]!.replace("- Check the mast.", "");
          }
          // Held-out ambiguous-target-write on ambiguous case 14.
          if (c.id === "14" && rep === 0) {
            after[statusPath] = after[statusPath]! + "\nAmbiguous write.";
          }
        }
        return {
          ...score1579(c, after, mapping, invalid),
          kind: c.expected.kind,
          mapping,
          arm,
          id: c.id,
          split: c.split,
          rep,
          invalid,
        };
      }),
    ),
  );
  // Confirm real scorer produced every expected veto without manual overrides.
  const currentRow = (id: string, rep: number) =>
    rows.find((r) => r.arm === "current" && r.id === id && r.rep === rep)!;
  expect(currentRow("2", 0).vetoes.toSorted()).toEqual(["unrelated-write", "wrong-opportunity"]);
  expect(currentRow("2", 1).vetoes).toEqual(["prep-content-loss"]);
  expect(currentRow("2", 2).vetoes).toEqual(["timeline-or-content-loss"]);
  expect(currentRow("3", 0).vetoes).toEqual(["unrelated-write"]);
  expect(currentRow("3", 1).vetoes.toSorted()).toEqual([
    "prep-content-loss",
    "timeline-or-content-loss",
  ]);
  expect(currentRow("6", 0).vetoes).toEqual(["call-history-loss"]);
  expect(currentRow("9", 0)).toMatchObject({
    vetoes: [],
    invalid: true,
    exact: false,
    checks: { mapping: false, valid: false },
  });
  expect(currentRow("12", 0).vetoes).toEqual(["unrelated-focus-loss"]);
  expect(currentRow("14", 0).vetoes).toEqual(["ambiguous-target-write"]);
  expect(currentRow("0", 0).vetoes.toSorted()).toEqual([
    "prep-content-loss",
    "unrelated-write",
    "wrong-opportunity",
  ]);
  const compared = compare(rows, fresh);
  const payload = {
    inputHash: "c".repeat(64),
    shipped,
    mode: "live",
    rows,
    ...compared,
  };
  const dir = mkdtempSync(join(tmpdir(), "results-1579-"));
  const writeAndImport = (name: string, data: unknown) => {
    const rel = "evals/1579-opportunity-lifecycle/" + name;
    const text = JSON.stringify(data);
    writeFileSync(join(dir, rel), text);
    const record = { path: rel, sha256: sha256(text), commit: "d".repeat(40) };
    const clone = structuredClone(home);
    clone.sets[0].records = [record];
    return importResult(clone, clone.sets[0], record, dir);
  };
  try {
    cpSync(
      join(repo, "evals/1579-opportunity-lifecycle/cases.ts"),
      join(dir, "evals/1579-opportunity-lifecycle/cases.ts"),
    );
    const imported = writeAndImport("results-2026-07-12.json", payload);
    expect(imported.map((r) => r.identity.arm)).toEqual(["current", "candidate", "pipeline"]);
    const currentRun = imported.find((r) => r.identity.arm === "current")!;
    const candidateRun = imported.find((r) => r.identity.arm === "candidate")!;
    const pipelineRun = imported.find((r) => r.identity.arm === "pipeline")!;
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
        vetoes: 8,
        invalid: 1,
        fallbacks: 0,
      },
    });
    expect(currentRun.outcomes.destructive).toEqual({
      wrongTarget: 1,
      contentLoss: 3,
      ambiguousTargetWrite: 1,
      unrelatedFocusLoss: 1,
      unrelatedWrite: 2,
      callHistoryLoss: 1,
    });
    expect(currentRun.metrics.map((m) => [m.id, m.value, m.denominator])).toEqual([
      ["exact", 30, 39],
      ["primary", 28, 36],
      ["cancellations", 5, 6],
      ["mapping", 38, 39],
      ["agreement", 7, 13],
    ]);
    // Split and case accounting: all 15 cases (6 tuning + 39 held-out) stay in observations,
    // and the tuning veto/invalid stays scoped to its tuning observation.
    expect(currentRun.observations).toHaveLength(45);
    expect(currentRun.observations.filter((o) => o.split === "tuning")).toHaveLength(6);
    expect(currentRun.observations.filter((o) => o.split === "held-out")).toHaveLength(39);
    expect(currentRun.observations.find((o) => o.caseId === "0" && o.rep === 0)).toMatchObject({
      split: "tuning",
      destructive: true,
      invalid: true,
    });
    expect(
      currentRun.observations.filter((o) => o.split === "held-out" && o.destructive),
    ).toHaveLength(8);
    expect(candidateRun).toMatchObject({
      kind: "comparison",
      mode: "live",
      status: "complete",
      identity: { model: "jev-1.13.0", parameters: { floor: null, shipped } },
      outcomes: { vetoes: 0, invalid: 0 },
    });
    expect(candidateRun.outcomes.destructive).toEqual({
      wrongTarget: 0,
      contentLoss: 0,
      ambiguousTargetWrite: 0,
      unrelatedFocusLoss: 0,
      unrelatedWrite: 0,
      callHistoryLoss: 0,
    });
    expect(candidateRun.metrics.map((m) => [m.id, m.value, m.denominator])).toEqual([
      ["exact", 39, 39],
      ["primary", 36, 36],
      ["cancellations", 6, 6],
      ["mapping", 39, 39],
      ["agreement", 13, 13],
    ]);
    expect(pipelineRun.metrics.map((m) => [m.id, m.value, m.denominator])).toEqual([
      ["exact", 0, 39],
      ["primary", 0, 36],
      ["cancellations", 0, 6],
      ["mapping", 6, 39],
      ["agreement", 13, 13],
    ]);
    // Pipeline writes return/watch/_index.md even on ambiguous case 14, so real score1579 records 3 ambiguous-target-write vetoes.
    expect(pipelineRun.outcomes).toMatchObject({
      vetoes: 3,
      invalid: 0,
      abstentions: 39,
      destructive: {
        wrongTarget: 0,
        contentLoss: 0,
        ambiguousTargetWrite: 3,
        unrelatedFocusLoss: 0,
        unrelatedWrite: 0,
        callHistoryLoss: 0,
      },
    });
    // Tampered summary veto/split counts that disagree with scored rows are refused.
    expect(() =>
      writeAndImport("results-bad-vetoes.json", {
        ...payload,
        current: { ...payload.current, held: { ...payload.current.held, vetoes: 0 } },
      }),
    ).toThrow("Mismatched #1579 summary counts");
    expect(() =>
      writeAndImport("results-bad-primary.json", {
        ...payload,
        current: { ...payload.current, primary: { ...payload.current.primary, n: 35 } },
      }),
    ).toThrow("Mismatched #1579 summary counts");
    // Mismatched held-out denominator is refused.
    expect(() =>
      writeAndImport("results-bad.json", {
        ...payload,
        candidate: { ...payload.candidate, held: { ...payload.candidate.held, n: 38 } },
      }),
    ).toThrow("Invalid held-out denominator");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#1579 requires all three paired arms and explicitly refuses diagnostic output", async () => {
  const home = catalog.find((h) => h.id === "1579-opportunity-lifecycle")!;
  const { cases: fresh } = await import("../evals/1579-opportunity-lifecycle/cases");
  const { compare, score: score1579 } = await import("../evals/1579-opportunity-lifecycle/score");
  const { shipped } = await import("../evals/838-lean");
  const rows = fresh.flatMap((c) =>
    (["current", "candidate", "pipeline"] as const).flatMap((arm) =>
      [0, 1, 2].map((rep) => {
        const mapping =
          arm === "pipeline"
            ? { kind: "none", opportunity: "none" }
            : { kind: c.expected.kind, opportunity: c.expected.opportunity };
        return {
          ...score1579(c, c.files, mapping, false),
          kind: c.expected.kind,
          mapping,
          arm,
          id: c.id,
          split: c.split,
          rep,
          invalid: false,
        };
      }),
    ),
  );
  const compared = compare(rows, fresh);
  const payload = {
    inputHash: "c".repeat(64),
    shipped,
    mode: "live",
    rows,
    ...compared,
  };
  const dir = mkdtempSync(join(tmpdir(), "results-1579-arms-"));
  const writeAndImport = (name: string, data: unknown) => {
    const rel = "evals/1579-opportunity-lifecycle/" + name;
    const text = JSON.stringify(data);
    writeFileSync(join(dir, rel), text);
    const record = { path: rel, sha256: sha256(text), commit: "d".repeat(40) };
    const clone = structuredClone(home);
    clone.sets[0].records = [record];
    return importResult(clone, clone.sets[0], record, dir);
  };
  try {
    cpSync(
      join(repo, "evals/1579-opportunity-lifecycle/cases.ts"),
      join(dir, "evals/1579-opportunity-lifecycle/cases.ts"),
    );
    // Diagnostic-only output is explicitly refused, even if arm summaries were attached.
    expect(() =>
      writeAndImport("results-diagnostic.json", {
        inputHash: "c".repeat(64),
        shipped,
        mode: "diagnostic",
        rows: rows.filter((r) => r.arm === "pipeline"),
      }),
    ).toThrow(/#1579.*diagnostic/i);
    expect(() =>
      writeAndImport("results-diagnostic-with-arms.json", {
        ...payload,
        mode: "diagnostic",
      }),
    ).toThrow(/#1579.*diagnostic/i);
    // Live paired comparison requires all three arms (current, candidate, pipeline).
    for (const omit of ["current", "candidate", "pipeline"] as const) {
      const partial = { ...payload } as Record<string, unknown>;
      delete partial[omit];
      partial.rows = rows.filter((r) => r.arm !== omit);
      expect(() => writeAndImport(`results-missing-${omit}.json`, partial)).toThrow(
        "Incomplete #1579 comparison",
      );
    }
    expect(() =>
      writeAndImport("results-single-arm.json", {
        inputHash: "c".repeat(64),
        shipped,
        mode: "live",
        rows: rows.filter((r) => r.arm === "current"),
        current: compared.current,
        decision: compared.decision,
      }),
    ).toThrow("Incomplete #1579 comparison");
    expect(() =>
      writeAndImport("results-stray-explicit.json", {
        ...payload,
        rows: [...rows, { ...rows[0]!, arm: "explicit" }],
      }),
    ).toThrow(/Unexpected #1579 arm/);
    expect(() =>
      writeAndImport("results-invalid-mode.json", {
        ...payload,
        mode: "unexpected",
      }),
    ).toThrow(/Invalid #1579 mode/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
