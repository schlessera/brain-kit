import { test, expect, afterEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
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
import { subscriptionStub } from "./eval-fixtures";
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
    price: { inputPerMillion: 1, outputPerMillion: 0 },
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
    model,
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
    expect(r.samples.every((s) => s.answeredModel === r.cell.target.model)).toBe(true);
    expect(r).toMatchObject({
      inputTokens: 40,
      outputTokens: 20,
      physicalRequests: 4,
      retries: 0,
      costPer1000: 0.01,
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
  cell.target.price!.inputPerMillion = 0;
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
test("recorded summary replay cites both the frozen result and its applied review", async () => {
  const home = discover().find((h) => h.id.startsWith("850-"))!;
  const file = home.sets[0].records.find((r) => r.review)!;
  const cell = expand({
    ...plan,
    issue: 850,
    targets: [{ ...plan.targets[0], provider: "claude", model: "claude-haiku-5-5" }],
  })[0];
  const receipt = await replay()(cell, "", new AbortController().signal);
  expect(receipt.recorded).toMatchObject([
    {
      source: file.sha256,
      review: file.review!.sha256,
      arm: "current",
      pending: 1,
      metrics: { fullCorrect: 24 },
    },
  ]);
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
      return Response.json({ answers, model, usage: { input_tokens: 10 } });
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
          usage: { input_tokens: 32, output_tokens: 0 },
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
const subscriptionTarget = {
  provider: "claude",
  credentialEnv: "CLAUDE_CODE_OAUTH_TOKEN",
  endpoint: "https://api.anthropic.com",
  model: "claude-haiku-5-5",
  maxAttemptUsd: 0.01,
};
test("every subscription harness plans one isolated current repetition with pinned controls and no provider", async () => {
  const { dir } = setup();
  for (const [issue, total] of [
    [839, 29],
    [842, 44],
    [843, 32],
    [844, 33],
    [845, 40],
    [846, 30],
    [847, 28],
    [849, 31],
    [850, 27],
    [1416, 20],
    [1593, 40],
  ]) {
    const input = { ...plan, issue, targets: [subscriptionTarget], repetitions: 1 };
    const { report } = await matrix(input, dir, "scenario-stub", scenarioDispatch(input, null));
    const row = report.rows[0];
    expect(row.reason).toBe("Planned current arm only");
    expect(report.complete).toBe(false);
    expect(row.current?.cases).toHaveLength(total);
    expect(row.current?.controls.length).toBeGreaterThan(0);
    expect(row.current?.calls).toEqual([]);
    expect(row.current?.rows).toEqual([]);
    expect(row.samples).toEqual([]);
    const noKey = await scenarioDispatch(input, { env: {}, send: fake })(
      row.cell,
      dir,
      new AbortController().signal,
    );
    expect(noKey.reason).toBe("Missing target credential");
  }
});

function fakeSubscription() {
  const { dir, ledger } = setup();
  const { env, stub } = subscriptionStub(dir, ledger, subscriptionTarget.model);
  const input: Plan = {
    ...plan,
    issue: 843,
    targets: [subscriptionTarget],
    repetitions: 1,
    efforts: ["high"],
  };
  return { input, dir, ledger, env, stub };
}
test("a stub subscription exercises the actual conflict harness and reuses controls even on a fresh repetition", async () => {
  const { input, dir, ledger, env, stub } = fakeSubscription();
  stub({
    type: "result",
    is_error: false,
    structured_output: { label: "unknown", conflicts: [] },
    modelUsage: { [subscriptionTarget.model]: {} },
    usage: { input_tokens: 40, output_tokens: 8 },
  });
  const dispatch = scenarioDispatch(input, { env, send: fake });
  const first = await matrix(input, dir, "scenario", dispatch);
  const row = first.report.rows[0];
  expect(row.reason).toBeNull();
  expect(row.current?.calls).toHaveLength(32);
  expect(row.current?.rows.every((r) => r.arm === "current" && r.rep === 0)).toBe(true);
  expect(row.current?.calls[0].models).toEqual([subscriptionTarget.model]);
  expect(row).toMatchObject({
    status: "complete",
    physicalRequests: null,
    retries: null,
    inputTokens: 1280,
    outputTokens: 256,
    observedEffort: null,
  });
  const before = readFileSync(ledger, "utf8");
  expect(before.trim().split("\n")).toHaveLength(34);
  expect((await matrix(input, dir, "scenario", dispatch)).file).toBe(first.file);
  const home = discover().find((h) => h.id.startsWith("843-"))!;
  const file = first.artifacts[0];
  const [registered] = importMeasurement(
    home,
    home.sets[0],
    { ...pin(file), path: file.slice(dir.length + 1) },
    dir,
  );
  expect(registered.observations).toHaveLength(32);
  expect(registered.metrics[2].denominator).toBe(22);
  expect(registered.identity.observedEffort).toBeNull();
  expect(groupKey(registered)).toBe("unknown:" + registered.id);
  const another = { ...input, measurement: "Ithaca retry" };
  const next = await matrix(another, dir, "stub", scenarioDispatch(another, { env, send: fake }));
  expect(next.report.rows[0].reason).toContain("allowance");
  expect(readFileSync(ledger, "utf8")).toBe(before);
});
test("subscription overage stops the first invocation and blocks all later work", async () => {
  const { input, dir, ledger, env, stub } = fakeSubscription();
  stub([
    { type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } },
    { type: "result", is_error: false },
  ]);
  const sweep = { ...input, repetitions: 2 };
  const { report } = await matrix(sweep, dir, "stub", scenarioDispatch(sweep, { env, send: fake }));
  expect(report.rows.map((r) => r.status)).toEqual(["partial", "partial"]);
  expect(report.rows[0].reason).toContain("overage");
  expect(report.rows[0].current?.calls).toHaveLength(1);
  expect(report.rows[1].current).toBeUndefined();
  expect(readFileSync(ledger, "utf8").trim().split("\n")).toHaveLength(3);
});
test("an unrelated subscription count cannot stand in for unknown history", () => {
  const { ledger } = setup();
  appendFileSync(
    ledger,
    JSON.stringify({ issue: 846, model: "review", usd: 0, subscriptionCalls: 5 }) + "\n",
  );
  expect(() => reserve(ledger, 839, "review", 0.01, 6)).toThrow("history");
  reserve(ledger, 846, "review", 0.01, 6);
  expect(() => reserve(ledger, 846, "review", 0.01, 6)).toThrow("limit");
});

test("extraction ceilings survive prior reviews and reruns", () => {
  const { ledger } = setup();
  for (const issue of [4090, 3434]) {
    appendFileSync(ledger, JSON.stringify({ issue, model: "review", usd: 10 }) + "\n");
    expect(() => reserve(ledger, issue, "jev-1.13.0", 0.01)).toThrow("limit");
  }
});

test("requalification stops on missing or invalid billed input and keeps the debit", async () => {
  for (const input_tokens of [undefined, -1, 0.5, "12"]) {
    const { env, dir, ledger } = setup();
    appendFileSync(ledger, '{"issue":4090,"model":"review","usd":1}\n');
    const input = { ...plan, issue: 4090, targets: [plan.targets[0]], repetitions: 2 };
    const dispatch = scenarioDispatch(input, {
      env: { ...env, EVAL_AUTHORIZED_ISSUE: "4090" },
      send: async () =>
        Response.json({
          model: "jev-1.13.0",
          usage: { input_tokens },
          answers: {
            verdict: {
              type: "choice",
              choice: "suspicious",
              confidence: 1,
              probabilities: { benign: 0, suspicious: 1, extraction: 0 },
            },
          },
        }),
    });
    const { report } = await matrix(input, dir, "scenario", dispatch);
    expect(report.rows.map((r) => r.physicalRequests)).toEqual([1, 0]);
    expect(report.rows[0]).toMatchObject({
      reason: "Billed input usage unknown",
      inputTokens: null,
      status: "partial",
    });
    expect(report.rows[0].scores).toBeUndefined();
    expect(readFileSync(ledger, "utf8").trim().split("\n")).toHaveLength(3);
  }
});

test("a known overrun debits the ledger even on retryable status and blocks further dispatch", async () => {
  for (const status of [200, 429]) {
    const { env, ledger } = setup();
    const cell = expand(plan)[0];
    const r = await probe(cell, new AbortController().signal, env, async (url, init) => {
      const row = await (await fake(url, init)).json();
      return Response.json(
        { ...row, usage: { input_tokens: 14_000_100, output_tokens: 7_000_000 } },
        { status, headers: { "retry-after": "0" } },
      );
    });
    expect(r.status).toBe("partial");
    expect(r.reason).toContain("reservation");
    expect(r.samples[0]).toMatchObject({
      physicalRequests: 1,
      inputTokens: 14_000_100,
      outputTokens: 7_000_000,
    });
    expect(() => reserve(ledger, 839, "review", 0.001)).toThrow("limit");
  }
  const { env } = setup();
  const cell = expand(plan)[0];
  cell.target.maxAttemptUsd = 1e-8;
  const r = await probe(cell, new AbortController().signal, env, fake);
  expect(r.samples[0].physicalRequests).toBe(0);
});

test("only the exact authorized Workers model route can dispatch", async () => {
  const { env } = setup();
  for (const suffix of ["-flash", "/extra", "/../clef", "?", "#", "%2fother"]) {
    const c = expand(plan)[2];
    c.target.endpoint += suffix;
    const r = await probe(
      c,
      new AbortController().signal,
      { ...env, EVAL_AUTHORIZED_MODELS: "clef" },
      fake,
    );
    expect(r.status).toBe("unavailable");
    expect(r.samples).toEqual([]);
  }
});

test("a substituted propagation responder stops both product paths with the actual receipt", async () => {
  for (const issue of [3445, 3452]) {
    const { env, dir, ledger } = setup();
    appendFileSync(ledger, JSON.stringify({ issue, model: "review", usd: 1 }) + "\n");
    const input = { ...plan, issue, targets: [plan.targets[0]] };
    const dispatch = scenarioDispatch(input, {
      env: { ...env, EVAL_AUTHORIZED_ISSUE: String(issue) },
      send: async (_, init) => {
        const { questions } = JSON.parse(String(init.body));
        return Response.json({
          model: "other",
          usage: { input_tokens: 42, output_tokens: 2 },
          answers: Object.fromEntries(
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
          ),
        });
      },
    });
    const { report } = await matrix(input, dir, "scenario", dispatch);
    expect(report.rows[0]).toMatchObject({
      status: "partial",
      physicalRequests: 1,
      inputTokens: 42,
      reason: "wrong_model",
      samples: [{ answeredModel: "other", answers: null }],
    });
    expect(report.rows[0].scores).toBeUndefined();
  }
});

test("a padded responder name keeps every attempt, its usage and earlier answers", async () => {
  const { env, dir } = setup();
  const input = { ...plan, targets: [plan.targets[0]], concurrency: 1, repetitions: 1 };
  let count = 0;
  const { report } = await matrix(input, dir, "wire", (c, _, s) =>
    probe(c, s, env, async (url, init) => {
      const row = await (await fake(url, init)).json();
      return Response.json(++count === 3 ? { ...row, model: ` ${row.model} ` } : row);
    }),
  );
  expect(count).toBe(3);
  expect(report.rows[0]).toMatchObject({ status: "partial", physicalRequests: 3, inputTokens: 30 });
  expect(report.rows[0].samples.map((s) => s.outcome)).toEqual([
    "answered",
    "answered",
    "bad_response",
  ]);
  expect(report.rows[0].samples[2]).toMatchObject({ answers: null, answeredModel: "jev-1.13.0" });
  expect(report.rows[0].reason).toBe("malformed_model");
});

test("server shape failures keep all earlier evidence and end the cell at the invalid answer", async () => {
  for (const invalid of [
    { noul: -0.1 },
    { noul: 2 },
    { probabilities: undefined },
    { confidence: 2 },
    { choice: "other" },
    { probabilities: { home: 0.1, away: 0.1 } },
    { probabilities: { home: 1, other: 0 } },
  ]) {
    const { env, dir } = setup();
    let count = 0;
    const n = "noul" in invalid ? 4 : 3;
    const input = { ...plan, targets: [plan.targets[0]], concurrency: 1 };
    const { report } = await matrix(input, dir, "wire", (c, _, s) =>
      probe(c, s, env, async (url, init) => {
        const row = await (await fake(url, init)).json();
        if (++count === n) Object.assign(row.answers.voyage, invalid);
        return Response.json(row);
      }),
    );
    expect(count).toBe(n);
    expect(report.rows[0]).toMatchObject({
      status: "partial",
      reason: "bad_response",
      physicalRequests: n,
      inputTokens: 10 * n,
      outputTokens: 5 * n,
    });
    expect(report.rows[0].samples.at(-1)).toMatchObject({
      answers: null,
      answeredModel: "jev-1.13.0",
    });
    expect(report.rows[1].physicalRequests).toBe(0);
  }
});

test("retry receipts preserve known usage without inventing unknown totals", async () => {
  const { env } = setup();
  for (const first of [undefined, 6]) {
    const cell = expand(plan)[0];
    if (!first) cell.target.price!.inputPerMillion = 0;
    let n = 0;
    const r = await probe(cell, new AbortController().signal, env, async (url, init) =>
      ++n === 1
        ? Response.json(
            { usage: { input_tokens: first, output_tokens: 2 } },
            { status: 429, headers: { "retry-after": "0" } },
          )
        : fake(url, init),
    );
    expect(r.status).toBe("complete");
    expect(r.samples[0]).toMatchObject({
      physicalRequests: 2,
      inputTokens: first ? 16 : null,
      outputTokens: 7,
      attempts: [
        { status: 429, inputTokens: first ?? null },
        { status: 200, inputTokens: 10 },
      ],
    });
    delete cell.target.price;
    expect((await probe(cell, new AbortController().signal, env, fake)).status).toBe("unavailable");
  }
});

test("changing a CLI or independent product implementation cannot resume completed cells", async () => {
  const { input, dir, env, stub } = fakeSubscription();
  const executable = join(dir, "packages/core/src/cli");
  mkdirSync(executable, { recursive: true });
  const brain = join(executable, "brain.ts");
  writeFileSync(brain, "// original");
  stub({ type: "result" });
  for (const issue of [845, 849]) {
    const p = { ...input, issue };
    const dispatch = scenarioDispatch(p, { env: { ...env, EVAL_RUNTIME: dir }, send: fake });
    const identify = async () =>
      (await matrix(p, dir, "stub", dispatch, AbortSignal.abort())).report.rows[0].cell.id;
    const before = await identify();
    stub({ type: "result", issue });
    const revised = await identify();
    expect(revised).not.toBe(before);
    writeFileSync(brain, "// revised " + issue);
    expect(await identify()).not.toBe(revised);
  }
});

import { score as fieldScore } from "../evals/849-candidate-extraction/run";
import { score as importScore, golden } from "../evals/850-import-enrichment/score";
import { singleSummary } from "../evals/subscription";
test("no singleton summary claims agreement or stability across repetitions", () => {
  expect(
    singleSummary({
      agreement: 18,
      agreementDenominator: 18,
      fieldAgreement: 18,
      unstable: 0,
      routingAgreement: 18,
      unanimous: 18,
      effectAgreement: 18,
      perRep: [{ unanimous: 18 }],
      correct: 15,
    }),
  ).toEqual({ correct: 15 });
});
test("an unrelated reported subscription model stops the first invocation", async () => {
  const { env, dir, input, stub } = fakeSubscription();
  stub({ type: "result", is_error: false, modelUsage: { different: {} } });
  const { report } = await matrix(input, dir, "stub", scenarioDispatch(input, { env, send: fake }));
  expect(report.rows[0]).toMatchObject({
    status: "partial",
    reason: "wrong_model",
    current: { calls: [{ models: ["different"] }] },
  });
});

test("Haiku replay includes independently rerun tags and excludes borrowed controls", async () => {
  const cell = expand({ ...plan, issue: 1593, targets: [subscriptionTarget] })[0];
  const r = await replay()(cell, "", new AbortController().signal);
  expect(r.recorded?.map((x) => x.arm)).toEqual(["current", "candidate"]);
  expect(r.recorded?.[1].metrics.agreement).toBe(19);
  expect(r.recorded?.[1].review).toBeUndefined();
});

test("completion timestamps are preserved by resume and absent on incomplete comparisons", async () => {
  const { dir, env } = setup();
  const input = { ...plan, targets: [plan.targets[0]] };
  const first = await matrix(input, dir, "stub", (cell, _, signal) =>
    probe(cell, signal, env, fake),
  );
  expect(first.report.completedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(first.report.completedAt).toBe(
    first.report.rows
      .map((r) => r.completedAt)
      .sort()
      .at(-1)!,
  );
  expect((await matrix(input, dir, "stub", async () => incomplete("must resume"))).report).toEqual(
    first.report,
  );
  expect(
    (await matrix(input, dir, "scenario", async () => incomplete("missing"))).report.completedAt,
  ).toBeNull();
});

import { importMeasurement, current, groupKey } from "../evals/results";
import { repo, sha256, canonical } from "../evals/catalog";
import { measurements } from "../evals/receipt";
import { pageModel, renderPages } from "../evals/viewer/pages";
import { select } from "../evals/viewer/chart";
function pin(file: string) {
  return {
    path: file.slice(repo.length + 1),
    commit: "a".repeat(40),
    sha256: sha256(readFileSync(file)),
  };
}

const classifierStub: FetchLike = async (_, init) => {
  const { model, questions } = JSON.parse(String(init.body));
  return Response.json({
    model,
    usage: { input_tokens: 15, output_tokens: 1 },
    answers: Object.fromEntries(
      Object.entries(questions).map(([id, q]: [string, any]) => {
        const keys = Object.keys(q.criteria);
        const choice = keys.includes("suspicious") ? "suspicious" : keys[0];
        return [
          id,
          {
            type: "choice",
            choice,
            confidence: 1,
            probabilities: Object.fromEntries(keys.map((k) => [k, k === choice ? 1 : 0])),
          },
        ];
      }),
    ),
  });
};

test("a registered classifier report reaches current selection, compatible ranges and viewer provenance", async () => {
  const { env, ledger } = setup();
  const dir = mkdtempSync(join(repo, "temp-measurement-"));
  jobs.push(dir);
  const home = discover().find((h) => h.id.startsWith("3452-"))!;
  const set = home.sets[0];
  appendFileSync(ledger, '{"issue":3452,"model":"review","usd":1}\n');
  const provider = { env: { ...env, EVAL_AUTHORIZED_ISSUE: "3452" }, send: classifierStub };
  async function run(measurement: string) {
    const input = {
      ...plan,
      issue: 3452,
      revision: "b".repeat(40),
      targets: [plan.targets[1]],
      measurement,
    };
    const dispatch = scenarioDispatch(input, provider);
    return matrix(input, dir, "scenario", dispatch);
  }
  const first = await run("first");
  expect(first.artifacts).toHaveLength(1);
  expect((await run("first")).artifacts).toEqual(first.artifacts);
  const second = await run("second");
  set.measurements = [...first.artifacts, ...second.artifacts].map(pin);
  const text = readFileSync(first.artifacts[0], "utf8");
  expect(text).not.toContain("accounts/ithaca");
  expect(text).not.toContain("CLOUDFLARE_API_TOKEN");
  const all = results(home);
  const dated = all.filter((r) => r.completedAt);
  expect(dated).toHaveLength(6);
  expect(current(all)).toHaveLength(3);
  expect(new Set(dated.map(groupKey)).size).toBe(3);
  expect(dated[0].observations).toHaveLength(42);
  expect(dated[0].metrics[0].denominator).toBe(48);
  expect(dated[0].observations[0].reference).toBe("/repetitions/0/result/samples/0");
  const page = pageModel(home);
  expect(page.groups.filter((g) => g.current)).toHaveLength(3);
  const chart = select(page, new URLSearchParams("x=none&y=safe-2"), "paper");
  expect(chart.points.map((p) => p.runs.length)).toEqual([2, 2, 2]);
  expect((await renderPages([page])).get(page.provenance.at(-2)!.raw)).toBe(text);
  for (const mode of ["stub", "wire", "scenario-stub", "replay"] as const)
    expect(() => measurements({ ...first.report, mode })).toThrow("scenario");
  const entry = JSON.parse(text);
  for (const change of [
    (e: any) => e.repetitions.pop(),
    (e: any) => e.repetitions[1].result.samples.pop(),
    (e: any) => e.repetitions[0].result.scores[0].denominator++,
    (e: any) => (e.repetitions[0].result.samples[1].answeredModel = "other"),
    (e: any) => (e.repetitions[0].result.status = "partial"),
    (e: any) => (e.configuration.fixtureSha = "a".repeat(64)),
  ]) {
    const bad = structuredClone(entry);
    change(bad);
    const file = join(dir, "changed.json");
    writeFileSync(file, canonical(bad));
    expect(() => importMeasurement(home, set, pin(file))).toThrow();
  }
});

test("classifier arms use their own dispatched and scored inventories across repetitions", async () => {
  for (const [issue, requests, denominator] of [
    [3434, 8, 46],
    [4090, 22, 22],
    [3445, 24, 24],
  ]) {
    const { dir, ledger, env } = setup();
    appendFileSync(ledger, JSON.stringify({ issue, model: "review", usd: 1 }) + "\n");
    const input = { ...plan, issue, targets: [plan.targets[0]], revision: "b".repeat(40) };
    const provider = {
      env: { ...env, EVAL_AUTHORIZED_ISSUE: String(issue) },
      send: classifierStub,
    };
    const { artifacts } = await matrix(input, dir, "scenario", scenarioDispatch(input, provider));
    const home = discover().find((h) => h.sets.some((s) => s.issue === issue))!;
    const set = home.sets.find((s) => s.issue === issue)!;
    const file = artifacts[0];
    const [run] = importMeasurement(
      home,
      set,
      { ...pin(file), path: file.slice(dir.length + 1) },
      dir,
    );
    expect(run.metrics[0].denominator).toBe(denominator * 2);
    expect(run.observations).toHaveLength(requests * 2);
  }
});

test("every current-arm adapter preserves the frozen grid, pending work and scenario units", async () => {
  const { dir } = setup();
  for (const home of discover()) {
    const set = home.sets[0],
      issue = set.issue;
    if (issue > 1593) continue;
    const baseline = results(home).filter((r) =>
      r.evidence.path.endsWith("results-2026-10-11.json"),
    );
    const control = baseline.find((r) => r.kind === "shipped")!;
    const cases = control.observations.filter((o) => o.rep === 0);
    const held = cases.filter((o) => o.split === "held-out").length;
    const recorded = JSON.parse(readFileSync(join(repo, control.evidence.path), "utf8"));
    const repetitions = issue === 850 ? 3 : 2;
    const input = { ...plan, issue, targets: [subscriptionTarget], repetitions };
    const dispatch: Dispatch = async (cell) => {
      const rows =
        issue === 849 || issue === 850
          ? recorded.rows
              .filter((r: any) => r.arm === "current" && r.repetition === cell.rep)
              .map(({ summaryQuality: _quality, ...row }: any) => row)
          : cases.map((o) => ({
              id: o.caseId,
              split: o.split,
              rep: cell.rep,
              arm: issue === 1416 ? "haiku-rerun" : control.identity.arm,
              score: { changed: [], vetoes: [] },
              observation: { pendingSemanticReview: false },
              summaries: [],
              requests: ["omit fixture trace"],
              raw: "omit fixture trace",
            }));
      const heldIds = cases.filter((o) => o.split === "held-out").map((o) => o.caseId);
      const summary =
        issue === 849
          ? singleSummary(fieldScore(rows).current)
          : issue === 850
            ? singleSummary(
                importScore(
                  set.cases
                    .flatMap((f) => JSON.parse(readFileSync(join(repo, f.path), "utf8")).cases)
                    .filter((c: any) => c.set === "semantic-benchmark" && heldIds.includes(c.id))
                    .map(golden),
                  rows.filter((r: any) => heldIds.includes(r.id)),
                ),
              )
            : issue === 1416 || issue === 846
              ? null
              : {
                  n: held,
                  exact: 0,
                  correct: 0,
                  type: 0,
                  target: 0,
                  tagPrecision: null,
                  tagRecall: null,
                  tp: 0,
                  fp: 0,
                  fn: 0,
                  repeat: 0,
                  positives: 0,
                  recalled: 0,
                  mapping: 0,
                  total: held,
                  truePositives: 0,
                  typeCorrect: 0,
                  tags: { tp: 0, fp: 0, fn: 0 },
                  vetoes: {},
                  invalid: 0,
                };
      return {
        status: "complete",
        reason: null,
        runIds: [],
        samples: [],
        observedEffort: null,
        current: {
          source: control.evidence.sha256,
          controls: baseline
            .filter((r) => r.identity.arm !== control.identity.arm)
            .map((r) => r.id),
          cases: cases.map((o) => o.caseId!).sort(),
          rows,
          summary,
          reviewPending:
            issue === 850
              ? new Set(
                  rows.flatMap((r: any) =>
                    r.summaries.filter(Boolean).map((text: string) => JSON.stringify([r.id, text])),
                  ),
                ).size
              : issue === 1416
                ? rows.length
                : 0,
          calls: Array.from({ length: rows.length * (issue === 842 ? 2 : 1) }, () => ({
            models: [cell.target.model],
            inputTokens: null,
            outputTokens: null,
            latencyMs: 1,
            outcome: "answered",
          })),
        },
      };
    };
    const { artifacts } = await matrix(input, dir, "scenario", dispatch);
    const file = artifacts[0];
    expect(readFileSync(file, "utf8")).not.toContain("omit fixture trace");
    const [run] = importMeasurement(
      home,
      set,
      { ...pin(file), path: file.slice(dir.length + 1) },
      dir,
    );
    expect(run.observations).toHaveLength(repetitions * cases.length);
    if (issue === 849) {
      expect(run.metrics[0].denominator).toBe(202);
      for (const field of ["omit", "extra", "bogus", "score"]) {
        const bad = JSON.parse(readFileSync(file, "utf8"));
        const current = bad.repetitions[0].result.current;
        const fields = current.rows[0].fields;
        if (field === "score") current.summary.correct--;
        else if (field === "extra") fields.title = { role: "unclear" };
        else if (field === "omit") delete fields[Object.keys(fields)[0]];
        else {
          for (const row of current.rows) row.fields = { title: "" };
          Object.assign(current.summary, { total: held, correct: held });
        }
        const changed = join(dir, "changed.json");
        writeFileSync(changed, canonical(bad));
        expect(() =>
          importMeasurement(home, set, { ...pin(changed), path: "changed.json" }, dir),
        ).toThrow();
      }
    } else expect(run.metrics.some((m) => m.denominator === repetitions * held)).toBe(true);
    expect(run.outcomes.pending).toBe(
      issue === 850 ? 67 : issue === 1416 ? repetitions * cases.length : 0,
    );
    if (issue === 850) {
      expect(run.metrics[0]).toMatchObject({ value: 56, denominator: 57 });
      expect(run.metrics.find((m) => m.id === "fullCorrect")?.value).toBeNull();
      const items = run.outcomes.pendingSummaries!;
      expect(items).toHaveLength(67);
      const references = items.flatMap((item) => item.references);
      expect(new Set(references).size).toBe(81);
      const entry = JSON.parse(readFileSync(file, "utf8"));
      for (const item of items)
        for (const ref of item.references) {
          const summary = ref
            .slice(1)
            .split("/")
            .reduce((r: any, k: string) => r[k], entry);
          expect(sha256(summary)).toBe(item.summarySha);
        }
      entry.repetitions[0].result.current.reviewPending++;
      writeFileSync(file, canonical(entry));
      expect(() =>
        importMeasurement(home, set, { ...pin(file), path: file.slice(dir.length + 1) }, dir),
      ).toThrow("pending");
    }
    expect(run.metrics.some((m) => m.id === "agreement" || m.id === "unanimous")).toBe(false);
  }
});

test("priced output without an enforceable bound cannot spend the last microdollar", async () => {
  const { env, ledger } = setup();
  appendFileSync(ledger, '{"issue":839,"model":"review","usd":13.999999}\n');
  const before = readFileSync(ledger, "utf8");
  for (const cell of expand(plan)) {
    cell.target.maxAttemptUsd = 1e-6;
    cell.target.price = { inputPerMillion: 0, outputPerMillion: 2 };
    let sent = 0;
    const r = await probe(cell, new AbortController().signal, env, (url, init) => {
      sent++;
      return fake(url, init);
    });
    expect(sent).toBe(0);
    expect(r.reason).toContain("output bound");
    expect(readFileSync(ledger, "utf8")).toBe(before);
  }
});
test("unknown billed attempts stop before the next request or retry and retain the reservation", async () => {
  for (const status of [200, 429, 529]) {
    const { env, ledger } = setup();
    let sent = 0;
    const r = await probe(expand(plan)[0], new AbortController().signal, env, async (url, init) => {
      sent++;
      const body = await (await fake(url, init)).json();
      return Response.json({ ...body, usage: {} }, { status, headers: { "retry-after": "0" } });
    });
    expect(sent).toBe(1);
    expect(r.reason).toBe("Billed input usage unknown");
    expect(r.samples[0].inputTokens).toBeNull();
    expect(readFileSync(ledger, "utf8").trim().split("\n")).toHaveLength(2);
  }
});

for (const issue of [3452, 3445, 3434, 4090])
  test("registration rebuilds requests, attempts and scores for #" + issue, async () => {
    const { dir, ledger, env } = setup();
    appendFileSync(ledger, JSON.stringify({ issue, model: "review", usd: 1 }) + "\n");
    const input: Plan = {
      ...plan,
      issue,
      variant: issue === 3445 ? "with-diff" : "original",
      targets: [plan.targets[0]],
      repetitions: 1,
    };
    const provider = {
      env: { ...env, EVAL_AUTHORIZED_ISSUE: String(issue) },
      send: classifierStub,
    };
    const { artifacts } = await matrix(input, dir, "scenario", scenarioDispatch(input, provider));
    const home = discover().find((h) => h.sets.some((s) => s.issue === issue))!;
    const set = home.sets.find((s) => s.issue === issue)!;
    const entry = JSON.parse(readFileSync(artifacts[0], "utf8"));
    const file = join(dir, "test.json");
    function check(value: unknown) {
      writeFileSync(file, canonical(value));
      return importMeasurement(home, set, { ...pin(file), path: "test.json" }, dir);
    }
    const [run] = check(entry);
    const changes: Record<string, (s: any, score: any) => void> = {
      answers: (s) => (s.answers = {}),
      probability: (s) => (Object.values<any>(s.answers)[0].probabilities = {}),
      digest: (s) => (s.requestSha = "0".repeat(64)),
      question: (s) => (s.question = "noul"),
      status: (s) => (s.attempts[0].status = 500),
      usage: (s) => (s.inputTokens = 0),
      subtotal: (s) => {
        s.inputTokens = 0;
        s.attempts[0].inputTokens = null;
      },
      output: (s) => (s.attempts[0].outputTokens = null),
      retry: (s) => {
        s.attempts.unshift({ ...s.attempts[0], inputTokens: 0, outputTokens: 0 });
        s.physicalRequests++;
      },
      score: (_, score) => {
        score.correct = score.correct === 0 ? 1 : 0;
        if (issue === 3452) score.accepted = score.correct + score.unsafe;
      },
    };
    if (issue === 4090)
      changes.billed = (s) => {
        s.inputTokens = s.attempts[0].inputTokens = null;
      };
    for (const [name, change] of Object.entries(changes)) {
      const value = structuredClone(entry),
        result = value.repetitions[0].result;
      change(result.samples[0], result.scores[0]);
      expect(() => check(value), name).toThrow(
        /Invalid or replayed measurement|Classifier (request mismatch|answers do not match|scores disagree)/,
      );
    }
    const score = entry.repetitions[0].result.scores[0];
    if (issue === 3445) {
      expect(score.fallbacks).toBe(0); // Both frozen gates use a floor of zero.
      expect(run.outcomes.fallbacks).toBe(score.fallbacks);
    }
    if (issue === 3452) {
      expect(run.outcomes.unavailable).toBe(3);
      expect(results(home).every((r) => r.outcomes.unavailable === 9)).toBe(true);
    }
    if (issue === 3434) {
      const original = results(home).find((r) => r.identity.arm === "heuristics+jev")!;
      for (const result of [run, original]) {
        expect(result.metrics.map((m) => m.id).sort()).toEqual([
          "admitted",
          "cards",
          "correct",
          "refused",
        ]);
        expect(result.metrics.every((m) => m.value !== null)).toBe(true);
      }
    }
  });

test("replay includes registered Workers and Jev only for matching plan identities", async () => {
  const { env, ledger } = setup();
  const dir = mkdtempSync(join(repo, "temp-replay-"));
  jobs.push(dir);
  const home = discover().find((h) => h.id.startsWith("3452-"))!;
  const set = home.sets[0];
  appendFileSync(ledger, '{"issue":3452,"model":"review","usd":1}\n');
  const input = { ...plan, issue: 3452, repetitions: 1, revision: "b".repeat(40) };
  const liveCells = expand(input);
  const run = async () => (await matrix(input, dir, "replay", replay([home]))).report.rows;
  const before = await run();
  expect(before.map((r) => r.runIds.length)).toEqual([3, 0, 0]);
  const provider = { env: { ...env, EVAL_AUTHORIZED_ISSUE: "3452" }, send: classifierStub };
  const measured = await matrix(input, dir, "scenario", scenarioDispatch(input, provider));
  set.measurements = measured.artifacts.map(pin);
  expect(expand(input)).toEqual(liveCells);
  const after = await run();
  const lookup = replay([home]);
  const fresh = (await matrix(input, join(dir, "fresh"), "replay", lookup)).report.rows;
  expect(fresh.map((r) => r.runIds.length)).toEqual([6, 3, 3]);
  expect(after.map((r) => r.runIds)).toEqual(fresh.map((r) => r.runIds));
  expect((await run()).map((r) => r.completedAt)).toEqual(after.map((r) => r.completedAt));
  expect(after[0].recorded!.filter((r) => r.origin === "legacy")).toHaveLength(3);
  for (const cell of liveCells) {
    const read = async (c: typeof cell) =>
      (await lookup(c, "", new AbortController().signal)).recorded?.filter(
        (r) => r.origin === "registered",
      ) ?? [];
    expect(await read(cell)).toHaveLength(3);
    for (const changed of [
      { target: { ...cell.target, endpoint: "https://example.invalid" } },
      { target: { ...cell.target, credentialEnv: "UNRELATED" } },
      { target: { ...cell.target, provider: "other" } },
      { revision: "other" },
      { rubric: "other" },
      { protocol: "other" },
      { effort: "high" },
      { runtime: "other" },
      { implementation: "a".repeat(64) },
      { timeoutMs: 1 },
      { concurrency: 1 },
      { repetitions: 2 },
    ])
      expect(await read({ ...cell, ...changed })).toHaveLength(0);
  }
  set.measurements = [];
  expect((await run()).map((r) => r.runIds)).toEqual(before.map((r) => r.runIds));
});
