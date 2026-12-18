import type { BudgetObservation, TurnBudgetReceipt } from "@schlessera/brain-ui-sdk/protocol";

/** Dollars with cents, or four places below a cent so a small charge never rounds to zero. */
export function usd(value: number): string {
  if (!Number.isFinite(value)) return "unknown";
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

/**
 * The Apify share of a turn receipt (#3307). `apifyUsd` is already inside
 * `costUsd`; without it a receipt that names Apify accounting as unavailable
 * means unknown spend, not zero.
 */
export function receiptApify(
  receipt: TurnBudgetReceipt | undefined,
  scope: BudgetObservation["scope"] = "turn",
):
  | { state: "none" }
  | { state: "unknown" }
  | { state: "known"; apifyUsd: number; inferenceUsd: number | null } {
  if (!receipt) return { state: "none" };
  if (receipt.coverage.includes("Apify accounting is unavailable")) return { state: "unknown" };
  const entry = receipt.scopes.find((item) => item.scope === scope);
  if (!entry || entry.apifyUsd === undefined) return { state: "none" };
  return {
    state: "known",
    apifyUsd: entry.apifyUsd,
    inferenceUsd:
      entry.costUsd === null
        ? null
        : Math.max(0, Math.round((entry.costUsd - entry.apifyUsd) * 1e6) / 1e6),
  };
}
