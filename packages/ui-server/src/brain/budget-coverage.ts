import type { TurnBudgetReceipt } from "@schlessera/brain-ui-sdk/protocol";

/** Exact pre-compute wording for providers and clients that have not opted in. */
export const TURN_BUDGET_COVERAGE =
  "Built-in inference and relayed brain CLI providers; other provider and tool spend is not metered" as const;
/** With an Apify ledger wired and read: its admitted liability counts too (#3307). */
export const TURN_BUDGET_APIFY_COVERAGE =
  "Built-in inference, relayed brain CLI providers and Apify runs this host admitted; other provider and tool spend is not metered" as const;
/** With an Apify ledger wired but unreadable: its spend is unknown, never zero, and not counted. */
export const TURN_BUDGET_APIFY_UNAVAILABLE_COVERAGE =
  "Built-in inference and relayed brain CLI providers; Apify accounting is unavailable, so Apify spend is not counted; other provider and tool spend is not metered" as const;

/** Preserve each Apify distinction when any scope counts a hosted job (#3349). */
export const computeCoverage = {
  [TURN_BUDGET_COVERAGE]:
    "Built-in inference, relayed brain CLI providers and hosted compute jobs; other provider and tool spend is not metered",
  [TURN_BUDGET_APIFY_COVERAGE]:
    "Built-in inference, relayed brain CLI providers, hosted compute jobs and Apify runs this host admitted; other provider and tool spend is not metered",
  [TURN_BUDGET_APIFY_UNAVAILABLE_COVERAGE]:
    "Built-in inference, relayed brain CLI providers and hosted compute jobs; Apify accounting is unavailable, so Apify spend is not counted; other provider and tool spend is not metered",
} as const satisfies Record<string, TurnBudgetReceipt["coverage"]>;

const legacy = new Map<string, TurnBudgetReceipt["coverage"]>(
  Object.entries(computeCoverage).map(([before, after]) => [
    after,
    before as TurnBudgetReceipt["coverage"],
  ]),
);

/** Project a copy only when necessary. Older receipts stay exactly as stored. */
export function legacyBudget(receipt: TurnBudgetReceipt): TurnBudgetReceipt {
  const coverage = legacy.get(receipt.coverage);
  return coverage ? { ...receipt, coverage } : receipt;
}
