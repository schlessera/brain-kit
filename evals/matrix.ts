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
  external?: string;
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
    "evals/receipt.ts",
    "evals/exposure.ts",
    "evals/measurement.ts",
    "evals/catalog.ts",
    "bun.lock",
    "package.json",
    "evals/results.ts",
    "evals/judge.ts",
    "evals/wire.ts",
    "evals/scenario.ts",
    "evals/propagation.ts",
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
      "evals/extraction-score.ts",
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
      "evals/isolation.ts",
      "evals/subscription-score.ts",
      "evals/1593-routing-only-capture/route.ts",
      ...["843-canonical-conflicts", "844-tag-aliases"].map((id) => "evals/" + id + "/run.ts"),
      "evals/subscription.ts",
      ...Array.from(new Bun.Glob("evals/" + home.id + "/*.ts").scanSync({ cwd: repo })).sort(),
      ...Array.from(
        new Bun.Glob("packages/{core,module-jobs,module-speaking}/skills/**/*.md").scanSync({
          cwd: repo,
        }),
      ).sort(),
    );
  }
  if (plan.issue === 1569) {
    sources.push(
      "evals/838-lean.ts",
      "evals/838-live.ts",
      "evals/843-canonical-conflicts/run.ts",
      "evals/843-canonical-conflicts/score.ts",
    );
  }
  if (plan.issue === 1579) {
    sources.push(
      "evals/838-lean.ts",
      "evals/838-live.ts",
      "evals/845-opportunity-lifecycle/score.ts",
      "evals/1579-opportunity-lifecycle/score.ts",
    );
  }
  const code = sources.map((p) => [p, sha256(readFileSync(join(repo, p)))]);

  const implementation = sha256(
    canonical({
      code,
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
        ...(external ? { external } : {}),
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

import { validateReceipt, measurements, type Receipt } from "./receipt";
export { answerMap, type Receipt, type Sample } from "./receipt";
export function incomplete(reason: string, status: "partial" | "unavailable" = "partial"): Receipt {
  return { status, reason, samples: [], observedEffort: null, runIds: [] };
}
function summarize(cell: Cell, r: Receipt, completedAt: string | null = null) {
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
    completedAt,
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
  replayEvidence?: (issue: number) => string;
};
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
  if (mode === "wire" || mode === "replay")
    for (const cell of cells) {
      if (mode === "wire") cell.fixtureSha = sha256(canonical(probeFixture));
      const evidence = mode === "wire" ? cell.fixtureSha : dispatch.replayEvidence?.(cell.issue);
      cell.configuration = sha256(canonical([cell.configuration, evidence]));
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
          !z.iso.datetime().safeParse(row.completedAt).success ||
          row.sha256 !== sha256(canonical([cell, r, mode, row.completedAt]))
        )
          throw Error("Resume identity mismatch");
        output[index] = summarize(cell, r, row.completedAt);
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
      const completedAt = result.status === "complete" ? new Date().toISOString() : null;
      const stored = canonical({
        completedAt,
        id: cell.id,
        mode,
        result,
        sha256: sha256(canonical([cell, result, mode, completedAt])),
      });
      writeFileSync(join(scratch, "receipt.json"), stored, { flag: "wx" });
      if (result.status === "complete") writeFileSync(saved, stored, { flag: "wx" });
      output[index] = summarize(cell, result, completedAt);
    }
  }
  const width =
    mode === "wire" ||
    mode === "scenario" ||
    (mode !== "replay" && cells.some((c) => c.target.provider === "claude"))
      ? 1
      : input.concurrency;
  await Promise.all(Array.from({ length: Math.min(cells.length, width) }, worker));
  const complete = output.every((row) => row.status === "complete");
  const report = {
    schemaVersion: 2,
    mode,
    complete,
    completedAt: complete
      ? output
          .map((row) => row.completedAt!)
          .sort()
          .at(-1)!
      : null,
    rows: output,
  };
  const json = canonical(report);
  const file = join(dir, "report-" + sha256(json) + ".json");
  if (!existsSync(file)) writeFileSync(file, json, { flag: "wx" });
  else if (readFileSync(file, "utf8") !== json) throw Error("Conflicting report");
  const artifacts: string[] = [];
  if (mode === "scenario" && complete)
    for (const entry of measurements(report)) {
      const bytes = canonical(entry);
      const path = join(dir, "measurement-" + sha256(bytes) + ".json");
      if (!existsSync(path)) writeFileSync(path, bytes, { flag: "wx" });
      else if (readFileSync(path, "utf8") !== bytes) throw Error("Conflicting measurement");
      artifacts.push(path);
    }
  return { file, report, artifacts };
}

export function replay(catalog = discover()): Dispatch {
  // Freeze one verified snapshot for the whole replay. Registering evidence
  // must invalidate replay caches without changing any live cell identity.
  const all = catalog.flatMap(results);
  const pins = new Map(
    catalog.flatMap((h) =>
      h.sets.map((set) => [set.issue, sha256(canonical(set.measurements ?? []))] as const),
    ),
  );
  const dispatch: Dispatch = async (cell) => {
    const targetSha = sha256(canonical(cell.target));
    const runs = all.filter((r) => {
      const id = r.identity,
        p = id.parameters;
      if (
        id.scenario !== cell.scenario ||
        id.issue !== cell.issue ||
        id.caseSet !== cell.fixtureSha ||
        p.withDiff !== (cell.variant === "with-diff") ||
        id.requestedEffort !== (cell.effort === "default" ? null : cell.effort) ||
        r.kind === "reused" ||
        r.status !== "complete" ||
        id.repetitions <= cell.rep ||
        !r.observations.some((o) => o.rep === cell.rep)
      )
        return false;
      if (p.targetSha !== undefined)
        return (
          p.targetSha === targetSha &&
          p.provider === cell.target.provider &&
          id.model === cell.target.model &&
          id.protocol === cell.protocol &&
          id.rubric === cell.rubric &&
          id.revision === cell.revision &&
          id.runtime === cell.runtime &&
          p.implementation === cell.implementation &&
          (cell.external === undefined || p.external === cell.external) &&
          id.repetitions === cell.repetitions &&
          p.concurrency === cell.concurrency &&
          p.timeoutMs === cell.timeoutMs
        );
      // Original archives predate target fingerprints. Preserve their weaker
      // lookup as an explicitly labelled reference, including tag-only reruns.
      return (
        ((cell.target.provider === "typesafe" && cell.target.model === "jev-1.13.0") ||
          (cell.target.provider === "claude" && cell.target.model.startsWith("claude-"))) &&
        [id.model, p.tagModel, p.selectionModel].includes(cell.target.model)
      );
    });
    if (!runs.length) return incomplete("No matching recorded arm", "unavailable");
    return {
      status: "complete",
      observedEffort: null,
      reason: null,
      samples: [],
      runIds: runs.map((r) => r.id),
      recorded: runs.map((r) => ({
        runId: r.id,
        origin:
          r.identity.parameters.targetSha === undefined
            ? ("legacy" as const)
            : ("registered" as const),
        external:
          typeof r.identity.parameters.external === "string"
            ? r.identity.parameters.external
            : null,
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
  dispatch.replayEvidence = (issue) => pins.get(issue) ?? sha256("[]");
  return dispatch;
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
  const { file, report, artifacts } = await matrix(plan, out, mode, dispatch, abort.signal);
  console.log(
    JSON.stringify({ file, artifacts, complete: report.complete, rows: report.rows.length }),
  );
}
