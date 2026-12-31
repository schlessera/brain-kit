/** Classifier experiments with frozen inputs and no tuning during dispatch. */
import { subscriptions, subscriptionDispatch } from "./subscription";
import { extractionDispatch } from "./extraction";
import { discover } from "./catalog";
import { propagation } from "./propagation";
import type { Row } from "./3445-propagation-triage/score";
import type { FetchLike } from "../packages/core/src/lib/jev";
import { measure } from "./wire";
import { incomplete, type Dispatch, type Plan } from "./matrix";

type Provider = { env: Record<string, string | undefined>; send: FetchLike };
export function scenarioDispatch(plan: Plan, provider: Provider | null): Dispatch {
  const home = discover().find((home) => home.sets.some((set) => set.issue === plan.issue));
  if (home && subscriptions.includes(plan.issue))
    return subscriptionDispatch(home, provider?.env ?? null);
  if (home && (plan.issue === 3434 || plan.issue === 4090))
    return extractionDispatch(home, plan.issue, provider);
  const set = home?.sets.find((set) => set.issue === plan.issue);
  if (set && (plan.issue === 1569 || plan.issue === 1579))
    return async () =>
      incomplete(
        "No frozen matrix dispatch for unmeasured fresh comparison #" +
          plan.issue +
          "; use the scenario harness",
        "unavailable",
      );
  if (!set || ![3445, 3452].includes(plan.issue))
    return async () =>
      incomplete("No frozen classifier request adapter for this case set", "unavailable");
  const { policy, original, requests, score } = propagation(set, plan.variant ?? "original");
  return async (cell, _, signal) => {
    if (
      cell.issue !== plan.issue ||
      cell.variant !== (plan.variant ?? "original") ||
      !requests.length
    )
      return incomplete("Mismatched scenario input");
    // Dry runs consume the stored answer to this exact case and repetition. They
    // never assign that observation to an alternate provider.
    let index = 0;
    const offline: FetchLike = async () => {
      const id = requests[index++].caseId;
      const match = (row: { id: string; rep: number }) => id === row.id && cell.rep === row.rep;
      const response = policy
        ? original.attempts.find(match)?.response
        : original.raw.find((r: Row) => r.arm === "candidate" && match(r))?.response;
      return Response.json(response ?? {});
    };
    if (!provider && cell.rep >= 3)
      return incomplete("Recorded fixture has three repetitions", "unavailable");
    const result = await measure(
      cell,
      signal,
      provider?.env ?? {},
      provider?.send ?? offline,
      requests,
      !provider,
    );
    if (result.status !== "complete") return result;
    result.scores = score(result.samples, cell.rep);
    return result;
  };
}
