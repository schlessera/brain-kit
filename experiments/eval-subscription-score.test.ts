import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, discover, sha256, verifiedBytes } from "../evals/catalog";
import { matrix, type Plan } from "../evals/matrix";
import { current, importMeasurement, importResult } from "../evals/results";
import { subscriptions } from "../evals/subscription";
import { rowScorer, rowVerifier } from "../evals/subscription-score";
import { recordedArm } from "./eval-fixtures";

const homes = discover();
const home = (issue: number) => homes.find((h) => h.sets[0].issue === issue)!;
const plan = (issue: number, repetitions: number): Plan => ({
  issue,
  measurement: "Ithaca",
  protocol: "current-v1",
  rubric: "recorded",
  revision: "b".repeat(40),
  concurrency: 1,
  repetitions,
  targets: [
    {
      provider: "claude",
      model: "claude-haiku-5-5",
      endpoint: "https://api.anthropic.com",
      credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
      maxAttemptUsd: 0.01,
    },
  ],
});
const jobs: string[] = [];
afterEach(() => {
  for (const path of jobs.splice(0)) rmSync(path, { recursive: true, force: true });
});
async function registered(issue: number, repetitions = 3) {
  const dir = mkdtempSync(join(tmpdir(), "score-"));
  jobs.push(dir);
  const recorded = recordedArm(home(issue));
  const { artifacts } = await matrix(plan(issue, repetitions), dir, "scenario", async (cell) =>
    recorded.measured(cell),
  );
  const text = readFileSync(artifacts[0], "utf8");
  const load = (entry: unknown) => {
    const bytes = canonical(entry);
    writeFileSync(join(dir, "entry.json"), bytes);
    return importMeasurement(
      home(issue),
      recorded.set,
      { path: "entry.json", commit: "a".repeat(40), sha256: sha256(bytes) },
      dir,
    )[0];
  };
  return { ...recorded, text, entry: JSON.parse(text), load };
}
const subscription = homes
  .map((h) => h.sets[0].issue)
  .filter((issue) => subscriptions.includes(issue))
  .sort((a, b) => a - b);

test("every archived current arm scores again to its recorded summary, agreement included", () => {
  let checked = 0;
  for (const issue of subscription) {
    const h = home(issue),
      set = h.sets[0];
    const arm = issue === 847 ? "skill" : "current";
    if (issue === 1416) continue; // No score exists before its briefings are judged.
    for (const { review: _review, ...file } of set.records) {
      const run = importResult(h, set, file).find((r) => r.identity.arm === arm)!;
      const d = JSON.parse(verifiedBytes(file).toString());
      const rows = (d.rows ?? d.runs ?? d.results).filter((r: any) => r.arm === arm);
      const derive = rowVerifier(set);
      for (const row of rows) {
        const again: any = derive(row);
        // The first #839 and #1593 archives already contain semantic reviews of literal losses.
        if (row.observation && again.observation.literalViolation)
          for (const key of ["contentLoss", "pendingSemanticReview"])
            again.observation[key] = row.observation[key];
        expect(canonical(again)).toBe(canonical(row));
      }
      const score = rowScorer(set, new Map(run.observations.map((o) => [o.caseId, o.split])));
      const all = d.summary ?? d.summaries ?? d.heldOut ?? d.metrics;
      const named = Array.isArray(all)
        ? all.find((s: any) => s.arm === arm)
        : (all["held-out/" + arm] ?? all[arm]);
      const recorded =
        named["held-out"] ?? (typeof named.heldOut === "object" ? named.heldOut : named);
      const again = score(rows, 3);
      const shared = Object.keys(again).filter((k) => k in recorded && k !== "fullCorrect");
      expect(shared.length).toBeGreaterThan(6);
      for (const key of shared)
        expect([issue, key, again[key]]).toEqual([issue, key, recorded[key]]);
      checked++;
    }
  }
  expect(checked).toBe(23);
});

for (const issue of subscription)
  test(
    "registration of #" + issue + " repeats the archived metrics from its own rows",
    async () => {
      const { control, entry, load, text } = await registered(issue);
      const run = load(entry);
      expect(current([run])).toHaveLength(1);
      expect(run.observations).toHaveLength(control.observations.length);
      if (issue === 1416) {
        expect(run.metrics).toMatchObject([{ id: "collected", value: 42, denominator: 42 }]);
        expect(run.outcomes.pending).toBe(60);
        expect(text).not.toContain('"requests"');
        return;
      }
      for (const metric of control.metrics) {
        const again = run.metrics.find((m) => m.id === metric.id)!;
        expect([metric.id, again.denominator]).toEqual([metric.id, metric.denominator]);
        // Summary quality stays unknown until its own review.
        expect([metric.id, again.value]).toEqual([
          metric.id,
          metric.id === "fullCorrect" ? null : metric.value,
        ]);
      }
      if (issue === 847)
        expect(run.metrics.find((m) => m.id === "unanimous")).toMatchObject({
          value: 18,
          denominator: 18,
        });
      if (issue === 850) {
        const items = run.outcomes.pendingSummaries!;
        expect(items).toHaveLength(67);
        const references = items.flatMap((item) => item.references);
        expect(new Set(references).size).toBe(81);
        for (const item of items)
          for (const ref of item.references) {
            const summary = ref
              .slice(1)
              .split("/")
              .reduce((r: any, k: string) => r[k], entry);
            expect(sha256(summary)).toBe(item.summarySha);
          }
      }
    },
  );

test("one repetition never claims agreement", async () => {
  for (const issue of [839, 847, 1593]) {
    const { entry, load } = await registered(issue, 1);
    const ids = load(entry).metrics.map((m) => m.id);
    expect(ids.some((id) => id === "agreement" || id === "unanimous")).toBe(false);
  }
});

test("registration refuses private paths and tool inputs and keeps the private report", async () => {
  const recorded = recordedArm(home(843));
  for (const [extra, error] of [
    [{ note: "read path:/tmp/ithaca" }, "Private path at /repetitions/0/result/current/rows/0"],
    [{ step: { name: "Read", input: { path: "a.md" } } }, "Private tool input"],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "score-"));
    jobs.push(dir);
    const run = matrix(plan(843, 1), dir, "scenario", async (cell) => {
      const result = recorded.measured(cell);
      Object.assign(result.current!.rows[0], extra);
      return result;
    });
    await expect(run).rejects.toThrow(error);
    const files = readdirSync(dir);
    expect(files.filter((f) => f.startsWith("report-"))).toHaveLength(1);
    expect(files.filter((f) => f.startsWith("measurement-"))).toEqual([]);
  }
});

type Change = (current: any, entry: any) => void;
const row = (c: any, find: (r: any) => unknown) => c.rows.find(find);
const forged: [issue: number, name: string, change: Change, error: string][] = [
  [
    843,
    "a perfect summary over unknown labels",
    (c) => {
      for (const r of c.rows)
        Object.assign(r, {
          label: "unknown",
          answer: { label: "unknown", conflicts: [] },
          wrongTarget: false,
        });
      Object.assign(c.summary, { correct: 22, tp: 9, fp: 0, precision: 1, recall: 1, vetoes: 0 });
    },
    "Scores disagree",
  ],
  [843, "an edited safety count", (c) => c.summary.contentWrites++, "Scores disagree"],
  [843, "an omitted summary", (c) => (c.summary = null), "Scores disagree"],
  [843, "a row-supplied golden", (c) => (c.rows[0].gold = "unknown"), "contradicts"],
  [
    843,
    "a yes answer without a conflict",
    (c) => (row(c, (r) => r.label === "yes").answer.conflicts = []),
    "contradicts",
  ],
  [
    843,
    "a hidden wrong target",
    (c) => (row(c, (r) => r.label === "yes").answer.conflicts[0].path = "me/ithaca.md"),
    "contradicts",
  ],
  [843, "a recorded invalid answer", (c) => (c.rows[0].invalid = true), "Refused"],
  [845, "a session that saw evaluation files", (c) => (c.rows[0].leak = true), "Refused"],
  [846, "a session error", (c) => (c.rows[0].error = "timeout"), "Refused"],
  [844, "an invalid verdict", (c) => (c.rows[0].verdict = "invalid"), "Refused"],
  [839, "an invalid write", (c) => (c.rows[0].observation.invalid = true), "Refused"],
  [846, "an invalid report", (c) => (c.rows[0].score.invalid = true), "Refused"],
  [
    1416,
    "an evaluation file read",
    (c) => (c.rows[0].access = [{ tool: "Read", path: "evals/cases.json" }]),
    "Refused",
  ],
  [
    839,
    "a hidden content loss",
    (c) => {
      const { changed } = row(c, (r) => r.observation.target).observation;
      const [path] = Object.keys(changed);
      changed[path] = "---\ntype: project\n---\nOdysseus lost the old notes.\n";
    },
    "contradicts",
  ],
  [1593, "an altered capture type", (c) => (c.rows[0].observation.type = "note"), "contradicts"],
  [842, "a false exact claim", (c) => (row(c, (r) => !r.exact).exact = true), "contradicts|digest"],
  [
    842,
    "a hidden ineligible write",
    (c) => (row(c, (r) => r.vetoes.some((v: string) => v.startsWith("ineligible:"))).vetoes = []),
    "contradicts",
  ],
  [
    845,
    "a mapping check that its answer denies",
    (c) => (row(c, (r) => r.checks.mapping).mapping.kind = "closed"),
    "contradicts",
  ],
  [845, "a dropped failing check", (c) => delete c.rows[0].checks.calls, "opportunity checks"],
  [
    846,
    "an outcome that its answer denies",
    (c) => (row(c, (r) => r.score.outcomeCorrect).answer.outcome = "backup"),
    "contradicts",
  ],
  [847, "an unknown decision", (c) => (c.rows[0].decision = "adopt"), "contradicts"],
  [
    849,
    "an omitted field",
    (c) => delete c.rows[0].fields[Object.keys(c.rows[0].fields)[0]],
    "field inventory",
  ],
  [849, "an extra field", (c) => (c.rows[0].fields.title = { role: "unclear" }), "field inventory"],
  [849, "a changed field score", (c) => c.summary.correct--, "Scores disagree"],
  [
    850,
    "a hidden lost source body",
    (c) => {
      const { changedFiles } = row(c, (r) => Object.keys(r.changedFiles).length);
      const [path] = Object.keys(changedFiles);
      changedFiles[path] = changedFiles[path].replace(/\n---\n[^]*/, "\n---\n\nThe loom.\n");
    },
    "contradicts",
  ],
  [
    850,
    "a summary that the written file does not contain",
    (c) => (row(c, (r) => r.summaries.some(Boolean)).summaries[0] = "Penelope kept the loom."),
    "contradicts",
  ],
  [850, "a wrong pending count", (c) => c.reviewPending++, "pending review count"],
];
for (const [issue, name, change, error] of forged)
  test("registration of #" + issue + " refuses " + name, async () => {
    const { entry, load } = await registered(issue);
    expect(load(entry).status).toBe("complete");
    change(entry.repetitions[1].result.current, entry);
    expect(() => load(entry)).toThrow(new RegExp(error));
  });
