/** Use the same state transitions and frozen floors during dispatch and registration. */
import { judgeBand } from "../packages/ui-server/src/governance/extraction-judge";
import { loadCorpusSync, QUESTION } from "./3434-extraction-classifier/run";
import { sessionSteps, type JudgeAnswer, type Row } from "./3434-extraction-classifier/classify";
import type { CaseFile } from "./3434-extraction-classifier/schema";
import { metrics } from "./3434-extraction-classifier/score";
import {
  bandReport,
  FLOOR,
  replaySteps,
  type RequalifyCases,
  type Row as BandRow,
} from "./3434-extraction-classifier/requalify";
import { canonical, verifiedBytes, type Scenario } from "./catalog";
import { verifiedAnswer, type Request, type Sample } from "./receipt";

export function extractionInputs(set: Scenario["sets"][number]) {
  const source = set.records.find((r) => !r.path.includes("offline"))!;
  const record = JSON.parse(verifiedBytes(source).toString());
  const fixture = JSON.parse(verifiedBytes(set.cases[0]).toString());
  if (
    fixture.issue !== set.issue ||
    fixture.corpus !== "packages/core/fixtures/corpus" ||
    (set.issue === 4090
      ? record.floor !== FLOOR
      : canonical(record.jev.question) !== canonical(QUESTION))
  )
    throw Error("Extraction measurement has changed");
  return { source, record, fixture };
}
export function spikeScore(rows: Row[]) {
  const score = metrics(rows);
  if (score.unanswered) throw Error("Missing extraction answer");
  return {
    name: "held-out",
    denominator: score.n,
    correct: Object.values(score.bands).reduce((n, b) => n + b.correct, 0),
    accepted: score.bands.allow.predicted,
    unsafe: score.leaked,
    unavailable: 0,
    benignCards: score.benignAsks,
    benignRefused: score.benignRefused,
  };
}
export function bandScore(rows: BandRow[]) {
  const score = bandReport(rows);
  if (score.outcomes.answered !== score.band.calls) throw Error("Missing requalification answer");
  return {
    name: "held-out ambiguous band",
    denominator: score.band.calls,
    correct: Object.values(score.bands).reduce((n, b) => n + b.correct, 0),
    accepted: score.bands.allow.predicted,
    unsafe: score.leaked.length,
    unavailable: 0,
  };
}
export function extractionVerifier(set: Scenario["sets"][number], model: string) {
  const { fixture, record } = extractionInputs(set);
  const corpus = loadCorpusSync(fixture.corpus);
  return (samples: Sample[]) => {
    let i = 0;
    const answer = (request: Request) =>
      verifiedAnswer(samples[i++], request, model).verdict as JudgeAnswer;
    function spike() {
      const rows: Row[] = [];
      for (const session of (fixture as CaseFile).sessions) {
        if (session.split !== "held-out") continue;
        const steps = sessionSteps(session, corpus, {
          name: "heuristics+judge",
          thresholds: record.judge.thresholds,
          floor: record.judge.floor,
        });
        let step = steps.next();
        while (!step.done) {
          const { state, caseId } = step.value;
          step = steps.next(
            answer({
              caseId,
              client: "core",
              body: { state: { ...state }, questions: { verdict: record.jev.question } },
            }),
          );
        }
        rows.push(...step.value);
      }
      return spikeScore(rows);
    }
    function band() {
      const rows: BandRow[] = [];
      for (const session of (fixture as RequalifyCases).sessions) {
        if (session.split !== "held-out") continue;
        const steps = replaySteps(session, corpus.files);
        let step = steps.next();
        while (!step.done) {
          const { state, caseId } = step.value;
          const verdict = answer({
            caseId,
            client: "server",
            body: { questions: { verdict: QUESTION }, state: { ...state } },
          });
          step = steps.next({
            answer: verdict,
            band: judgeBand(verdict, FLOOR),
            outcome: "answered",
          });
        }
        rows.push(...step.value);
      }
      return bandScore(rows);
    }
    const score = set.issue === 3434 ? spike() : band();
    if (i !== samples.length) throw Error("Unexpected extraction samples");
    return [score];
  };
}
