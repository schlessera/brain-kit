/** Pure Activity rollup row mappers and cost aggregation, decoupled from store/env imports. */
import { isBillingMode, type BillingMode } from "@schlessera/brain-ui-sdk/protocol";
import type { PrincipalKind } from "../db/principals.js";
import {
  nullable,
  number,
  oneOf,
  rowShape,
  text,
} from "@schlessera/brain-common/internal/sqlite-rows";

export const SPAN_OUTCOMES = [
  "success",
  "error",
  "timeout",
  "cancelled",
  "denied",
  "interrupted",
] as const;
export type SpanOutcome = (typeof SPAN_OUTCOMES)[number];

export type SpanKind = "turn" | "tool" | "subagent" | "cron";
export type SpanOrigin = "session" | "cron" | "autonomous" | "compute";

/** Every principal kind; `satisfies` refuses a list that misses one. */
const PRINCIPAL_KINDS = Object.keys({
  owner: true,
  agent: true,
  ambient: true,
  system: true,
} satisfies Record<PrincipalKind, true>) as PrincipalKind[];

/** The stored columns that say where a run came from and how it ended. */
export const spanOrigin = oneOf("session", "cron", "autonomous", "compute");
export const spanOutcome = nullable(oneOf(...SPAN_OUTCOMES));

export function isPrincipalKind(value: unknown): value is PrincipalKind {
  return PRINCIPAL_KINDS.includes(value as PrincipalKind);
}

/** One `activity_run_rollups` row, snake→camel. */
export interface RunRollupRow {
  runId: string;
  origin: SpanOrigin;
  name: string;
  sessionId: string | null;
  jobName: string | null;
  principalId: string | null;
  principalLabel: string | null;
  principalKind: PrincipalKind | null;
  startedAt: number;
  endedAt: number | null;
  outcome: SpanOutcome | null;
  durationMs: number | null;
  spanCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheCreationTokens: number | null;
  costUsd: number | null;
  /**
   * What the run actually cost, frozen at first computation (migration 010):
   * 0 for subscription-billed work regardless of tokens, priced usage for
   * api-billed. NULL = unknown, 0 = genuinely free.
   */
  effectiveCostUsd: number | null;
  /** Billing classification behind `effectiveCostUsd`; NULL = unknown. */
  billingMode: BillingMode | null;
  /** True when the effective cost was computed from estimated rates. */
  pricingEstimate: boolean | null;
  failureReason: string | null;
  detailPruned: boolean;
}

/** One `activity_run_rollups` row. */
export interface RunRollupDbRow {
  run_id: string;
  origin: SpanOrigin;
  name: string;
  session_id: string | null;
  job_name: string | null;
  started_at: number;
  ended_at: number | null;
  outcome: SpanOutcome | null;
  duration_ms: number | null;
  span_count: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cost_usd: number | null;
  failure_reason: string | null;
  detail_pruned: number;
  effective_cost_usd: number | null;
  billing_mode: string | null;
  pricing_estimate: number | null;
  principal_id: string | null;
  principal_label: string | null;
  principal_kind: string | null;
}

export const runRollupRow = rowShape<RunRollupDbRow>("run rollup", {
  run_id: text,
  origin: spanOrigin,
  name: text,
  session_id: nullable(text),
  job_name: nullable(text),
  started_at: number,
  ended_at: nullable(number),
  outcome: spanOutcome,
  duration_ms: nullable(number),
  span_count: number,
  input_tokens: nullable(number),
  output_tokens: nullable(number),
  cache_read_tokens: nullable(number),
  cache_creation_tokens: nullable(number),
  cost_usd: nullable(number),
  failure_reason: nullable(text),
  detail_pruned: number,
  effective_cost_usd: nullable(number),
  // Text, not a closed set: `rowToRunRollup` reads an unknown mode or kind as unknown.
  billing_mode: nullable(text),
  pricing_estimate: nullable(number),
  principal_id: nullable(text),
  principal_label: nullable(text),
  principal_kind: nullable(text),
});

/** The one snake→camel mapper for rollup rows — every reader shares it. */
export function rowToRunRollup(r: RunRollupDbRow): RunRollupRow {
  return {
    runId: r.run_id,
    origin: r.origin,
    name: r.name,
    sessionId: r.session_id,
    jobName: r.job_name,
    principalId: r.principal_id ?? null,
    principalLabel: r.principal_label ?? null,
    principalKind: isPrincipalKind(r.principal_kind) ? r.principal_kind : null,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    outcome: r.outcome,
    durationMs: r.duration_ms,
    spanCount: r.span_count,
    inputTokens: r.input_tokens,
    outputTokens: r.output_tokens,
    cacheReadTokens: r.cache_read_tokens,
    cacheCreationTokens: r.cache_creation_tokens,
    costUsd: r.cost_usd,
    effectiveCostUsd: r.effective_cost_usd ?? null,
    // Migration 010 CHECKs this column, but a row written around them (older
    // binary, manual edit) must degrade to unknown, never to a wrong mode.
    billingMode: isBillingMode(r.billing_mode) ? r.billing_mode : null,
    pricingEstimate: r.pricing_estimate == null ? null : r.pricing_estimate === 1,
    failureReason: r.failure_reason,
    detailPruned: r.detail_pruned === 1,
  };
}

/**
 * Sum-of-KNOWNS over effective costs: unknown (NULL) rows contribute nothing
 * to the sum and are counted instead, so no aggregate can pass an unknown off
 * as $0 (AE3). One definition for every reader that folds rollup rows.
 */
export function sumEffectiveCost(rows: Array<{ effectiveCostUsd: number | null }>): {
  effectiveCostUsd: number;
  unpricedRuns: number;
} {
  let effectiveCostUsd = 0;
  let unpricedRuns = 0;
  for (const row of rows) {
    if (row.effectiveCostUsd === null) unpricedRuns += 1;
    else effectiveCostUsd += row.effectiveCostUsd;
  }
  return { effectiveCostUsd, unpricedRuns };
}
