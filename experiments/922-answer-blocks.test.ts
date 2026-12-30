import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as report, loadCases, recordedAnswers } from "../evals/922-answer-blocks/run";
import { requestOf, score } from "../evals/922-answer-blocks/score";
import { matrix, type Plan } from "../evals/matrix";
import { LABEL_STUB, scenarioDispatch } from "../evals/scenario";
import { JEV_ENDPOINT } from "../packages/core/src/lib/jev";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const plan: Plan = {
  issue: 922,
  measurement: "Ithaca",
  protocol: "one-request-per-candidate",
  rubric: "labels",
  revision: "fixture",
  concurrency: 1,
  repetitions: 1,
  targets: ["jev-1.13.0", "clef", "clef-flash"].map((model, index) => ({
    provider: index ? "workers-ai" : "typesafe",
    model,
    endpoint: index
      ? "https://api.cloudflare.com/client/v4/accounts/ithaca/ai/run/" + model
      : JEV_ENDPOINT,
    credentialEnv: index ? "CLOUDFLARE_API_TOKEN" : "TYPESAFE_API_KEY",
  })),
};

test("a dry run sends every request to each target and answers as the label stub", async () => {
  const dir = mkdtempSync(join(tmpdir(), "answer-blocks-"));
  dirs.push(dir);
  const cases = loadCases();
  const held = cases.filter((c) => c.split === "held-out");
  const result = await matrix(plan, dir, "scenario-stub", scenarioDispatch(plan, null));
  expect(result.report.complete).toBe(true);
  // A stub is never a measurement to register.
  expect(result.artifacts).toEqual([]);
  expect(result.report.rows).toHaveLength(3);
  for (const row of result.report.rows) {
    expect(row.samples.map((s) => s.caseId)).toEqual(cases.map((c) => c.id));
    expect(new Set(row.samples.map((s) => s.answeredModel))).toEqual(new Set([LABEL_STUB]));
    expect(row.scores!.filter((s) => s.name.endsWith(" swaps"))).toEqual([
      {
        name: "tuning swaps",
        denominator: 30,
        correct: 23,
        accepted: 23,
        unsafe: 0,
        unavailable: 0,
      },
      {
        name: "held-out swaps",
        denominator: 80,
        correct: 58,
        accepted: 58,
        unsafe: 0,
        unavailable: 0,
      },
    ]);
  }
  const [run] = recordedAnswers(await Bun.file(result.file).json(), cases);
  expect(run.mode).toBe("scenario-stub");
  expect(report(score(held, run.answers))[0]).toBe("  swap precision 58/58 (100.0%)");
});

test("a live run without a credential reaches no provider", async () => {
  const dir = mkdtempSync(join(tmpdir(), "answer-blocks-"));
  dirs.push(dir);
  let sent = 0;
  const send = async () => {
    sent++;
    return Response.json({});
  };
  const live = scenarioDispatch(plan, { env: {}, send });
  const { report } = await matrix(plan, dir, "scenario", live);
  expect(report.rows.map((r) => r.reason)).toEqual(Array(3).fill("Missing target credential"));
  expect(sent).toBe(0);
});

test("the requests carry the candidate alone, never the answer around it", () => {
  for (const c of loadCases().filter((c) => c.traits.includes("long-prose"))) {
    const state = JSON.stringify(requestOf(c).body.state);
    expect(state).not.toContain(c.text.slice(0, 40));
    expect(c.text.length).toBeGreaterThan(500);
  }
});
