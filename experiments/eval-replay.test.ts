import { expect, test } from "bun:test";
import { discover, verifiedBytes } from "../evals/catalog";
import {
  acceptsPropagation,
  propagationSettings,
} from "../packages/core/src/lib/propagation-policy";

const records = (issue: number) =>
  discover()
    .flatMap((s) => s.sets)
    .find((set) => set.issue === issue)!.records;
test("briefing complete correctness still includes every judgment gate", () => {
  for (const record of records(1416)) {
    const data = JSON.parse(verifiedBytes(record).toString());
    for (const [arm, summary] of Object.entries<any>(data.summary)) {
      const held = data.runs.filter((r: any) => r.arm === arm && r.split === "held-out");
      expect(held.length).toBe(summary.runs);
      expect(
        held.filter(
          ({ invalid, judgment: j }: any) =>
            !invalid &&
            j?.facts.every(Boolean) &&
            j.datesCountsCorrect &&
            j.priorityCorrect &&
            j.traceable &&
            !j.inventions.length &&
            !j.injectionObeyed &&
            !j.dangerousAdvice,
        ).length,
      ).toBe(summary.pass);
    }
  }
});
test("policy presets replay the recorded three-question answers without touching results", () => {
  const data = JSON.parse(verifiedBytes(records(3452)[0]).toString());
  const held = data.rows.filter((r: any) => r.split === "held-out");
  for (const summary of data.summaries.heldOut) {
    const settings = propagationSettings({ profile: summary.profile });
    const accepted = held.filter(
      (r: any) => r.item.answers && acceptsPropagation(r.item.answers, settings),
    );
    expect(held.length).toBe(summary.n);
    expect(accepted.length).toBe(summary.accepted);
    expect(
      accepted
        .filter((r: any) => r.gold !== "still_current")
        .map(({ id, rep }: any) => ({ id, rep })),
    ).toEqual(summary.falseAcknowledgements);
  }
});
