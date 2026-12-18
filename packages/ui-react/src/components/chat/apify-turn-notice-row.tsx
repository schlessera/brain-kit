import type { TurnBudgetReceipt } from "@schlessera/brain-ui-sdk/protocol";
import { ApifyTurnNotice, useApifyTurn } from "./apify-turn-cost.js";

/** Lazy-loaded Apify turn notice mounted only when a turn carries Apify spend or unknown accounting. */
export function ApifyTurnNoticeRow({
  budget,
  sessionId,
  turnId,
}: {
  budget: TurnBudgetReceipt | undefined;
  sessionId: string | null | undefined;
  turnId: string | undefined;
}) {
  const apify = useApifyTurn(budget, sessionId, turnId);
  return <ApifyTurnNotice state={apify} />;
}
