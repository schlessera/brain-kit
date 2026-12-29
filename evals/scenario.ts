/** Classifier experiments with frozen inputs and no tuning during dispatch. */
import { subscriptions, subscriptionDispatch } from "./subscription";
import { extractionDispatch } from "./extraction";
import { discover, verifiedBytes } from "./catalog";
import { gate, metrics, type Label, type Row } from "./3445-propagation-triage/score";
import { sourceChanges } from "./3445-propagation-triage/changes";
import type { Case } from "./3445-propagation-triage/mechanics";
import { acceptsPropagation } from "../packages/core/src/lib/propagation-policy";
import type { FetchLike, JevChoiceAnswer } from "../packages/core/src/lib/jev";
import { measure, type Request } from "./wire";
import { incomplete, type Dispatch, type Plan } from "./matrix";

type Provider = { env: Record<string, string | undefined>; send: FetchLike };
export function scenarioDispatch(plan: Plan, provider: Provider | null): Dispatch {
  const home = discover().find((home) => home.sets.some((set) => set.issue === plan.issue));
  if (home && subscriptions.includes(plan.issue))
    return subscriptionDispatch(home, provider?.env ?? null);
  if (home && (plan.issue === 3434 || plan.issue === 4090))
    return extractionDispatch(home, plan.issue, provider);
  const set = home?.sets.find((set) => set.issue === plan.issue);
  if (!set || ![3445, 3452].includes(plan.issue))
    return async () =>
      incomplete("No frozen classifier request adapter for this case set", "unavailable");
  const policy = plan.issue === 3452,
    diff = plan.variant === "with-diff";
  const file = set.records.find((r) => r.path.includes("results-with-diff-") === diff)!;
  const original = JSON.parse(verifiedBytes(file).toString());
  const fixture = JSON.parse(verifiedBytes(set.cases[0]).toString());
  const cases: Case[] = fixture.cases.filter((c: Case) => c.split === "held-out");
  const requests: Request[] = [];
  for (const c of cases) {
    // The policy harness recorded exactly which production dry runs reached the client.
    if (policy) {
      const rows = original.attempts.filter(
        (a: { id: string; rep: number }) => a.id === c.id && a.rep === 0,
      );
      if (!rows.length) continue;
      const { state, questions } = rows[0].request;
      requests.push({ client: "core", caseId: c.id, body: { state, questions } });
    } else {
      requests.push({
        client: "core",
        caseId: c.id,
        body: {
          state: {
            observationDay: fixture.day,
            generationScope: c.scope,
            sources: c.sources,
            derivative: c.derivative,
            ...(diff ? { changesSinceReference: sourceChanges(c) } : {}),
          },
          questions: { currency: original.provenance.question },
        },
      });
    }
  }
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
    const answers = new Map(
      result.samples.map((s) => [s.caseId, s.answers as Record<string, JevChoiceAnswer>]),
    );
    if (policy) {
      result.scores = original.summaries.heldOut.map(
        (preset: { profile: string; minConfidence: number; crossChecks: boolean }) => {
          const accepted = cases.filter(
            (c) => answers.has(c.id) && acceptsPropagation(answers.get(c.id)!, preset),
          );
          const unsafe = accepted.filter((c) => c.gold !== "still_current").length;
          return {
            name: preset.profile,
            denominator: cases.length,
            accepted: accepted.length,
            unsafe,
            correct: accepted.length - unsafe,
            unavailable: cases.length - answers.size,
          };
        },
      );
    } else {
      const rows = cases.map((c) => {
        const answer = answers.get(c.id)!.currency;
        return gate(
          {
            id: c.id,
            split: c.split,
            rep: cell.rep,
            arm: "candidate",
            label: answer.choice as Label,
            confidence: answer.confidence,
            gold: c.gold,
            invalid: false,
            fallback: false,
          },
          original.calibration.floor,
        );
      });
      const score = metrics(rows);
      result.scores = [
        {
          name: "candidate",
          denominator: score.n,
          accepted: score.accepted,
          unsafe: score.falseAcknowledgements,
          correct: score.correct,
          unavailable: 0,
        },
      ];
    }
    return result;
  };
}
