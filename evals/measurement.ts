/** Check new measurements against the same immutable case inventories as replay. */
import { canonical, type Scenario } from "./catalog";
import { refused, rowScorer, rowVerifier } from "./subscription-score";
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
  const derive = rowVerifier(set);
  const score = rowScorer(set, expected);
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
    pending += current.reviewPending;
    const batch: Raw[] = current.rows.map((r, i) => {
      if (
        (r.rep ?? r.repetition) !== rep ||
        (issue === 1416 ? !String(r.arm).endsWith("-rerun") : r.arm !== arm)
      )
        throw Error("Wrong current repetition");
      if (refused(r)) throw Error("Refused current-arm row");
      if (!expected.has(r.id ?? r.case) || !same(derive(r), r))
        throw Error("Row contradicts its recorded evidence");
      return {
        ...r,
        split: r.split ?? expected.get(r.id ?? r.case),
        reference: "/repetitions/" + rep + "/result/current/rows/" + i,
      };
    });
    rows.push(...batch);
    // Repeat the arm's own scorer. A submitted number is only a claim to check.
    if (issue === 1416) {
      if (current.reviewPending !== batch.length || current.summary)
        throw Error("Unreviewed briefings");
      continue;
    }
    const { rawTypeCorrect: _raw, fullCorrect: _full, ...recomputed } = score(batch, 1);
    if (current.summary ? !same(singleSummary(recomputed), current.summary) : issue !== 846)
      throw Error("Scores disagree with verified rows");
    const awaiting =
      issue === 850
        ? pendingSummaries(batch).length
        : batch.filter((r) => r.observation?.pendingSemanticReview).length;
    if (current.reviewPending !== awaiting) throw Error("Incorrect pending review count");
  }
  // Score the pooled rows, so rates and agreement use their own full denominators.
  const pooled = score(rows, repetitions.length);
  const summary = repetitions.length > 1 ? pooled : singleSummary(pooled);
  const pendingItems = issue === 850 ? pendingSummaries(rows) : undefined;
  return {
    arm,
    expected,
    rows,
    summary,
    pending: pendingItems?.length ?? pending,
    ...(pendingItems ? { pendingItems } : {}),
  };
}
