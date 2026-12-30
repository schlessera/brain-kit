/** Check new measurements against the same immutable case inventories as replay. */
import { canonical, verifiedBytes, type Scenario } from "./catalog";
import type { Measurement } from "./receipt";
import type { Run } from "./results";
type SetInfo = Scenario["sets"][number];
type Raw = Record<string, any>;
export interface MeasuredArm {
  arm: string;
  expected: Map<string | null, string | null>;
  rows: Raw[];
  summary: Raw;
  pending: number | null;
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
  const fixture = JSON.parse(verifiedBytes(set.cases[0]).toString());
  const original = JSON.parse(
    verifiedBytes(
      set.records.find(
        (f) =>
          !f.path.includes("offline") &&
          f.path.includes("with-diff") === (c.variant === "with-diff"),
      )!,
    ).toString(),
  );
  const held: string[] = extraction
    ? fixture.sessions
        .filter((s: Raw) => s.split === "held-out")
        .flatMap((s: Raw) => s.calls.map((call: Raw) => call.id))
    : fixture.cases.filter((item: Raw) => item.split === "held-out").map((item: Raw) => item.id);
  const requests = held.filter((id) =>
    extraction
      ? Object.hasOwn(original.answers, id + "#0")
      : !policy || original.attempts.some((a: Raw) => a.id === id && a.rep === 0),
  );
  const expected = new Map(requests.map((id) => [id, "held-out"]));
  const profiles: string[] = policy
    ? original.summaries.heldOut.map((s: Raw) => s.profile)
    : [issue === 4090 ? "held-out ambiguous band" : issue === 3434 ? "held-out" : "candidate"];
  const denominator = issue === 4090 ? requests.length : held.length;
  const rows = repetitions.flatMap(({ rep, result: r }) => {
    if (
      r.current ||
      !same(
        r.scores?.map((s) => s.name),
        profiles,
      ) ||
      !same(r.samples.map((s) => s.caseId).sort(), [...requests].sort()) ||
      r.samples.some(
        (s) =>
          s.client !== (issue === 4090 ? "server" : "core") ||
          (issue === 4090 && (s.physicalRequests !== 1 || s.inputTokens === null)),
      )
    )
      throw Error("Incomplete classifier coverage");
    return r.samples.map((s, i) => ({
      id: s.caseId,
      split: "held-out",
      rep,
      invalid: false,
      reference: "/repetitions/" + rep + "/result/samples/" + i,
    }));
  });
  return profiles.map((name, index) => {
    const summary: Raw = { n: 0, correct: 0, accepted: 0, unsafe: 0, unavailable: 0, invalid: 0 };
    for (const { result } of repetitions) {
      const score = result.scores![index];
      if (
        score.denominator !== denominator ||
        score.unavailable !== (policy ? held.length - requests.length : 0) ||
        score.correct === null ||
        score.accepted === null ||
        score.unsafe === null ||
        score.correct > denominator ||
        score.accepted > denominator ||
        score.unsafe > score.accepted ||
        (policy && score.accepted !== score.correct + score.unsafe)
      )
        throw Error("Invalid classifier denominator or outcome");
      summary.n += denominator;
      for (const k of ["correct", "accepted", "unsafe", "unavailable"] as const)
        summary[k] += score[k]!;
    }
    if (extraction) summary.leaked = summary.unsafe;
    else summary.falseAcknowledgements = summary.unsafe;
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
    if (
      issue === 849 &&
      score.total !== held.reduce((n, r: Raw) => n + Object.keys(r.fields).length, 0)
    )
      throw Error("Invalid field denominator");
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
    summary.rawTypeCorrect = null;
  }
  return { arm, expected, rows, summary, pending };
}
