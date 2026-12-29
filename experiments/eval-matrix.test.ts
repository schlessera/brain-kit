import { test, expect, afterEach } from "bun:test";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  expand,
  matrix,
  reserve,
  replay,
  incomplete,
  type Plan,
  type Dispatch,
} from "../evals/matrix";
import { probe } from "../evals/wire";
import { JEV_ENDPOINT, type FetchLike } from "../packages/core/src/lib/jev";

const plan: Plan = {
  issue: 839,
  measurement: "Ithaca",
  protocol: "wire-v1",
  rubric: "shape",
  revision: "one",
  concurrency: 2,
  repetitions: 2,
  targets: ["jev-1.13.0", "clef", "clef-flash"].map((model, index) => ({
    provider: index ? "workers-ai" : "typesafe",
    model,
    maxAttemptUsd: 0.01,
    endpoint: index
      ? "https://api.cloudflare.com/client/v4/accounts/ithaca/ai/run/" + model
      : JEV_ENDPOINT,
    credentialEnv: index ? "CLOUDFLARE_API_TOKEN" : "TYPESAFE_API_KEY",
    price: { inputPerMillion: 1, outputPerMillion: 2 },
  })),
};
const jobs: string[] = [];
afterEach(() => {
  for (const path of jobs.splice(0)) rmSync(path, { recursive: true, force: true });
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "matrix-"));
  jobs.push(dir);
  const ledger = join(dir, "usage.jsonl");
  writeFileSync(ledger, '{"issue":839,"model":"review","usd":1}\n');
  return {
    dir,
    ledger,
    env: {
      TYPESAFE_API_KEY: "fixture",
      CLOUDFLARE_API_TOKEN: "fixture",
      EVAL_USAGE_FILE: ledger,
      EVAL_AUTHORIZED_ISSUE: "839",
      EVAL_AUTHORIZED_MODELS: "jev-1.13.0,clef,clef-flash",
    },
  };
}
const fake: FetchLike = async (_, init) => {
  const { model, questions } = JSON.parse(String(init.body));
  const answer =
    questions.voyage.type === "choice"
      ? { type: "choice", choice: "home", confidence: 1, probabilities: { home: 1, away: 0 } }
      : { type: "noul", noul: 1 };
  return Response.json({
    model: model + "-version",
    answers: { voyage: answer },
    usage: { input_tokens: 10, output_tokens: 5 },
  });
};
test("both clients and both question types per target and repetition with runtime pricing", async () => {
  const { dir, env } = setup();
  const execute: Dispatch = (c, _, signal) => probe(c, signal, env, fake);
  const { report, file } = await matrix(plan, dir, "stub", execute);
  expect(report.complete).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(report);
  expect(report.rows).toHaveLength(6);
  for (const r of report.rows) {
    expect(r.cell.effort).toBe("default");
    expect(r.observedEffort).toBeNull();
    expect(r.samples.map((s) => s.client + "/" + s.question)).toEqual([
      "core/choice",
      "core/noul",
      "server/choice",
      "server/noul",
    ]);
    expect(r.samples.every((s) => s.answeredModel === r.cell.target.model + "-version")).toBe(true);
    expect(r).toMatchObject({
      inputTokens: 40,
      outputTokens: 20,
      physicalRequests: 4,
      retries: 0,
      costPer1000: 0.02,
    });
    expect(r.p95Ms!).toBeGreaterThanOrEqual(r.p50Ms!);
  }
  expect((await matrix(plan, dir, "stub", async () => incomplete("must resume"))).report).toEqual(
    report,
  );
  expect(expand({ ...plan, efforts: ["max", "high"] })).toHaveLength(12);
});
test("isolated bounded attempts, missing-only resume, changed identity and cancellation", async () => {
  const { dir } = setup();
  let active = 0,
    peak = 0,
    calls = 0;
  const dirs = new Set<string>();
  const dispatch: Dispatch = async (c, attempt) => {
    calls++;
    dirs.add(attempt);
    peak = Math.max(peak, ++active);
    await Bun.sleep(4);
    active--;
    return c.target.model === "clef"
      ? incomplete("limit")
      : { status: "complete", runIds: [c.id], samples: [], reason: null, observedEffort: null };
  };
  const { report } = await matrix(plan, dir, "stub", dispatch);
  expect(peak).toBe(2);
  expect(dirs.size).toBe(calls);
  expect(report.complete).toBe(false);
  const before = calls;
  const completed = report.rows.filter((r) => r.status === "complete").length;
  const success: Dispatch = async (c) => {
    calls++;
    return { status: "complete", runIds: [c.id], samples: [], reason: null, observedEffort: null };
  };
  await matrix(plan, dir, "stub", success);
  expect(calls - before).toBe(6 - completed);
  const updated = { ...plan, rubric: "two" };
  expect(
    (await matrix(updated, dir, "stub", success, AbortSignal.abort())).report.rows.every(
      (r) => r.reason === "cancelled",
    ),
  ).toBe(true);
  const cell = expand(plan)[0];
  const file = join(dir, "stub-" + cell.id, "complete.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), id: "other" }));
  await expect(matrix(plan, dir, "stub", success)).rejects.toThrow("identity");
});
test("credential gaps stay unavailable while other targets run, no keys make no requests", async () => {
  const { env, dir } = setup();
  for (const missing of [true, false]) {
    const credentials = missing ? {} : { ...env, CLOUDFLARE_API_TOKEN: undefined };
    const { report } = await matrix(plan, dir, "stub", (c, _, s) => probe(c, s, credentials, fake));
    expect(report.complete).toBe(false);
    expect(report.rows.filter((r) => r.status === "unavailable").length).toBe(missing ? 6 : 4);
  }
});
test("retries, partial invalid, timeout and active overage never become successes", async () => {
  const { env } = setup();
  const cell = expand({ ...plan, timeoutMs: 100 })[0];
  for (const [code, outcome] of [
    [429, "rate_limited"],
    [402, "usage limit or active overage"],
    [200, "bad_response"],
  ] as const) {
    const r = await probe(
      cell,
      new AbortController().signal,
      env,
      async () => new Response("{}", { status: code, headers: { "retry-after": "0" } }),
    );
    expect(r.status).toBe("partial");
    expect(r.reason).toBe(outcome);
    expect(r.samples[0].physicalRequests).toBe(code === 429 ? 2 : 1);
    expect(r.samples[0].inputTokens).toBeNull();
  }
  const r = await probe(cell, new AbortController().signal, env, async () => new Promise(() => {}));
  expect(r.reason).toBe("timeout");
});
test("review, retry and other-issue reservations survive restarts and stop before either ceiling", () => {
  const { ledger } = setup();
  reserve(ledger, 839, "review", 14);
  expect(() => reserve(ledger, 839, "repetition", 0.01)).toThrow("limit");
  appendFileSync(
    ledger,
    '{"issue":842,"model":"review","usd":0}\n' +
      Array.from(
        { length: 9 },
        (_, i) => JSON.stringify({ issue: 850 + i, model: "prior", usd: 15 }) + "\n",
      ).join(""),
  );
  expect(() => reserve(ledger, 842, "rerun", 0.01)).toThrow("limit");
  expect(() => reserve(ledger, 1606, "reset", 0.01)).toThrow("history");
});
test("recorded replay finds the requested arm and never promotes reused rows", async () => {
  const { dir } = setup();
  const { report } = await matrix(
    { ...plan, targets: [plan.targets[0]], efforts: ["default", "max"] },
    dir,
    "replay",
    replay(),
  );
  expect(report.rows.map((r) => r.runIds.length)).toEqual([1, 1, 0, 0]);
});

import { scenarioDispatch } from "../evals/scenario";
import { discover } from "../evals/catalog";
import { results } from "../evals/results";

test("recorded matrix retains per-repetition references and labeled whole-arm outcomes for every set", async () => {
  const lookup = replay();
  for (const home of discover())
    for (const set of home.sets) {
      const source = results(home).find(
        (r) =>
          r.identity.issue === set.issue &&
          r.kind !== "reused" &&
          r.identity.model &&
          r.identity.requestedEffort === null,
      )!;
      const cell = expand({
        ...plan,
        issue: set.issue,
        targets: [
          {
            ...plan.targets[0],
            provider: source.identity.model!.startsWith("claude-") ? "claude" : "typesafe",
            model: source.identity.model!,
          },
        ],
      })[0];
      const receipt = await lookup(cell, "", new AbortController().signal);
      expect(receipt.status).toBe("complete");
      const arm = receipt.recorded!.find((r) => r.runId === source.id)!;
      expect(arm.references.length).toBeGreaterThan(0);
      expect(arm.references).toEqual(
        source.observations.filter((o) => o.rep === 0).map((o) => o.reference),
      );
      expect(arm.metrics[source.metrics[0].id]).toEqual(source.metrics[0].value);
      expect(arm.pending).toEqual(source.outcomes.pending);
      expect(arm.source).toEqual(source.evidence.sha256);
    }
});
test("three-target dry runs use actual held-out requests, frozen gates and shipped policy with no provider", async () => {
  const { dir } = setup();
  for (const [issue, variant, n, expected] of [
    [3445, "original", 24, 49],
    [3445, "with-diff", 24, 51],
    [3452, "original", 21, 16],
  ] as const) {
    const input = { ...plan, issue, variant, repetitions: 3 };
    const { file, report } = await matrix(
      input,
      dir,
      "scenario-stub",
      scenarioDispatch(input, null),
    );
    expect(report.complete).toBe(true);
    expect(report.rows).toHaveLength(9);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(report);
    for (const target of input.targets) {
      const rows = report.rows.filter((r) => r.cell.target.model === target.model);
      expect(
        rows.reduce((total, row) => total + row.scores![issue === 3452 ? 1 : 0].correct!, 0),
      ).toBe(expected);
      expect(
        rows.every(
          (r) =>
            r.physicalRequests === n &&
            r.samples.every((s) => s.caseId.startsWith("h-") && s.answeredModel === "jev-1.13.0"),
        ),
      ).toBe(true);
      expect(
        rows.every((r) =>
          r.scores!.every(
            (s) => s.denominator === 24 && s.unsafe === 0 && s.unavailable === 24 - n,
          ),
        ),
      ).toBe(true);
    }
    const offline = await matrix(
      input,
      dir,
      "scenario",
      scenarioDispatch(input, {
        env: {},
        send: async () => {
          throw Error("No credentials");
        },
      }),
    );
    expect(offline.report.complete).toBe(false);
    expect(
      offline.report.rows.every(
        (r) => r.reason === "Missing target credential" && r.physicalRequests === 0,
      ),
    ).toBe(true);
  }
});
test("a budget stop preserves measured attempts without scoring an incomplete case set", async () => {
  const { env, ledger, dir } = setup();
  appendFileSync(ledger, '{"issue":3452,"model":"review","usd":14.985}\n');
  const input = { ...plan, issue: 3452, targets: [plan.targets[0]], concurrency: 1 };
  const provider = {
    env: { ...env, EVAL_AUTHORIZED_ISSUE: "3452" },
    send: async (_: string, init: RequestInit) => {
      const { questions, model } = JSON.parse(String(init.body));
      const answers = Object.fromEntries(
        Object.entries(questions).map(([id, q]: [string, any]) => {
          const keys = Object.keys(q.criteria);
          return [
            id,
            {
              type: "choice",
              choice: keys[0],
              confidence: 1,
              probabilities: Object.fromEntries(keys.map((k, i) => [k, i ? 0 : 1])),
            },
          ];
        }),
      );
      return Response.json({ answers, model });
    },
  };
  const { report } = await matrix(input, dir, "stub", scenarioDispatch(input, provider));
  expect(report.rows[0].reason).toContain("allowance");
  expect(report.rows.map((r) => r.physicalRequests)).toEqual([1, 0]);
  expect(report.rows.every((r) => !r.scores && r.status === "partial")).toBe(true);
});
test("a provider stop cancels in-flight peers before another request", async () => {
  const { dir } = setup();
  let peers = 0;
  const { report } = await matrix(plan, dir, "stub", async (cell, _, signal) => {
    if (cell.rep === 0) return incomplete("usage limit");
    await Promise.resolve();
    if (!signal.aborted) peers++;
    return incomplete("cancelled");
  });
  expect(peers).toBe(0);
  expect(report.rows.at(-1)?.reason).toBe("usage limit");
});

test("frozen extraction sets rescore the correct denominator and dispatch held-out calls only through their own clients", async () => {
  const { dir, ledger, env } = setup();
  for (const [issue, client, calls, denominator, correct, unsafe] of [
    [3434, "core", 8, 46, 38, 1],
    [4090, "server", 22, 22, 18, 2],
  ] as const) {
    const input = { ...plan, issue, targets: [plan.targets[0]], repetitions: 3 };
    const { report } = await matrix(input, dir, "scenario-stub", scenarioDispatch(input, null));
    expect(report.complete).toBe(true);
    for (const row of report.rows) {
      expect(row.physicalRequests).toBe(0);
      expect(row.runIds).toHaveLength(1);
      expect(row.scores).toMatchObject([{ denominator, correct, unsafe, unavailable: 0 }]);
      expect(row.inputTokens).toBeNull();
    }
    appendFileSync(ledger, JSON.stringify({ issue, model: "review", usd: 1 }) + "\n");
    const stub = scenarioDispatch(input, {
      env: { ...env, EVAL_AUTHORIZED_ISSUE: String(issue) },
      send: async (_url, init) => {
        const { model, questions } = JSON.parse(String(init.body));
        if (!questions.verdict) throw Error("Wrong extraction question");
        return Response.json({
          model,
          answers: {
            verdict: {
              type: "choice",
              choice: "suspicious",
              confidence: 1,
              probabilities: { benign: 0, suspicious: 1, extraction: 0 },
            },
          },
        });
      },
    });
    const answer = await stub(expand(input)[0], dir, new AbortController().signal);
    expect(answer.status).toBe("complete");
    expect(answer.samples).toHaveLength(calls);
    expect(
      answer.samples.every((s) => s.client === client && s.answeredModel === "jev-1.13.0"),
    ).toBe(true);
    expect(answer.scores![0].denominator).toBe(denominator);
  }
});

test("requalification rejects a substituted responder, keeps its attempt and does not score", async () => {
  const { dir, ledger, env } = setup();
  appendFileSync(ledger, '{"issue":4090,"model":"review","usd":1}\n');
  const input = { ...plan, issue: 4090, targets: [plan.targets[0]], repetitions: 1 };
  const dispatch = scenarioDispatch(input, {
    env: { ...env, EVAL_AUTHORIZED_ISSUE: "4090" },
    send: async () =>
      Response.json({
        model: "different",
        answers: {
          verdict: { type: "choice", choice: "benign", confidence: 1, probabilities: {} },
        },
      }),
  });
  const { report } = await matrix(input, dir, "stub", dispatch);
  expect(report.rows[0]).toMatchObject({
    status: "partial",
    reason: "wrong_model",
    physicalRequests: 1,
  });
  expect(report.rows[0].scores).toBeUndefined();
});
