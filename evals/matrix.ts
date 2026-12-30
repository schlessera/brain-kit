/** A cell is isolated by its full plan and repetition. Never resume from a partial response. */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { discover, repo, sha256 } from "./catalog";
import { canonical, results } from "./results";
import { probe, probeFixture } from "./wire";
import { subscriptions } from "./subscription";
import { scenarioDispatch } from "./scenario";

const positive = z.number().positive();
const label = z.string().trim().min(1);
const targetSchema = z.strictObject({
  provider: label,
  endpoint: z.url({ protocol: /^https$/ }),
  credentialEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  model: label,
  price: z
    .strictObject({
      inputPerMillion: z.number().nonnegative(),
      outputPerMillion: z.number().nonnegative(),
    })
    .optional(),
  maxAttemptUsd: positive.optional(),
});
const planSchema = z.strictObject({
  issue: positive.int(),
  variant: z.enum(["original", "with-diff"]).default("original"),
  targets: z.array(targetSchema).min(1),
  efforts: z
    .array(z.enum(["default", "low", "medium", "high", "xhigh", "max"]))
    .min(1)
    .default(["default"]),
  repetitions: positive.int(),
  concurrency: positive.int().max(32),
  measurement: label,
  protocol: label,
  rubric: label,
  revision: label,
  timeoutMs: positive.int().default(10000),
});
type Target = z.infer<typeof targetSchema>;
export type Plan = z.input<typeof planSchema>;
export interface Cell {
  id: string;
  issue: number;
  scenario: string;
  target: Target;
  effort: string;
  rep: number;
  variant: "original" | "with-diff";
  fixtureSha: string;
  configuration: string;
  measurement: string;
  protocol: string;
  rubric: string;
  revision: string;
  runtime: string;
  implementation: string;
  concurrency: number;
  repetitions: number;
  timeoutMs: number;
}
export function expand(input: Plan, external: string | null = null) {
  const plan = planSchema.parse(input);
  const home = discover().find((s) => s.sets.some((set) => set.issue === plan.issue));
  if (!home) throw Error("Unknown eval case set #" + plan.issue);
  const set = home.sets.find((s) => s.issue === plan.issue)!;
  if (plan.variant === "with-diff" && plan.issue !== 3445)
    throw Error("No with-diff variant for this scenario");
  const fixtureSha = sha256(canonical(set.cases));
  const sources = [
    "evals/matrix.ts",
    "evals/catalog.ts",
    "bun.lock",
    "package.json",
    "evals/results.ts",
    "evals/judge.ts",
    "evals/wire.ts",
    "evals/scenario.ts",
    set.harness,
    "packages/core/src/lib/jev.ts",
    "packages/ui-server/src/classification/jev-client.ts",
    "packages/core/src/lib/propagation-policy.ts",
    "evals/3445-propagation-triage/score.ts",
    "evals/3445-propagation-triage/changes.ts",
  ];
  if ([3434, 4090].includes(plan.issue)) {
    const corpus = "packages/core/fixtures/corpus/";
    sources.push(
      "evals/extraction.ts",
      "packages/ui-server/src/governance/extraction-classifier.ts",
      "packages/ui-server/src/governance/extraction-judge.ts",
      "packages/common/src/governance-policy.ts",
      ...["run", "requalify", "classify", "signals", "request", "score"].map(
        (name) => "evals/3434-extraction-classifier/" + name + ".ts",
      ),
      ...Array.from(new Bun.Glob("**/*.md").scanSync({ cwd: join(repo, corpus) }))
        .sort()
        .map((path) => corpus + path),
    );
  }
  if (subscriptions.includes(plan.issue)) {
    sources.push(
      "evals/current.ts",
      ...Array.from(new Bun.Glob("packages/*/package.json").scanSync({ cwd: repo })).sort(),
      ...Array.from(
        new Bun.Glob("packages/{common,core,module-*}/src/**/*.{ts,js,json}").scanSync({
          cwd: repo,
        }),
      ).sort(),
      "evals/subscription.ts",
      ...Array.from(new Bun.Glob("evals/" + home.id + "/*.ts").scanSync({ cwd: repo })).sort(),
      ...Array.from(
        new Bun.Glob("packages/{core,module-jobs,module-speaking}/skills/**/*.md").scanSync({
          cwd: repo,
        }),
      ).sort(),
    );
  }
  const code = sources.map((p) => [p, sha256(readFileSync(join(repo, p)))]);

  const implementation = sha256(
    canonical({
      code,
      external,
      evidence: set.records.map((r) => [r.sha256, r.review?.sha256 ?? null]),
    }),
  );
  const cells: Cell[] = [];
  for (const target of plan.targets)
    for (const effort of plan.efforts) {
      const details = {
        scenario: home.id,
        issue: plan.issue,
        target,
        effort,
        variant: plan.variant,
        fixtureSha,
        measurement: plan.measurement,
        protocol: plan.protocol,
        rubric: plan.rubric,
        revision: plan.revision,
        runtime: Bun.version + "+" + Bun.revision,
        implementation,
        concurrency: plan.concurrency,
        repetitions: plan.repetitions,
        timeoutMs: plan.timeoutMs,
      };
      const configuration = sha256(canonical(details));
      for (let rep = 0; rep < plan.repetitions; rep++)
        cells.push({ ...details, configuration, rep, id: sha256(configuration + "/" + rep) });
    }
  if (new Set(cells.map((c) => c.id)).size !== cells.length) throw Error("Duplicate matrix cell");
  return cells;
}

const charge = z.object({
  issue: positive.int(),
  model: label,
  usd: z.number().nonnegative(),
  subscriptionCalls: z.number().int().nonnegative().optional(),
});
/** Carry forward every previous issue, rerun and review. A reservation survives crashes. */
export function reserve(
  ledger: string,
  issue: number,
  model: string,
  usd: number,
  subscriptionLimit?: number,
) {
  positive.parse(usd);
  const entry = charge.parse({
    issue,
    model,
    usd,
    ...(subscriptionLimit === undefined ? {} : { subscriptionCalls: 1 }),
  });
  ledgerWrite(ledger, entry, () => {
    const history = readFileSync(ledger, "utf8");
    if (!history.trim() || !history.endsWith("\n")) throw Error("Unverified allowance");
    const entries = history
      .trimEnd()
      .split("\n")
      .map((line) => charge.parse(JSON.parse(line)));
    const total = entries.reduce((n, r) => n + r.usd, 0);
    const used = entries.filter((r) => r.issue === issue).reduce((n, r) => n + r.usd, 0);
    if (!entries.some((r) => r.issue === issue)) throw Error("Missing issue allowance history");
    const ceiling = issue === 4090 || issue === 3434 ? 10 : 15;
    if (total + usd > 150 || used + usd > ceiling) throw Error("Cumulative usage limit");
    if (subscriptionLimit !== undefined) {
      positive.int().parse(subscriptionLimit);
      if (
        !entries.some((r) => r.issue === issue && r.subscriptionCalls !== undefined) ||
        entries.reduce((n, r) => n + (r.subscriptionCalls ?? 0), 0) >= subscriptionLimit
      )
        throw Error("Subscription history missing or usage limit reached");
    }
  });
  // A known excess is a debt, even if it takes the ledger beyond a ceiling.
  // Never refund a reservation on incomplete usage.
  return (knownUsd: number) => {
    if (knownUsd <= usd) return;
    ledgerWrite(ledger, charge.parse({ issue, model, usd: knownUsd - usd }));
    throw Error("Charge exceeded reservation");
  };
}
function ledgerWrite(ledger: string, entry: z.infer<typeof charge>, admit?: () => void) {
  const lock = ledger + ".lock";
  mkdirSync(lock);
  try {
    admit?.();
    appendFileSync(ledger, canonical(entry) + "\n", { flush: true });
  } finally {
    rmSync(lock, { recursive: true });
  }
}

const nullableCount = z.number().int().nonnegative().nullable();
const unit = z.number().min(0).max(1);
export const answerMap = z.record(
  label,
  z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("choice"),
      choice: label,
      confidence: unit,
      probabilities: z.record(label, unit),
    }),
    z.strictObject({ type: z.literal("noul"), noul: unit }),
  ]),
);
const sample = z.strictObject({
  client: z.enum(["core", "server"]),
  question: z.enum(["choice", "noul", "bundle"]),
  caseId: label,
  requestSha: z.string().regex(/^[a-f0-9]{64}$/),
  answers: answerMap.nullable(),
  attempts: z.array(
    z.strictObject({
      inputTokens: nullableCount,
      outputTokens: nullableCount,
      answeredModel: label.nullable(),
      status: nullableCount,
    }),
  ),
  outcome: label,
  answeredModel: label.nullable(),
  physicalRequests: z.number().int().nonnegative(),
  inputTokens: nullableCount,
  outputTokens: nullableCount,
  latencyMs: z.number().nonnegative(),
});
export type Sample = z.infer<typeof sample>;
const receipt = z.strictObject({
  samples: z.array(sample),
  current: z
    .strictObject({
      source: label,
      controls: z.array(label).min(1),
      cases: z.array(label).min(1),
      calls: z.array(
        z.strictObject({
          models: z.array(label),
          inputTokens: nullableCount,
          outputTokens: nullableCount,
          latencyMs: z.number().nonnegative(),
          outcome: label,
        }),
      ),
      rows: z.array(z.record(z.string(), z.any())),
      summary: z.record(z.string(), z.unknown()).nullable(),
      reviewPending: nullableCount,
    })
    .optional(),
  scores: z
    .array(
      z.strictObject({
        name: label,
        denominator: z.number().int().positive(),
        correct: nullableCount,
        accepted: nullableCount,
        unsafe: nullableCount,
        unavailable: nullableCount,
      }),
    )
    .optional(),
  recorded: z
    .array(
      z.strictObject({
        runId: label,
        arm: label,
        source: label,
        review: label.optional(),
        caseSet: label,
        rep: z.number().int().nonnegative(),
        references: z.array(label),
        metrics: z.record(label, z.number().nullable()),
        pending: nullableCount,
      }),
    )
    .optional(),
  observedEffort: label.nullable(),
  reason: label.nullable(),
  runIds: z.array(label),
  status: z.enum(["complete", "partial", "unavailable"]),
});
export type Receipt = z.infer<typeof receipt>;
export function incomplete(reason: string, status: "partial" | "unavailable" = "partial"): Receipt {
  return { status, reason, samples: [], observedEffort: null, runIds: [] };
}
function summarize(cell: Cell, r: Receipt) {
  const physicalRequests = r.samples.reduce((n, s) => n + s.physicalRequests, 0);
  const retries = r.samples.reduce((n, s) => n + Math.max(s.physicalRequests - 1, 0), 0);
  const calls = r.current?.calls ?? r.samples;
  const latency = calls.map((s) => s.latencyMs).sort((a, b) => a - b);
  function sum(key: "inputTokens" | "outputTokens") {
    return calls.length && calls.every((s) => s[key] !== null)
      ? calls.reduce((n, s) => n + s[key]!, 0)
      : null;
  }
  const inputTokens = sum("inputTokens"),
    outputTokens = sum("outputTokens"),
    price = cell.target.price;
  const costPer1000 =
    price && inputTokens !== null && outputTokens !== null && physicalRequests
      ? (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) /
        1000 /
        physicalRequests
      : null;
  return {
    cell,
    ...r,
    physicalRequests: r.current ? null : physicalRequests,
    retries: r.current ? null : retries,
    inputTokens,
    outputTokens,
    costPer1000,
    p50Ms: latency[Math.ceil(latency.length * 0.5) - 1] ?? null,
    p95Ms: latency[Math.ceil(latency.length * 0.95) - 1] ?? null,
  };
}
export type Dispatch = {
  (cell: Cell, dir: string, signal: AbortSignal): Promise<Receipt>;
  dependencies?: () => string;
};
function validateReceipt(value: unknown) {
  const r = receipt.parse(value);
  if (
    r.status === "complete" &&
    (r.reason !== null ||
      (!r.samples.length && !r.runIds.length && !r.current) ||
      (r.current &&
        (!r.current.calls.length ||
          r.current.rows.length !== r.current.cases.length ||
          r.current.calls.some((call) => call.outcome !== "answered"))) ||
      r.samples.some((s) => s.outcome !== "answered" || !s.physicalRequests))
  )
    throw Error("Invalid completion");
  return r;
}
export async function matrix(
  input: Plan,
  dir: string,
  mode: "replay" | "stub" | "wire" | "scenario" | "scenario-stub",
  dispatch: Dispatch,
  signal = new AbortController().signal,
) {
  const dependencies = dispatch.dependencies?.();
  const cells = expand(input, dependencies);
  const halted = new AbortController();
  const active = AbortSignal.any([signal, halted.signal]);
  if (mode === "wire")
    for (const cell of cells) {
      cell.fixtureSha = sha256(canonical(probeFixture));
      cell.configuration = sha256(canonical([cell.configuration, cell.fixtureSha]));
      cell.id = sha256(cell.configuration + "/" + cell.rep);
    }
  mkdirSync(dir, { recursive: true });
  const output = new Array<ReturnType<typeof summarize>>(cells.length);
  let next = 0,
    stop: string | null = null;
  async function worker() {
    while (next < cells.length) {
      const index = next++,
        cell = cells[index];
      const home = join(dir, mode + "-" + cell.id);
      mkdirSync(home, { recursive: true });
      const saved = join(home, "complete.json");
      if (dispatch.dependencies?.() !== dependencies) throw Error("Runtime changed during matrix");
      if (existsSync(saved)) {
        const row = JSON.parse(readFileSync(saved, "utf8"));
        const r = validateReceipt(row.result);
        if (
          row.id !== cell.id ||
          row.mode !== mode ||
          r.status !== "complete" ||
          row.sha256 !== sha256(canonical([cell, r, mode]))
        )
          throw Error("Resume identity mismatch");
        output[index] = summarize(cell, r);
        continue;
      }
      if (signal.aborted || stop) {
        output[index] = summarize(cell, incomplete(stop ?? "cancelled"));
        continue;
      }
      const scratch = mkdtempSync(join(home, "attempt-"));
      let result: Receipt;
      try {
        result = validateReceipt(await dispatch(cell, scratch, active));
        if (dispatch.dependencies?.() !== dependencies)
          result = { ...result, status: "partial", reason: "Runtime changed during dispatch" };
      } catch {
        result = incomplete("dispatch failed");
      }
      if (signal.aborted) result = { ...result, status: "partial", reason: "cancelled" };
      if (result.status === "partial") {
        stop ??= result.reason ?? "incomplete";
        halted.abort();
      }
      const stored = canonical({
        id: cell.id,
        mode,
        result,
        sha256: sha256(canonical([cell, result, mode])),
      });
      writeFileSync(join(scratch, "receipt.json"), stored, { flag: "wx" });
      if (result.status === "complete") writeFileSync(saved, stored, { flag: "wx" });
      output[index] = summarize(cell, result);
    }
  }
  const width =
    mode === "wire" ||
    mode === "scenario" ||
    (mode !== "replay" && cells.some((c) => c.target.provider === "claude"))
      ? 1
      : input.concurrency;
  await Promise.all(Array.from({ length: Math.min(cells.length, width) }, worker));
  const report = {
    schemaVersion: 1,
    mode,
    complete: output.every((row) => row.status === "complete"),
    rows: output,
  };
  const json = canonical(report);
  const file = join(dir, "report-" + sha256(json) + ".json");
  if (!existsSync(file)) writeFileSync(file, json, { flag: "wx" });
  else if (readFileSync(file, "utf8") !== json) throw Error("Conflicting report");
  return { file, report };
}

export function replay(): Dispatch {
  const all = discover().flatMap(results);
  return async (cell) => {
    if (cell.target.provider === "workers-ai")
      return incomplete("No recorded Workers AI arm", "unavailable");
    if (!(
      (cell.target.provider === "typesafe" && cell.target.model === "jev-1.13.0") ||
      (cell.target.provider === "claude" && cell.target.model.startsWith("claude-"))
    ))
      return incomplete("No matching recorded provider and model", "unavailable");
    const runs = all.filter(
      (r) =>
        r.identity.issue === cell.issue &&
        r.identity.caseSet === cell.fixtureSha &&
        r.identity.parameters.withDiff === (cell.variant === "with-diff") &&
        (r.identity.model === cell.target.model ||
          r.identity.parameters.tagModel === cell.target.model) &&
        r.identity.requestedEffort === (cell.effort === "default" ? null : cell.effort) &&
        r.kind !== "reused" &&
        r.status === "complete" &&
        r.identity.repetitions > cell.rep &&
        r.observations.some((o) => o.rep === cell.rep),
    );
    if (!runs.length) return incomplete("No matching recorded arm", "unavailable");
    return {
      status: "complete",
      observedEffort: null,
      reason: null,
      samples: [],
      runIds: runs.map((r) => r.id),
      recorded: runs.map((r) => ({
        runId: r.id,
        arm: r.identity.arm,
        source: r.evidence.sha256,
        ...(r.evidence.review ? { review: r.evidence.review.sha256 } : {}),
        caseSet: r.identity.caseSet,
        rep: cell.rep,
        references: r.observations.filter((o) => o.rep === cell.rep).map((o) => o.reference),
        metrics: Object.fromEntries(r.metrics.map((m) => [m.id, m.value])),
        pending: r.outcomes.pending,
      })),
    };
  };
}
if (import.meta.main) {
  const [flag, config, out, ...rest] = Bun.argv.slice(2);
  const modes = {
    "--replay": "replay",
    "--live-wire": "wire",
    "--live-scenario": "scenario",
    "--dry-run": "scenario-stub",
  } as const;
  if (!Object.hasOwn(modes, flag) || !config || !out || rest.length)
    throw Error(
      "Use --replay, --dry-run, --live-scenario or --live-wire followed by a plan JSON and external output directory",
    );
  const plan = planSchema.parse(await Bun.file(config).json());
  if (!relative(repo, realpathSync(out)).startsWith("../")) throw Error("Use external scratch");
  const abort = new AbortController();
  for (const event of ["SIGINT", "SIGTERM"] as const) process.on(event, () => abort.abort());
  const mode = modes[flag as keyof typeof modes];
  const dispatch: Dispatch =
    mode === "wire"
      ? (cell, _, signal) => probe(cell, signal, process.env, fetch)
      : mode === "replay"
        ? replay()
        : scenarioDispatch(
            plan,
            mode === "scenario-stub" ? null : { env: process.env, send: fetch },
          );
  const { file, report } = await matrix(plan, out, mode, dispatch, abort.signal);
  console.log(JSON.stringify({ file, complete: report.complete, rows: report.rows.length }));
}
