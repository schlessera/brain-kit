/** Classifier experiments with frozen inputs and no tuning during dispatch. */
import { subscriptions, subscriptionDispatch } from "./subscription";
import { extractionDispatch } from "./extraction";
import { discover, verifiedBytes, type Scenario } from "./catalog";
import { propagation } from "./propagation";
import type { Row } from "./3445-propagation-triage/score";
import type { FetchLike } from "../packages/core/src/lib/jev";
import { measure } from "./wire";
import { labelAnswers, receiptScores, requestOf, type Case } from "./922-answer-blocks/score";
import { answerMap } from "./receipt";
import { incomplete, type Dispatch, type Plan } from "./matrix";

type Provider = { env: Record<string, string | undefined>; send: FetchLike };
export function scenarioDispatch(plan: Plan, provider: Provider | null): Dispatch {
  const home = discover().find((home) => home.sets.some((set) => set.issue === plan.issue));
  if (home && subscriptions.includes(plan.issue))
    return subscriptionDispatch(home, provider?.env ?? null);
  if (home && (plan.issue === 3434 || plan.issue === 4090))
    return extractionDispatch(home, plan.issue, provider);
  const set = home?.sets.find((set) => set.issue === plan.issue);
  if (set?.issue === 922) return answerBlockDispatch(set, provider);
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

/** What a dry run reports as its model. No measurement can answer to this name. */
export const LABEL_STUB = "label-stub";
/**
 * Every candidate of #922, through the client the server uses, with one score
 * for each split. No model has answered them yet, so a dry run answers from the labels: it proves the
 * requests and the scorer, and its perfect score says nothing about a model.
 */
function answerBlockDispatch(set: Scenario["sets"][number], provider: Provider | null): Dispatch {
  const cases: Case[] = JSON.parse(verifiedBytes(set.cases[0]).toString()).cases;
  const requests = cases.map(requestOf);
  return async (cell, _, signal) => {
    if (cell.issue !== 922 || cell.variant !== "original")
      return incomplete("Mismatched scenario input");
    let index = 0;
    const offline: FetchLike = async () =>
      Response.json({ model: LABEL_STUB, answers: labelAnswers(cases[index++]) });
    const result = await measure(
      cell,
      signal,
      provider?.env ?? {},
      provider?.send ?? offline,
      requests,
      !provider,
    );
    if (result.status !== "complete") return result;
    const answers = new Map(result.samples.map((s) => [s.caseId, answerMap.parse(s.answers)]));
    result.scores = receiptScores(cases, answers);
    return result;
  };
}
