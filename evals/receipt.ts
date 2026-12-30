/** Structured scenario evidence. Keep private plans and raw CLI traces outside Git. */
import { z } from "zod";
import { sha256, canonical } from "./catalog";
import { screen } from "./exposure";
import type { matrix } from "./matrix";
const label = z
  .string()
  .min(1)
  .refine((value) => value === value.trim());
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
export type Request = {
  client: "core" | "server";
  caseId: string;
  body: {
    state: Record<string, unknown>;
    questions: Record<
      string,
      | { type: "choice"; instructions: string; criteria: Record<string, string> }
      | { type: "noul"; instructions: string }
    >;
  };
};
// Match the shipped core client's probability tolerance for the server path too.
export function checkedAnswers(raw: unknown, questions: Request["body"]["questions"]) {
  const parsed = answerMap.safeParse(raw);
  if (!parsed.success || Object.keys(parsed.data).length !== Object.keys(questions).length)
    return null;
  for (const [id, q] of Object.entries(questions)) {
    const a = parsed.data[id];
    if (!a || a.type !== q.type) return null;
    if (a.type === "choice" && q.type === "choice") {
      const keys = Object.keys(q.criteria);
      if (
        !keys.includes(a.choice) ||
        Object.keys(a.probabilities).length !== keys.length ||
        !keys.every((key) => Object.hasOwn(a.probabilities, key)) ||
        Math.abs(Object.values(a.probabilities).reduce((sum, p) => sum + p, 0) - 1) > 0.05
      )
        return null;
    }
  }
  return parsed.data;
}

export function questionKind(questions: Request["body"]["questions"]) {
  const asked = Object.values(questions);
  return asked.length === 1 ? asked[0].type : "bundle";
}
export function totalUsage(attempts: Sample["attempts"], key: "inputTokens" | "outputTokens") {
  return attempts.length && attempts.every((a) => a[key] !== null)
    ? attempts.reduce((n, a) => n + a[key]!, 0)
    : null;
}
export function verifiedAnswer(sample: Sample | undefined, request: Request, model: string) {
  if (
    !sample ||
    sample.caseId !== request.caseId ||
    sample.client !== request.client ||
    sample.question !== questionKind(request.body.questions) ||
    sample.requestSha !== sha256(JSON.stringify({ model, ...request.body }))
  )
    throw Error("Classifier request mismatch");
  const answers = checkedAnswers(sample.answers, request.body.questions);
  if (!answers) throw Error("Classifier answers do not match the request");
  return answers;
}
function validAttempts(s: Sample, issue: number) {
  const last = s.attempts.at(-1);
  return (
    !!last &&
    last.status !== null &&
    last.status >= 200 &&
    last.status < 300 &&
    last.answeredModel === s.answeredModel &&
    s.physicalRequests === s.attempts.length &&
    (s.physicalRequests === 1 ||
      (s.physicalRequests === 2 && [429, 529].includes(s.attempts[0].status!))) &&
    (issue !== 4090 || (s.physicalRequests === 1 && last.inputTokens !== null)) &&
    s.inputTokens === totalUsage(s.attempts, "inputTokens") &&
    s.outputTokens === totalUsage(s.attempts, "outputTokens")
  );
}
export const receipt = z.strictObject({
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
        fallbacks: z.number().int().nonnegative().optional(),
        benignCards: z.number().int().nonnegative().optional(),
        benignRefused: z.number().int().nonnegative().optional(),
      }),
    )
    .optional(),
  recorded: z
    .array(
      z.strictObject({
        runId: label,
        origin: z.enum(["legacy", "registered"]),
        external: label.nullable(),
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
export function validateReceipt(value: unknown) {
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

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.iso.datetime();
const configuration = z.strictObject({
  scenario: label,
  issue: z.number().int().positive(),
  fixtureSha: digest,
  implementation: digest,
  external: digest.optional(),
  runtime: label,
  revision: label,
  protocol: label,
  rubric: label,
  variant: z.enum(["original", "with-diff"]),
  effort: label,
  repetitions: z.number().int().positive(),
  timeoutMs: z.number().int().positive(),
  concurrency: z.number().int().positive().max(32),
  provider: label,
  model: label,
  targetSha: digest,
});
export const measurement = z
  .strictObject({
    schemaVersion: z.literal(1),
    mode: z.literal("scenario"),
    complete: z.literal(true),
    configuration,
    measurementSha: digest,
    completedAt: instant,
    repetitions: z
      .array(
        z.strictObject({
          rep: z.number().int().nonnegative(),
          completedAt: instant,
          result: receipt,
        }),
      )
      .min(1),
  })
  .superRefine((entry, ctx) => {
    const rows = entry.repetitions;
    if (
      rows.length !== entry.configuration.repetitions ||
      rows.some((r, i) => r.rep !== i) ||
      rows
        .map((r) => r.completedAt)
        .sort()
        .at(-1) !== entry.completedAt
    )
      ctx.addIssue({ code: "custom", message: "Incomplete measurement repetitions or time" });
    for (const { result } of rows) {
      if (
        validateReceipt(result).status !== "complete" ||
        result.runIds.length ||
        result.recorded ||
        result.samples.some(
          (s) =>
            !s.answers ||
            s.answeredModel !== entry.configuration.model ||
            !validAttempts(s, entry.configuration.issue),
        )
      )
        ctx.addIssue({ code: "custom", message: "Invalid or replayed measurement" });
    }
    // Registered evidence is public. The private report keeps the original.
    for (const { kind, at } of screen(entry).found)
      ctx.addIssue({ code: "custom", message: `Private ${kind} at ${at}` });
  });
export type Measurement = z.infer<typeof measurement>;
type Report = Awaited<ReturnType<typeof matrix>>["report"];
export function measurements(report: Report): Measurement[] {
  if (
    report.schemaVersion !== 2 ||
    report.mode !== "scenario" ||
    !report.complete ||
    !report.completedAt
  )
    throw Error("Only complete scenario measurements may be registered");
  return [...Map.groupBy(report.rows, (row) => row.cell.configuration)].map(([key, rows]) => {
    const {
      id: _id,
      rep: _rep,
      configuration: _key,
      target,
      measurement: name,
      ...details
    } = rows[0].cell;
    const repetitions = rows.map(
      ({
        cell,
        completedAt,
        physicalRequests: _physical,
        retries: _retries,
        inputTokens: _input,
        outputTokens: _output,
        costPer1000: _cost,
        p50Ms: _median,
        p95Ms: _p95,
        ...value
      }) => {
        const { id, rep, configuration: _configuration, ...config } = cell;
        if (sha256(canonical(config)) !== key || id !== sha256(key + "/" + rep))
          throw Error("Changed cell identity");
        const result = validateReceipt(value);
        if (result.current)
          result.current.rows = JSON.parse(
            JSON.stringify(result.current.rows, (k, v) =>
              ["raw", "requests", "transcript", "stdout", "stderr", "messages"].includes(k)
                ? undefined
                : v,
            ),
          );
        return { rep, completedAt, result };
      },
    );
    return measurement.parse({
      schemaVersion: 1,
      mode: "scenario",
      complete: true,
      measurementSha: sha256(name),
      configuration: {
        ...details,
        provider: target.provider,
        model: target.model,
        targetSha: sha256(canonical(target)),
      },
      completedAt: repetitions
        .map((r) => r.completedAt)
        .sort()
        .at(-1),
      repetitions,
    });
  });
}

export function singleSummary(input: Record<string, unknown>) {
  const {
    agreement: _agreement,
    routingAgreement: _routing,
    effectAgreement: _effects,
    unanimous: _unanimous,
    perRep: _singleton,
    agreementDenominator: _denominator,
    fieldAgreement: _fields,
    unstable: _unstable,
    ...summary
  } = input;
  return summary;
}

// Each distinct case and exact nonempty summary needs one review. Keep every use.
export function pendingSummaries(rows: Record<string, any>[]) {
  const pairs = new Map<string, { caseId: string; summarySha: string; references: string[] }>();
  for (const row of rows) {
    if (!Array.isArray(row.summaries)) throw Error("Missing summary evidence");
    for (const [index, text] of row.summaries.entries()) {
      if (typeof text !== "string") throw Error("Invalid summary evidence");
      if (!text) continue;
      const key = canonical([row.id, text]);
      const item = pairs.get(key) ?? {
        caseId: row.id,
        summarySha: sha256(text),
        references: [] as string[],
      };
      if (row.reference) item.references.push(row.reference + "/summaries/" + index);
      pairs.set(key, item);
    }
  }
  return [...pairs.values()];
}
