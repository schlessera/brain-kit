import type { BillingMode } from "@schlessera/brain-ui-sdk/protocol";

/**
 * THE effective-cost glyph — one three-state rule so no surface ever renders
 * an unknown cost as $0.00 (AE3): absent/NULL is "—" (we don't know), 0 is
 * "subbed" when the run was subscription-billed and "free" otherwise (a
 * genuinely zero-rate model, e.g. an OpenRouter free tier), positive is
 * dollars, "~"-prefixed when computed from estimated rates. Sub-cent costs
 * floor at "<$0.01" rather than rounding down to a zero look-alike.
 *
 * The zero split matters: a seat plan absorbing the run and a model that
 * costs nothing are both $0 additive, but only one of them stays $0 once the
 * subscription is cancelled.
 */
export function formatEffectiveCost(
  costUsd: number | null | undefined,
  estimate?: boolean,
  billingMode?: BillingMode | null,
): string {
  if (costUsd === null || costUsd === undefined) return "—";
  if (costUsd === 0) return billingMode === "subscription" ? "subbed" : "free";
  const amount = costUsd < 0.005 ? "<$0.01" : `$${costUsd.toFixed(2)}`;
  return estimate ? `~${amount}` : amount;
}

/**
 * An aggregate's effective-cost sum. Sums exclude unknown-cost runs, so a
 * nonzero `unpricedRuns` makes the number a floor ("≥ $X"), never a total.
 * A known sub-cent sum floors at "<$0.01" like the per-run glyph — only an
 * exact 0 (genuinely nothing to add up) renders "$0.00" (AE3).
 */
export function formatAggregateCost(effectiveUsd: number, unpricedRuns: number): string {
  const amount =
    effectiveUsd > 0 && effectiveUsd < 0.005 ? "<$0.01" : `$${effectiveUsd.toFixed(2)}`;
  return unpricedRuns > 0 ? `≥ ${amount}` : amount;
}

/**
 * A run row's cost text, three-way on `effectiveCostUsd`: ABSENT means a
 * pre-pricing server never sent the field — fall back to the original
 * list-cost rendering (a positive `costUsd`, else nothing) instead of
 * claiming unknown; explicit null means THIS server computed "unknown" and
 * renders the em dash; a number goes through `formatEffectiveCost` (AE3).
 */
export function runCostText(run: {
  costUsd: number | null;
  effectiveCostUsd?: number | null;
  pricingEstimate?: boolean;
  billingMode?: BillingMode | null;
}): string | null {
  if (run.effectiveCostUsd === undefined) {
    return run.costUsd !== null && run.costUsd > 0 ? `$${run.costUsd.toFixed(2)}` : null;
  }
  return formatEffectiveCost(run.effectiveCostUsd, run.pricingEstimate, run.billingMode);
}

/**
 * The digest card's cost clause (no leading separator), effective-only, or
 * null for "say nothing". A digest persisted before pricing shipped carries
 * neither new field and keeps its old list-cost clause.
 */
export function digestCostClause(digest: {
  costUsd: number;
  effectiveCostUsd?: number;
  unpricedRuns?: number;
}): string | null {
  if (digest.effectiveCostUsd === undefined) {
    return digest.costUsd > 0 ? `$${digest.costUsd.toFixed(2)} spent` : null;
  }
  const unpriced = digest.unpricedRuns ?? 0;
  const qualifier = unpriced > 0 ? ` (${unpriced} unpriced)` : "";
  if (digest.effectiveCostUsd > 0) {
    return `${formatAggregateCost(digest.effectiveCostUsd, unpriced)} spent${qualifier}`;
  }
  // Known-zero spend: nothing to add up, but the unknowns still get named.
  if (unpriced > 0) return `${unpriced} unpriced`;
  return "free";
}
