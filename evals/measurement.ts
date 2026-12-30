/** Check new measurements against the same immutable case inventories as replay. */
import { canonical, verifiedBytes, type Scenario } from "./catalog";
import {
  score as fieldScore,
  cases as fieldCases,
  fieldsByDomain,
  readFields,
  type Row as FieldRow,
} from "./849-candidate-extraction/run";
import {
  score as importScore,
  golden,
  rawTypeCorrect,
  type Prediction,
  type Golden,
} from "./850-import-enrichment/score";
import {
  pendingSummaries,
  singleSummary,
  verifiedAnswer,
  type Measurement,
  type Receipt,
} from "./receipt";
import { propagation } from "./propagation";
import { extractionVerifier } from "./extraction-score";
import type { Run } from "./results";
type SetInfo = Scenario["sets"][number];
type Raw = Record<string, any>;
export interface MeasuredArm {
  arm: string;
  expected: Map<string | null, string | null>;
  rows: Raw[];
  summary: Raw;
  pending: number | null;
  pendingItems?: ReturnType<typeof pendingSummaries>;
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

export function classifierArms(set: SetInfo, entry: Measurement): MeasuredArm[] {
  const { issue } = set,
    { configuration: c, repetitions } = entry;
  const policy = issue === 3452,
    extraction = issue === 3434 || issue === 4090;
  if (
    (!extraction && !policy && issue !== 3445) ||
    c.effort !== "default" ||
    (c.variant === "with-diff" && issue !== 3445) ||
    !(
      (c.provider === "typesafe" && c.model === "jev-1.13.0") ||
      (!extraction && c.provider === "workers-ai" && ["clef", "clef-flash"].includes(c.model))
    )
  )
    throw Error("Incompatible classifier identity");
  const propagationRun = extraction ? null : propagation(set, c.variant);
  const verifyExtraction = extraction ? extractionVerifier(set, c.model) : null;
  const scores: NonNullable<Receipt["scores"]>[] = [];
  const rows = repetitions.flatMap(({ rep, result: r }) => {
    if (r.current || !r.scores) throw Error("Incomplete classifier coverage");
    if (propagationRun) {
      if (r.samples.length !== propagationRun.requests.length)
        throw Error("Incomplete propagation samples");
      propagationRun.requests.forEach((request, i) =>
        verifiedAnswer(r.samples[i], request, c.model),
      );
    }
    const actual = propagationRun
      ? propagationRun.score(r.samples, rep)
      : verifyExtraction!(r.samples);
    if (!same(actual, r.scores)) throw Error("Classifier scores disagree with verified answers");
    scores.push(actual);
    return r.samples.map((s, i) => ({
      id: s.caseId,
      split: "held-out",
      rep,
      invalid: false,
      reference: "/repetitions/" + rep + "/result/samples/" + i,
    }));
  });
  const expected = new Map(rows.filter((r) => r.rep === 0).map((r) => [r.id, r.split]));
  return scores[0].map(({ name }, index) => {
    const summary: Raw = { n: 0, invalid: 0 };
    for (const batch of scores) {
      const score = batch[index];
      summary.n += score.denominator;
      for (const [key, value] of Object.entries(score)) {
        if (key !== "denominator" && typeof value === "number")
          summary[key] = (summary[key] ?? 0) + value;
      }
    }
    if (issue === 3434) summary.leaked = summary.unsafe;
    else if (!extraction) summary.falseAcknowledgements = summary.unsafe;
    if (policy) summary.safeAccepted = summary.correct;
    return {
      arm: issue === 3434 ? "heuristics+jev" : issue === 4090 ? "judge" : name,
      rows,
      expected,
      summary,
      pending: null,
    };
  });
}

function speaking(rows: Raw[]) {
  const scores = rows.map((r) => r.score);
  return {
    n: scores.length,
    fields: scores.filter((s) => s.fieldsCorrect).length,
    joint: scores.filter((s) => s.fieldsCorrect && s.outcomeCorrect && s.targetCorrect).length,
    vetoes: scores.filter((s) => s.vetoes.length).length,
    invalid: scores.filter((s) => s.invalid).length,
    abstentions: scores.filter((s) => s.abstention).length,
    noWrite: scores.filter((s) => !s.changed.length).length,
  };
}

export function fieldResults(rows: Raw[], arm: string) {
  for (const row of rows) {
    const fixture = fieldCases.find((c) => c.id === row.id);
    if (!fixture || typeof row.invalid !== "boolean") throw Error("Invalid field row");
    const required = fieldsByDomain[fixture.domain];
    if (!same(Object.keys(row.fields).sort(), [...required].sort()))
      throw Error("Invalid field inventory");
    readFields(JSON.stringify({ fields: row.fields }), required);
  }
  return fieldScore(rows as FieldRow[])[arm];
}

export function subscriptionArm(set: SetInfo, entry: Measurement, baseline: Run[]): MeasuredArm {
  const { issue } = set,
    { configuration: c, repetitions } = entry;
  const arm = issue === 847 ? "skill" : issue === 1416 ? "sonnet" : "current";
  const original = baseline.find((r) => r.identity.arm === arm && r.kind === "shipped");
  if (
    !original ||
    c.provider !== "claude" ||
    c.variant !== "original" ||
    !/^claude-[a-z0-9-]+$/.test(c.model)
  )
    throw Error("Incompatible current-arm identity");
  const expected = new Map(original.observations.map((o) => [o.caseId, o.split]));
  const controls = baseline.filter((r) => r.identity.arm !== arm).map((r) => r.id);
  const rows: Raw[] = [];
  const summary: Raw = { n: 0 };
  const goldens: Golden[] =
    issue === 850
      ? set.cases
          .flatMap((f) => JSON.parse(verifiedBytes(f).toString()).cases)
          .filter((c: Raw) => c.set === "semantic-benchmark" && expected.get(c.id) === "held-out")
          .map(golden)
      : [];
  let pending = 0;
  for (const { rep, result } of repetitions) {
    const current = result.current;
    if (
      !current ||
      result.scores ||
      result.samples.length ||
      current.source !== original.evidence.sha256 ||
      !same(controls, current.controls) ||
      !same([...expected.keys()].sort(), current.cases) ||
      current.reviewPending === null ||
      current.calls.length < expected.size * (issue === 842 ? 2 : 1) ||
      current.calls.some((call) => call.models.length && !call.models.includes(c.model))
    )
      throw Error("Mismatched current-arm evidence");
    if (issue !== 850) pending += current.reviewPending;
    const batch = current.rows.map((r, i) => {
      if (
        (r.rep ?? r.repetition) !== rep ||
        (issue === 1416 ? !String(r.arm).endsWith("-rerun") : r.arm !== arm)
      )
        throw Error("Wrong current repetition");
      return {
        ...r,
        split: r.split ?? expected.get(r.id ?? r.case),
        reference: "/repetitions/" + rep + "/result/current/rows/" + i,
      };
    });
    rows.push(...batch);
    const held = batch.filter((row) => row.split === "held-out");
    const score: Raw | null = issue === 846 ? speaking(held) : current.summary;
    summary.n += held.length;
    if (issue === 1416) {
      if (current.reviewPending !== batch.length) throw Error("Unreviewed briefings");
      continue;
    }
    if (!score || (score.n ?? score.observations ?? score.heldOut ?? score.runs) !== held.length)
      throw Error("Invalid current-arm denominator");
    if (issue === 849 && !same(singleSummary(fieldResults(batch, arm)), score))
      throw Error("Field scores disagree with fixture decisions");
    if (issue === 850) {
      if (current.reviewPending !== pendingSummaries(batch).length)
        throw Error("Incorrect pending summary count");
      if (!same(singleSummary(importScore(goldens, held as unknown as Prediction[])), score))
        throw Error("Import scores disagree with fixture decisions");
      summary.rawTypeCorrect =
        (summary.rawTypeCorrect ?? 0) + rawTypeCorrect(goldens, held as unknown as Prediction[]);
    }
    for (const [key, value] of Object.entries(score)) {
      if (key === "n" || /agreement|unanimous|unstable/i.test(key)) continue;
      if (typeof value === "number") summary[key] = (summary[key] ?? 0) + value;
      if (typeof value === "boolean" && key === "veto") summary.veto ||= value;
    }
    if (issue === 850) {
      for (const key of ["tags", "vetoes"]) {
        summary[key] ??= {};
        for (const [k, v] of Object.entries<number>(score[key]))
          summary[key][k] = (summary[key][k] ?? 0) + v;
      }
    }
  }
  // Recompute rates using pooled counts. Never sum rates or treat singletons as agreement.
  const ratio = (n: number, d: number) => (d ? n / d : null);
  if (issue === 839 || issue === 1593) {
    summary.tagPrecision = ratio(summary.tp, summary.tp + summary.fp);
    summary.tagRecall = ratio(summary.tp, summary.tp + summary.fn);
  } else if (issue === 843) {
    summary.precision = ratio(summary.tp, summary.tp + summary.fp);
    summary.recall = ratio(summary.tp, summary.positives);
  } else if (issue === 850) {
    const { tp, fp, fn } = summary.tags;
    summary.tags.f1 = ratio(2 * tp, 2 * tp + fp + fn) ?? 0;
    summary.fullCorrect = null;
    const pendingItems = pendingSummaries(rows);
    return { arm, expected, rows, summary, pending: pendingItems.length, pendingItems };
  }
  return { arm, expected, rows, summary, pending };
}
