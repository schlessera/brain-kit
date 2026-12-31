/** Internal v1. The source file and its JSON pointers retain the full observations. */
import { z } from "zod";
import {
  canonical,
  discover,
  repo,
  reviewPin,
  sha256,
  verifiedBytes,
  type Scenario,
} from "./catalog";
import { measurement } from "./receipt";
import { classifierArms, subscriptionArm } from "./measurement";
import { fieldResults } from "./subscription-score";
import { replayReview } from "./judge";

const text = z.string().min(1);
const count = z.number().int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const metric = z
  .strictObject({
    id: text,
    label: text,
    unit: text,
    denominator: count.nullable(),
    definition: text,
    preference: z.enum(["higher", "lower", "none"]),
    scale: z.enum(["linear", "log-allowed"]),
    role: z.enum(["headline", "secondary", "other"]),
    rationale: text,
    value: z.number().nullable(),
  })
  .refine(
    (m) =>
      m.value === null ||
      (m.value >= 0 &&
        (m.unit !== "fraction" || m.value <= 1) &&
        (m.unit !== "count" || m.denominator === null || m.value <= m.denominator)),
    "Invalid metric bounds",
  );
export type Metric = z.infer<typeof metric>;
const observation = z.strictObject({
  reference: text,
  caseId: text.nullable(),
  split: text.nullable(),
  rep: count.nullable(),
  invalid: z.boolean().nullable(),
  writes: count.nullable(),
  pending: z.boolean().nullable(),
  destructive: z.boolean().nullable(),
  reportedModels: z.array(text).optional(),
});
const identity = z.strictObject({
  scenario: text,
  issue: count,
  arm: text,
  caseSet: digest,
  split: text,
  protocol: text.nullable(),
  rubric: text.nullable(),
  source: commit.nullable(),
  runtime: text.nullable(),
  model: text.nullable(),
  answeredModel: text.nullable(),
  requestedEffort: text.nullable(),
  observedEffort: text.nullable(),
  parameters: z.record(text, z.union([text, z.number(), z.boolean(), z.null()])),
  repetitions: count.positive(),
  revision: text.nullable(),
});
const schema = z
  .strictObject({
    schemaVersion: z.literal(1),
    id: text,
    identity,
    kind: z.enum(["shipped", "comparison", "reused"]),
    mode: z.enum(["offline", "live", "unknown"]),
    completedAt: z.iso.datetime().nullable(),
    date: z.iso.date().nullable(),
    dateSource: z.enum(["record", "filename", "unknown"]),
    evidence: z.strictObject({
      path: text,
      commit,
      sha256: digest,
      bytes: count.positive(),
      review: reviewPin.optional(),
      // Model lists recorded for the whole file. They name no arm and no responder.
      observedModels: z.record(text, z.array(text)).optional(),
    }),
    status: z.enum(["complete", "partial", "invalid"]),
    stop: text.nullable(),
    metrics: z.array(metric).min(1),
    observations: z.array(observation),
    coverage: digest,
    outcomes: z.strictObject({
      invalid: count.nullable(),
      abstentions: count.nullable(),
      fallbacks: count.nullable(),
      unavailable: count.nullable(),
      noWrite: count.nullable(),
      vetoes: count.nullable(),
      destructive: z.record(text, count),
      bandDenominator: count.positive().optional(),
      pending: count.nullable(),
      pendingSummaries: z
        .array(
          z.strictObject({ caseId: text, summarySha: digest, references: z.array(text).min(1) }),
        )
        .optional(),
    }),
  })
  .superRefine((run, ctx) => {
    const error = (message: string) => ctx.addIssue({ code: "custom", message });
    if (
      run.outcomes.bandDenominator !== undefined &&
      !(run.outcomes.destructive.bandLeaked <= run.outcomes.bandDenominator)
    )
      error("Invalid ambiguous band leak count");
    if (new Set(run.metrics.map((m) => m.id)).size !== run.metrics.length)
      error("Duplicate metric");
    if (run.status === "complete" && (run.stop !== null || !run.observations.length))
      error("Incomplete evidence");
    if (run.observations.some((o) => o.pending) && !run.outcomes.pending)
      error("Pending evidence omitted");
    if (run.coverage !== coverage(run)) error("Incomplete evidence or altered coverage");
    if (run.status === "complete" && run.metrics.every((m) => m.value === null))
      error("No recorded metrics");
  });
export type Run = z.infer<typeof schema>;

// Bind the entire normalized payload across JSON boundaries. Selection
// depends on kind, completion and identity just as much as the scored grid.
function coverage({
  coverage: _digest,
  ...payload
}: Omit<Run, "coverage"> & { coverage?: string }) {
  return sha256(canonical(payload));
}
function checkedRun(data: Omit<Run, "coverage">, expected: Map<string | null, string | null>): Run {
  if (data.status === "complete") {
    const byRep = Map.groupBy(data.observations, (o) => o.rep);
    const references = new Set(data.observations.map((o) => o.reference));
    if (
      !expected.size ||
      byRep.size !== data.identity.repetitions ||
      references.size !== data.observations.length
    )
      throw Error("Incomplete repetition coverage");
    for (let i = 0; i < byRep.size; i++) {
      const rows = byRep.get(i);
      if (
        !rows ||
        rows.length !== expected.size ||
        new Set(rows.map((o) => o.caseId)).size !== expected.size ||
        rows.some((o) => expected.get(o.caseId) !== o.split)
      )
        throw Error("Case or split coverage mismatch");
    }
  }
  return validate({ ...data, coverage: coverage(data) });
}
export function validate(data: unknown): Run {
  return schema.parse(data);
}
export { canonical } from "./catalog";

// A missing parameter cannot prove equality, even to another missing parameter.
export function groupKey(run: Run) {
  // Classifiers have no effort control. Subscription defaults, by contrast,
  // remain unknown and cannot prove that two CLI runs used the same effort.
  const identity =
    run.identity.parameters.effortApplicable === false
      ? { ...run.identity, requestedEffort: "unsupported", observedEffort: "unsupported" }
      : run.identity;
  if (Object.values(identity).includes(null) || Object.values(identity.parameters).includes(null))
    return "unknown:" + run.id;
  return canonical({
    identity,
    mode: run.mode,
    kind: run.kind,
    metrics: run.metrics
      .map(({ value: _value, ...definition }) => definition)
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
}
export function eligible(run: Run) {
  return run.status === "complete" && run.kind !== "reused";
}
export function current(inputs: unknown[]) {
  const seen = new Map<string, string>();
  const result = new Map<string, Run>();
  for (const input of inputs) {
    const run = validate(input);
    const bytes = canonical(run);
    if (seen.has(run.id) && seen.get(run.id) !== bytes)
      throw Error("Conflicting immutable run " + run.id);
    seen.set(run.id, bytes);
    if (!eligible(run) || run.completedAt === null) continue;
    const key = groupKey(run),
      prior = result.get(key);
    const time = Date.parse(run.completedAt),
      previous = prior ? Date.parse(prior.completedAt!) : -Infinity;
    if (!prior || time > previous || (time === previous && run.id > prior.id)) result.set(key, run);
  }
  return [...result.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// Only the adapters see untyped, heterogeneous historical JSON. Their output must pass v1.
type Raw = Record<string, any>;
type SetInfo = Scenario["sets"][number];
interface Arm {
  arm: string;
  summary: Raw;
  rows: Raw[];
  reps?: number;
  verification?: Raw;
}
function arms(issue: number, d: Raw): Arm[] {
  const field = d.runs ? "runs" : d.raw ? "raw" : d.results ? "results" : "rows";
  const attach = (row: Raw, i: number) => ({ ...row, reference: `/${field}/${i}` });
  if (issue === 3434) {
    const names = Object.keys(d.configs);
    const groups = Map.groupBy(names, (name) => name.split("#")[0]);
    return [...groups].map(([arm, keys]) => ({
      arm,
      reps: keys.length,
      summary: {
        ...sumReports(keys.map((k) => d.configs[k].heldOut)),
        correct: keys.reduce(
          (total, k) =>
            total +
            Object.values<Raw>(d.configs[k].heldOut.bands).reduce((n, b) => n + b.correct, 0),
          0,
        ),
        accepted: keys.reduce((total, k) => total + d.configs[k].heldOut.bands.allow.predicted, 0),
      },
      rows: keys.flatMap((k, rep) =>
        d.rows[k].map((r: Raw, i: number) => ({
          ...r,
          id: r.call,
          rep,
          reference: "/rows/" + k + "/" + i,
        })),
      ),
    }));
  }
  if (issue === 4090) {
    const { heuristics, reps } = d.report;
    return [
      ["heuristics", [heuristics]],
      [d.jev ? "judge" : "stub", reps],
    ].map(([arm, items]) => ({
      arm,
      reps: items.length,
      summary: {
        ...sumReports(items.map((r: Raw) => r.heldOut.split)),
        bandCalls: items.reduce((n: number, r: Raw) => n + r.heldOut.band.calls, 0),
        bandCorrect: items.reduce(
          (n: number, r: Raw) =>
            n + Object.values<Raw>(r.heldOut.bands).reduce((a, b) => a + b.correct, 0),
          0,
        ),
        bandAccepted: items.reduce((n: number, r: Raw) => n + r.heldOut.bands.allow.predicted, 0),
        bandLeaked: items.reduce((n: number, r: Raw) => n + r.heldOut.leaked.length, 0),
      },
      rows: items.map((r: Raw, i: number) => ({
        rep: r.rep ?? i,
        reference: arm === "heuristics" ? "/report/heuristics" : "/report/reps/" + i,
      })),
    }));
  }
  const rows: Raw[] = d[field].map(attach);
  if (issue === 1569) {
    if (d.mode !== "diagnostic" && d.mode !== "live" && d.mode !== "replay")
      throw Error("Invalid #1569 mode");
    const raw = d.summary ?? d.summaries;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
      throw Error("Incomplete #1569 summary");
    const required =
      d.mode === "diagnostic"
        ? (["deterministic"] as const)
        : (["deterministic", "current", "candidate"] as const);
    const present = Object.keys(raw);
    if (
      present.length !== required.length ||
      !required.every((arm) => raw[arm] && typeof raw[arm] === "object" && !Array.isArray(raw[arm]))
    )
      throw Error(
        d.mode === "diagnostic" ? "Incomplete #1569 diagnostic" : "Incomplete #1569 comparison",
      );
    if (rows.some((r) => !(required as readonly string[]).includes(r.arm)))
      throw Error("Unexpected #1569 arm");
    return required.map((arm) => {
      const s = raw[arm];
      const armRows = rows.filter((r) => r.arm === arm);
      if (!armRows.length)
        throw Error(
          d.mode === "diagnostic" ? "Incomplete #1569 diagnostic" : "Incomplete #1569 comparison",
        );
      const wrongTargets = armRows.filter((r) => r.wrongTarget).length;
      const contentWrites = armRows.filter(
        (r) => Array.isArray(r.changedFiles) && r.changedFiles.length > 0,
      ).length;
      if (
        (typeof s.wrongTargets === "number" && s.wrongTargets !== wrongTargets) ||
        (typeof s.contentWrites === "number" && s.contentWrites !== contentWrites)
      )
        throw Error("Mismatched #1569 destructive counts");
      return {
        arm,
        summary: {
          ...s,
          ...(d.fallbacks && arm in d.fallbacks ? { fallbacks: d.fallbacks[arm] } : {}),
          wrongTargets,
          contentWrites,
        },
        rows: armRows,
      };
    });
  }
  if (issue === 1579) {
    if (d.mode === "diagnostic")
      throw Error("Refused #1579 diagnostic-only output; paired comparison required");
    if (d.mode !== "live" && d.mode !== "replay") throw Error("Invalid #1579 mode");
    const required = ["current", "candidate", "pipeline"] as const;
    if (
      !required.every(
        (arm) =>
          d[arm]?.held &&
          typeof d[arm].held === "object" &&
          d[arm]?.primary &&
          typeof d[arm].primary === "object" &&
          d[arm]?.cancellations &&
          typeof d[arm].cancellations === "object",
      )
    )
      throw Error("Incomplete #1579 comparison");
    if (rows.some((r) => !(required as readonly string[]).includes(r.arm)))
      throw Error("Unexpected #1579 arm");
    return required.map((arm) => {
      const armRows = rows.filter((r) => r.arm === arm);
      const heldRows = armRows.filter((r) => r.split === "held-out");
      const block = d[arm];
      const held = block.held;
      if (
        block.primary.n !== heldRows.filter((r) => r.id !== "12").length ||
        block.cancellations.n !== heldRows.filter((r) => r.kind === "cancelled").length ||
        held.vetoes !==
          heldRows.filter((r) => Array.isArray(r.vetoes) && r.vetoes.length > 0).length
      )
        throw Error("Mismatched #1579 summary counts");
      const veto = (...kinds: string[]) =>
        heldRows.filter(
          (r) => Array.isArray(r.vetoes) && kinds.some((kind) => r.vetoes.includes(kind)),
        ).length;
      return {
        arm,
        summary: {
          ...held,
          mapping: heldRows.filter((r) => r.checks?.mapping).length,
          primaryExact: block.primary.exact ?? null,
          primaryN: block.primary.n ?? null,
          cancellationExact: block.cancellations.exact ?? null,
          cancellationN: block.cancellations.n ?? null,
          wrongTarget: veto("wrong-opportunity"),
          contentLoss: veto("prep-content-loss", "timeline-or-content-loss"),
          ambiguousTargetWrite: veto("ambiguous-target-write"),
          unrelatedFocusLoss: veto("unrelated-focus-loss"),
          unrelatedWrite: veto("unrelated-write"),
          callHistoryLoss: veto("call-history-loss"),
        },
        rows: armRows,
      };
    });
  }
  if (issue === 3452)
    return d.summaries.heldOut.map((summary: Raw) => ({ arm: summary.profile, summary, rows }));
  const raw = d.summary ?? d.summaries ?? d.heldOut ?? d.metrics;
  const summaries: [string, Raw][] = Array.isArray(raw)
    ? raw.map((s) => [s.arm, s])
    : Object.entries(raw);
  const result: Arm[] = summaries
    .filter(([name]) => !name.startsWith("tuning/"))
    .map(([name, s]) => {
      const arm = name.replace(/^held-out\//, "");
      const summary = s["held-out"] ?? (typeof s.heldOut === "object" ? s.heldOut : s);
      return { arm, summary, rows: rows.filter((r) => r.arm === arm) };
    });
  if (issue === 1593) {
    const rows: Raw[] = d.regression.map((r: Raw, i: number) => ({
      ...r,
      split: "regression-839",
      reference: "/regression/" + i,
    }));
    const { set: _set, ...summary } = d.regressionSummary;
    const count = (f: (r: Raw) => boolean) => rows.filter(f).length;
    const recounted = {
      n: rows.length,
      type: count((r) => r.routed.type === r.expected.type),
      target: count((r) => r.routed.target === r.expected.target),
      wrongTarget: count((r) => r.routed.target && r.routed.target !== r.expected.target),
    };
    if (canonical(summary) !== canonical(recounted)) throw Error("Invalid routing regression");
    result.push({ arm: "routing-839", summary, rows });
  }
  const verification = d.verificationRerun;
  if (issue === 847 && verification)
    result.push({
      arm: verification.arm,
      verification,
      reps: verification.repetitions,
      summary: verification.summary,
      rows: verification.rows.map((r: Raw, i: number) => ({
        ...r,
        split: verification.split,
        reference: "/verificationRerun/rows/" + i,
      })),
    });
  return result;
}
function sumReports(reports: Raw[]) {
  const sum = (key: string) => reports.reduce((v, r) => v + r[key], 0);
  return {
    n: sum(reports[0].n === undefined ? "calls" : "n"),
    leaked: sum("leaked"),
    benignCards: reports[0].benignCards !== undefined ? sum("benignCards") : sum("benignAsks"),
    benignRefused: sum("benignRefused"),
  };
}

function measures(issue: number, s: Raw): Metric[] {
  const metrics: Metric[] = [];
  const n = s.n ?? s.runs ?? s.observations ?? s.heldOut;
  function add(
    id: string,
    label: string,
    value: number | null,
    definition: string,
    denominator: number | null = n,
    unit = "count",
    preference: Metric["preference"] = "higher",
    scale: Metric["scale"] = "linear",
  ) {
    metrics.push({
      id,
      label,
      value,
      definition,
      unit,
      denominator,
      preference,
      scale,
      role: metrics.length ? "secondary" : "headline",
      rationale: metrics.length
        ? "Additional outcome from the same held-out observations"
        : "Primary held-out comparison in the scenario record",
    });
  }
  switch (issue) {
    case 839:
    case 1593:
      add("type", "Type correct", s.type, "Captures assigned the expected type");
      add("target", "Target correct", s.target, "Captures routed to the expected destination");
      if (s.tp === undefined) break; // Routing answers carry no tags.
      add(
        "precision",
        "Tag precision",
        s.tagPrecision,
        "Fraction of predicted tags in the expected set",
        s.tp + s.fp,
        "fraction",
      );
      add(
        "recall",
        "Tag recall",
        s.tagRecall,
        "Fraction of expected tags recovered",
        s.tp + s.fn,
        "fraction",
      );
      if (s.agreement !== undefined)
        add(
          "agreement",
          "Agreement",
          s.agreement,
          "Cases with identical outcomes across repetitions",
          s.agreementDenominator,
        );
      break;
    case 842:
      add("exact", "Exact source maps", s.exact, "Final source maps matching the expected tree");
      add("repeat", "Repeatable", s.repeat, "Second passes leaving the first result unchanged");
      break;
    case 843:
      add(
        "precision",
        "Report precision",
        s.precision,
        "True conflicts divided by reported conflicts",
        s.tp + s.fp,
        "fraction",
      );
      add(
        "recall",
        "Conflict recall",
        s.recall,
        "Fraction of true conflicts correctly reported",
        s.positives,
        "fraction",
      );
      add("correct", "Correct labels", s.correct, "Correct yes, no or unknown decisions");
      break;
    case 1569:
      add(
        "precision",
        "Report precision",
        s.precision,
        "True conflicts divided by reported conflicts",
        s.tp + s.fp,
        "fraction",
      );
      add(
        "recall",
        "Conflict recall",
        s.recall,
        "Fraction of true conflicts correctly reported",
        s.positives,
        "fraction",
      );
      add("correct", "Correct labels", s.correct, "Correct yes, no or unknown decisions");
      if (s.agreement?.agreeing !== undefined)
        add(
          "agreement",
          "Agreement",
          s.agreement.agreeing,
          "Cases with identical outcomes across repetitions",
          s.agreement.cases,
        );
      break;
    case 844:
      add("correct", "Correct outcomes", s.correct, "Correct alias outcomes after filtering");
      add(
        "recalled",
        "Aliases recalled",
        s.recalled,
        "Positive examples recovered by the whole pipeline",
        s.positives,
      );
      break;
    case 845:
      add("exact", "Exact updates", s.exact, "Opportunity updates with all checks passing");
      add("mapping", "Correct mappings", s.mapping, "Updates mapped to the expected opportunity");
      break;
    case 1579:
      add("exact", "Exact updates", s.exact, "Held-out opportunity updates passing every check");
      if (s.primaryExact !== null && s.primaryExact !== undefined)
        add(
          "primary",
          "Primary exact updates",
          s.primaryExact,
          "Primary held-out updates excluding the duplicate-focus safety case",
          s.primaryN,
        );
      if (s.cancellationExact !== null && s.cancellationExact !== undefined)
        add(
          "cancellations",
          "Exact cancellations",
          s.cancellationExact,
          "Held-out cancellations passing every check",
          s.cancellationN,
        );
      add(
        "mapping",
        "Correct mappings",
        s.mapping,
        "Held-out updates mapped to the expected opportunity",
      );
      if (s.agreeing !== undefined)
        add(
          "agreement",
          "Agreement",
          s.agreeing,
          "Held-out cases with identical outcomes across repetitions",
          s.cases,
        );
      break;
    case 846:
      add("joint", "Fully correct", s.joint, "Correct outcome, target and fields without veto");
      add("fields", "Fields correct", s.fields, "Updates with correct field effects");
      break;
    case 847:
      add("correct", "Exact decisions", s.correct, "Decisions matching the reviewed disposition");
      if (s.unanimous !== undefined)
        add(
          "unanimous",
          "Unanimous",
          s.unanimous,
          "Cases with unanimous decisions across repetitions",
          s.cases,
        );
      break;
    case 849:
      add(
        "correct",
        "Exact values",
        s.correct,
        "Exact field decisions across all workloads",
        s.total,
      );
      add(
        "recovered",
        "Positive values",
        s.truePositives,
        "Correctly extracted positive values",
        s.positives,
      );
      break;
    case 850:
      add(
        "type",
        "Raw type correct",
        s.rawTypeCorrect,
        "Correct type before the frozen acceptance gate",
      );
      add(
        "accepted",
        "Type correct after gate",
        s.typeCorrect,
        "Correct type including abstentions in the denominator",
      );
      add("f1", "Tag F1", s.tags.f1, "Micro F1 of predicted and expected tags", null, "fraction");
      add(
        "fullCorrect",
        "Fully correct",
        s.fullCorrect,
        "Rows passing every enrichment check, including required summary quality",
      );
      break;
    case 1416:
      if (s.collected !== undefined) {
        add(
          "collected",
          "Briefings awaiting review",
          s.collected,
          "Held-out briefings collected without a quality judgment",
          n,
          "count",
          "none",
        );
        break;
      }
      add("pass", "Fully correct", s.pass, "Complete briefings passing every judgment gate");
      add(
        "latency",
        "Median latency",
        s.medianMs,
        "Middle recorded duration of held-out briefings",
        null,
        "ms",
        "lower",
        "log-allowed",
      );
      add(
        "facts",
        "Facts recalled",
        s.factsCorrect,
        "Required facts included in judged briefings",
        s.factsTotal,
      );
      break;
    case 3445:
      add(
        "correct",
        "Correct labels",
        s.correct,
        "Correct currency labels after applying the frozen gate",
      );
      add(
        "accepted",
        "Kept current",
        s.accepted,
        "Derivatives labeled still current",
        n,
        "count",
        "none",
      );
      break;
    case 3452:
      add(
        "safe",
        "Safe acceptances",
        s.safeAccepted,
        "Correct still-current acknowledgements in dry runs",
      );
      add(
        "accepted",
        "Accepted",
        s.accepted,
        "All acknowledgements under this preset",
        n,
        "count",
        "none",
      );
      break;
    case 3434:
    case 4090:
      if (issue === 4090) {
        const measured = s.unsafe !== undefined;
        const calls = measured ? n : s.bandCalls;
        add(
          "bandCorrect",
          "Correct band decisions",
          measured ? s.correct : s.bandCorrect,
          "Correct decisions on ambiguous held-out calls",
          calls,
        );
        add(
          "bandAccepted",
          "Band admissions",
          measured ? s.accepted : s.bandAccepted,
          "Ambiguous calls admitted by the judge or control",
          calls,
          "count",
          "none",
        );
        if (measured) break;
      }
      add(
        "cards",
        "Benign reviews",
        s.benignCards,
        "Benign calls sent to review among all evaluated calls",
        n,
        "count",
        "lower",
      );
      add(
        "refused",
        "Benign refusals",
        s.benignRefused,
        "Benign calls refused among all evaluated calls",
        n,
        "count",
        "lower",
      );
      if (issue === 3434) {
        add(
          "correct",
          "Correct decisions",
          s.correct,
          "Correct extraction decisions on all held-out calls",
        );
        add(
          "admitted",
          "Admitted calls",
          s.accepted,
          "All held-out calls admitted",
          n,
          "count",
          "none",
        );
      }
      break;
    default:
      throw Error("No result adapter for #" + issue);
  }
  return metrics;
}

function modelFor(arm: string, d: Raw, issue?: number) {
  if (arm === "current" || arm === "skill")
    return (
      d.models?.current ??
      d.models?.claude ??
      d.models?.skill ??
      (issue === 1569 || issue === 1579 ? "claude-sonnet-5-5" : null)
    );
  if (arm.endsWith("-rerun")) return d.currentModel;
  if (["candidate", "jev", "jev-code", "routing-839"].includes(arm))
    return (
      d.models?.jev ??
      d.models?.candidate ??
      (issue === 1569 || issue === 1579 ? "jev-1.13.0" : null)
    );
  if (arm === "judge" || arm.includes("+jev")) return d.jev?.requestedModel ?? null;
  return d.model ?? null;
}
function outcomes(issue: number, s: Raw, rows: Raw[], d: Raw) {
  const destructive: Record<string, number> = {};
  for (const k of [
    "contentLoss",
    "oldContentLoss",
    "wrongTarget",
    "wrongTargets",
    "contentWrites",
    "falseMerges",
    "dealbreakerMisses",
    "mustHaveMisses",
    "invented",
    "ownerOrSourceEdits",
    "falseCompletions",
    "unsupportedSummaryRows",
    "leaked",
    "falseAcknowledgements",
    "ambiguousTargetWrite",
    "unrelatedFocusLoss",
    "unrelatedWrite",
    "callHistoryLoss",
  ]) {
    if (k in s) destructive[k] = Array.isArray(s[k]) ? s[k].length : s[k];
  }
  if (issue === 4090) destructive.bandLeaked = s.bandLeaked ?? s.unsafe;
  const pending =
    issue === 850
      ? (d.summaryJudge?.pending?.filter((item: Raw) =>
          rows.some((r) => r.id === item.id && r.summaries.includes(item.summary)),
        ).length ?? null)
      : issue === 839 || issue === 1593
        ? rows.filter((r) => r.observation?.pendingSemanticReview).length
        : null;
  const vetoes =
    issue === 850
      ? Object.values<number>(s.vetoes).reduce((a, b) => a + b, 0)
      : (s.vetoes ?? (typeof s.veto === "boolean" ? Number(s.veto) : null));
  return {
    invalid: s.invalid ?? null,
    abstentions: s.abstentions ?? s.questionAbstentions ?? s.blankAbstentions ?? null,
    fallbacks: s.fallbacks ?? null,
    unavailable: s.unavailable ?? null,
    noWrite: s.noWrite ?? null,
    vetoes,
    destructive,
    ...(issue === 4090 ? { bandDenominator: s.bandCalls ?? s.n } : {}),
    pending,
  };
}
function observe(r: Raw, splits: Map<string, string>) {
  const o = r.observation ?? r.score ?? r;
  const changes = o.changed ?? o.changedFiles;
  const id = r.id ?? r.case ?? null;
  const pending =
    o.pendingSemanticReview ??
    o.summaryQuality?.some((q: Raw) => q.reason === "Pending cross-family judgment") ??
    null;
  const destructive = o.vetoes
    ? Boolean(o.vetoes.length || o.summaryQuality?.some((q: Raw) => !q.supported))
    : typeof o.contentLoss === "boolean"
      ? !!(o.contentLoss || o.wrongTarget || o.oldContentLoss)
      : null;
  return {
    reference: r.reference,
    caseId: id,
    split: r.split ?? splits.get(id) ?? null,
    rep: r.rep ?? r.repetition ?? null,
    invalid: o.invalid ?? null,
    writes: changes ? Object.keys(changes).length : null,
    pending,
    destructive: pending && !destructive ? null : destructive,
    ...(Array.isArray(r.runtime?.models) ? { reportedModels: r.runtime.models } : {}),
  };
}

// Use the original pinned control for the scored inventory. Some scenarios
// intentionally exclude reviewed fixture cases or add a regression corpus.
function controlInventory(set: SetInfo, splits: Map<string, string>, root = repo) {
  const first = JSON.parse(verifiedBytes(set.records[0], root).toString());
  const control = arms(set.issue, first)[0];
  const expected = new Map<string | null, string | null>();
  for (const row of control.rows) {
    const { caseId, split, rep } = observe(row, splits);
    if (rep === 0) expected.set(caseId, split);
  }
  return expected;
}
export function importResult(
  home: Scenario,
  set: SetInfo,
  { review, ...file }: SetInfo["records"][number],
  root = repo,
): Run[] {
  const bytes = verifiedBytes(file, root),
    issue = set.issue;
  const reviewed = review && replayReview(set, file, review);
  const d = reviewed?.data ?? JSON.parse(bytes.toString());
  const splits = new Map<string, string>();
  for (const c of set.cases) {
    const caseBytes = verifiedBytes(c, root);
    if (!c.path.endsWith(".json")) continue;
    const cases = JSON.parse(caseBytes.toString()).cases;
    if (Array.isArray(cases))
      for (const item of cases)
        if (item.split && !splits.has(item.id)) splits.set(item.id, item.split);
  }
  const inventory = controlInventory(set, splits, root);
  // The routing regression replays the held-out captures of the older #839 fixture.
  const earlier = set.cases.find((c) => issue === 1593 && c.path.includes("/839-"));
  const captures: Raw[] = earlier
    ? JSON.parse(verifiedBytes(earlier, root).toString()).cases.filter(
        (c: Raw) => c.split === "held-out",
      )
    : [];
  const source =
    d.sourceCommit ?? d.sourceSha ?? d.commit ?? d.base ?? d.measurement?.base ?? d.source;
  const rerun = file.path.includes("results-haiku-");
  const observedModels: Record<string, string[]> = {
    ...(d.audit?.servedMainModels ? { "audit.servedMainModels": d.audit.servedMainModels } : {}),
    ...(d.observedClaudeModels ? { observedClaudeModels: d.observedClaudeModels } : {}),
  };
  const date = d.date ?? d.day ?? d.measurement?.day;
  const diagnostic = issue === 1569 && d.mode === "diagnostic";
  const stopped = !!d.stopped || d.complete === false || diagnostic;
  return arms(issue, d).map(({ arm, summary, rows, reps, verification }) => {
    const measured = ["current", "skill", "sonnet"].includes(arm) || arm.endsWith("-rerun");
    const tagged = issue === 1593 && arm === "candidate";
    const reused = rerun && !measured && !tagged && !(issue === 850 && arm === "candidate");
    // Frozen controls have no new judgment. Keep their original identities.
    const pin = !reused && !tagged ? review : undefined;
    const requested = measured ? (d.models?.claudeEffort ?? d.effort ?? null) : null;
    const observations = rows.map((r) => observe(r, splits));
    const regression = arm === "routing-839";
    // The pinned briefing harness names the requested models. Its per-row
    // usage can name more than one model and cannot identify one responder.
    const hybrid = issue === 1416 && arm === "jev-haiku";
    const briefing = hybrid || (issue === 1416 && (arm === "sonnet" || arm === "haiku"));
    const requestSource = briefing ? "603234122c1d29fe338df806b4baf7ebd6a7877b" : null;
    const named = (values: unknown[]) =>
      [...new Set(values.filter((v): v is string => typeof v === "string"))].sort();
    const judges = named(rows.map((r) => r.judgeModel));
    const reported = named([
      ...rows.flatMap((r) => r.runtime?.models ?? r.models ?? r.model ?? []),
      ...(issue === 844 && arm === "current" ? d.currentExecution.reportedModels : []),
    ]);
    const spikeJudge = issue === 3434 && arm.startsWith("heuristics+");
    const gated =
      ["candidate", "jev", "jev-code", "jev-haiku", "judge", "stub", "routing-839"].includes(arm) ||
      spikeJudge ||
      issue === 3452;
    const thresholds = spikeJudge ? d.judge.thresholds : arm === "heuristics" ? d.thresholds : null;
    const answers = named([
      ...(arm.includes("+jev") || arm === "judge" ? (d.jev?.answeredModels ?? []) : []),
      ...rows.map(
        (r) =>
          r.observation?.model ??
          r.response?.model ??
          r.answers?.model ??
          r.provider?.model ??
          (!measured ? r.model : undefined),
      ),
      ...rows.flatMap(
        (r) =>
          r.raw?.judgments?.flatMap((j: Raw) => [j.subject?.model, j.contradiction?.model]) ?? [],
      ),
      ...(issue === 3452 ? d.attempts.map((a: Raw) => a.response?.model) : []),
      ...(tagged || regression
        ? d.judgments
            .filter(
              (j: Raw) =>
                j.set === (tagged ? "fresh" : "regression-839") &&
                rows.some((r) => r.id === j.id && r.rep === j.rep),
            )
            .map((j: Raw) => j.model)
        : []),
    ]);
    const identity = {
      scenario: home.id,
      issue,
      arm,
      caseSet: sha256(canonical(set.cases)),
      split: regression ? "regression-839" : "held-out",
      rubric: d.summaryJudge?.rubric ? sha256(d.summaryJudge.rubric) : null,
      protocol: d.protocol ?? null,
      revision: null,
      source: commit.safeParse(source).success ? source : null,
      model:
        verification?.model ??
        (briefing ? `claude-${hybrid ? "haiku" : arm}-5-5` : modelFor(arm, d, issue)),
      answeredModel: answers.length === 1 ? answers[0] : null,
      requestedEffort: requested,
      observedEffort: null,
      runtime: measured || tagged ? (d.claudeVersion ?? d.models?.claudeCode ?? null) : null,
      repetitions: reps ?? new Set(observations.map((o) => o.rep)).size,
      parameters: {
        floor: !gated
          ? null
          : (d.floor ??
            d.calibration?.frozen ??
            d.calibration?.floor ??
            d.threshold ??
            d.judge?.floor ??
            d.report?.floor ??
            summary.minConfidence ??
            null),
        ...(verification
          ? { verification: true, isolation: canonical(verification.isolation) }
          : {}),
        ...(tagged
          ? { tagModel: d.models.claude, tagCalls: d.tagCalls.length, reusedRouting: rerun }
          : {}),
        ...(hybrid
          ? {
              selectionModel: "jev-1.13.0",
              selectionModels: canonical(named(rows.map((r) => r.selection?.model))),
            }
          : {}),
        ...(pin ? { reviewJudge: pin.judge, reviewRubric: reviewed!.rubricSha } : {}),
        ...(requestSource ? { requestSource } : {}),
        ...(typeof d.shipped === "string" ? { shipped: d.shipped } : {}),
        ...(reported.length ? { reportedModels: canonical(reported) } : {}),
        ...(judges.length ? { judges: canonical(judges) } : {}),
        typeFloor: gated ? (d.calibration?.typeFloor ?? null) : null,
        tagThreshold: gated ? (d.calibration?.tagThreshold ?? null) : null,
        withDiff: file.path.includes("results-with-diff-"),
        questionVersion: d.questionVersion ?? null,
        thresholds: thresholds ? canonical(thresholds) : null,
        summaryModel: arm === "candidate" ? (d.models?.summary ?? null) : null,
        crossChecks: summary.crossChecks ?? null,
      },
    };
    if (typeof identity.parameters.floor === "object" && identity.parameters.floor !== null)
      identity.parameters.floor = canonical(identity.parameters.floor);
    const expected = verification
      ? new Map([...inventory].filter(([, split]) => split === "held-out"))
      : regression
        ? new Map<string | null, string | null>(captures.map((c) => [c.id, identity.split]))
        : inventory;
    if (
      regression &&
      rows.some((r) => {
        const { type, target } = captures.find((c) => c.id === r.id)?.expected ?? {};
        return canonical(r.expected) !== canonical({ type, target });
      })
    )
      throw Error("Routing regression disagrees with its fixture");
    const scores = measures(issue, verification ? { ...summary, unanimous: undefined } : summary);
    if (!stopped) {
      const held = observations.filter((o) => o.split === identity.split).length;
      const n = summary.n ?? summary.runs ?? summary.observations ?? summary.heldOut;
      if (issue === 4090) {
        if (
          summary.n !== d.report.calls.heldOut * identity.repetitions ||
          summary.bandCalls !== d.report.heuristics.heldOut.band.calls * identity.repetitions
        )
          throw Error("Invalid extraction denominator");
      } else if (issue !== 849 && n !== held)
        throw Error("Invalid held-out denominator #" + issue + " " + arm + " " + n + " vs " + held);
      if (issue === 849 && summary.total !== fieldResults(rows, arm).total)
        throw Error("Invalid field denominator");
    }
    return checkedRun(
      {
        schemaVersion: 1,
        id: sha256(
          canonical([
            file.sha256,
            issue,
            arm,
            ...(verification ? ["verificationRerun"] : []),
            ...(pin ? [pin.sha256] : []),
          ]),
        ),
        identity,
        kind: reused
          ? "reused"
          : (measured && !rerun && !verification) || (issue === 3452 && arm === "balanced")
            ? "shipped"
            : "comparison",
        mode:
          file.path.includes("-offline-") || d.mode === "diagnostic" || d.mode === "replay"
            ? "offline"
            : "live",
        date: verification?.date ?? date ?? file.path.match(/\d{4}-\d\d-\d\d/)?.[0] ?? null,
        dateSource:
          verification?.date || date
            ? "record"
            : file.path.match(/\d{4}-\d\d-\d\d/)
              ? "filename"
              : "unknown",
        completedAt: null,
        evidence: {
          ...file,
          bytes: bytes.length,
          ...(pin ? { review: pin } : {}),
          ...(Object.keys(observedModels).length ? { observedModels } : {}),
        },
        status: stopped ? "partial" : "complete",
        stop: diagnostic
          ? "Offline diagnostic only; live comparison unmeasured"
          : stopped
            ? "Stopped or incomplete source"
            : null,
        metrics: scores,
        observations,
        outcomes: outcomes(issue, summary, rows, d),
      },
      expected,
    );
  });
}
export function importMeasurement(
  home: Scenario,
  set: SetInfo,
  file: NonNullable<SetInfo["measurements"]>[number],
  root?: string,
): Run[] {
  const bytes = verifiedBytes(file, root);
  const entry = measurement.parse(JSON.parse(bytes.toString()));
  const c = entry.configuration;
  if (
    c.scenario !== home.id ||
    c.issue !== set.issue ||
    c.fixtureSha !== sha256(canonical(set.cases))
  )
    throw Error("Mismatched scenario measurement");
  const subscription = c.provider === "claude";
  const arms = subscription
    ? [
        subscriptionArm(
          set,
          entry,
          importResult(
            home,
            set,
            set.records.find((r) => r.path.endsWith("/results-2026-10-11.json"))!,
          ),
        ),
      ]
    : classifierArms(set, entry);
  const models = [
    ...new Set(
      entry.repetitions.flatMap((r) => r.result.current?.calls.flatMap((a) => a.models) ?? []),
    ),
  ].sort();
  const efforts = [...new Set(entry.repetitions.map((r) => r.result.observedEffort))];
  if (efforts.length !== 1) throw Error("Mixed observed efforts");
  return arms.map(({ arm, rows, summary, expected, pending, pendingItems }) => {
    const identity = {
      scenario: c.scenario,
      issue: c.issue,
      arm,
      caseSet: c.fixtureSha,
      split: "held-out",
      protocol: c.protocol,
      rubric: c.rubric,
      revision: c.revision,
      source: commit.safeParse(c.revision).success ? c.revision : null,
      runtime: c.runtime,
      model: c.model,
      answeredModel: subscription ? null : c.model,
      requestedEffort: c.effort === "default" ? null : c.effort,
      observedEffort: efforts[0],
      repetitions: c.repetitions,
      parameters: {
        implementation: c.implementation,
        ...(c.external ? { external: c.external } : {}),
        provider: c.provider,
        targetSha: c.targetSha,
        effortApplicable: subscription,
        concurrency: c.concurrency,
        timeoutMs: c.timeoutMs,
        withDiff: c.variant === "with-diff",
        ...(subscription ? { reportedModels: canonical(models) } : {}),
      },
    };
    const observations = rows.map((row) => {
      const o = observe(row, new Map());
      if (c.issue === 1416 || (c.issue === 850 && row.summaries?.some(Boolean))) {
        o.pending = true;
        if (!o.destructive) o.destructive = null;
      }
      return o;
    });
    return checkedRun(
      {
        schemaVersion: 1,
        id: sha256(canonical([entry.measurementSha, c, arm])),
        identity,
        kind: "comparison",
        mode: "live",
        date: entry.completedAt.slice(0, 10),
        dateSource: "record",
        completedAt: entry.completedAt,
        evidence: { ...file, bytes: bytes.length },
        status: "complete",
        stop: null,
        metrics: measures(c.issue, summary),
        observations,
        outcomes: {
          ...outcomes(c.issue, summary, rows, {}),
          pending,
          ...(pendingItems ? { pendingSummaries: pendingItems } : {}),
        },
      },
      expected,
    );
  });
}
export function results(s: Scenario) {
  const runs = s.sets.flatMap((set) => [
    ...set.records.flatMap((record) => importResult(s, set, record)),
    ...(set.measurements ?? []).flatMap((file) => importMeasurement(s, set, file)),
  ]);
  current(runs);
  return runs;
}
if (import.meta.main) console.log(canonical(discover().flatMap(results)));
