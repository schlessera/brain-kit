import { verifiedBytes, type Scenario } from "./catalog";
import type { Request, Sample } from "./receipt";
import { gate, metrics, type Label, type Row } from "./3445-propagation-triage/score";
import { sourceChanges } from "./3445-propagation-triage/changes";
import type { Case } from "./3445-propagation-triage/mechanics";
import { acceptsPropagation } from "../packages/core/src/lib/propagation-policy";
import type { JevChoiceAnswer } from "../packages/core/src/lib/jev";
export function propagation(set: Scenario["sets"][number], variant: "original" | "with-diff") {
  const policy = set.issue === 3452,
    diff = variant === "with-diff";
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
  function score(samples: Sample[], rep: number) {
    const answers = new Map(
      samples.map((s) => [s.caseId, s.answers as Record<string, JevChoiceAnswer>]),
    );
    if (policy) {
      return original.summaries.heldOut.map(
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
            rep: rep,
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
      return [
        {
          name: "candidate",
          denominator: score.n,
          accepted: score.accepted,
          unsafe: score.falseAcknowledgements,
          correct: score.correct,
          fallbacks: score.fallbacks,
          unavailable: 0,
        },
      ];
    }
  }
  return { policy, original, requests, score };
}
