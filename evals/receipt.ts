/** Structured scenario evidence. Keep private plans and raw CLI traces outside Git. */
import { z } from "zod";
import { sha256, canonical } from "./catalog";
import type { matrix } from "./matrix";
const label = z.string().trim().min(1);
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
            s.physicalRequests !== s.attempts.length ||
            s.attempts.at(-1)?.answeredModel !== s.answeredModel,
        )
      )
        ctx.addIssue({ code: "custom", message: "Invalid or replayed measurement" });
    }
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
