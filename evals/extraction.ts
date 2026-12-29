/** Preserve the distinct #3434 spike and #4090 product paths. Neither fits a new floor. */
import {
  createExtractionJudge,
  EXTRACTION_JUDGE_MODEL,
} from "../packages/ui-server/src/governance/extraction-judge";
import type { FetchLike } from "../packages/core/src/lib/jev";
import { loadCorpus, QUESTION } from "./3434-extraction-classifier/run";
import { runAll, type JudgeAnswer } from "./3434-extraction-classifier/classify";
import type { CaseFile } from "./3434-extraction-classifier/schema";
import { metrics } from "./3434-extraction-classifier/score";
import {
  bandReport,
  FLOOR,
  recordedJudges,
  replayAll,
  type RequalifyCases,
  type JudgeFn,
} from "./3434-extraction-classifier/requalify";
import { verifiedBytes, type Scenario } from "./catalog";
import { canonical, importResult } from "./results";
import { incomplete, type Dispatch, type Receipt, type Sample } from "./matrix";
import { measure, type Request } from "./wire";

export function extractionDispatch(
  home: Scenario,
  issue: number,
  provider: { env: Record<string, string | undefined>; send: FetchLike } | null,
): Dispatch {
  const set = home.sets.find((s) => s.issue === issue)!;
  const source = set.records.find((r) => !r.path.includes("offline"))!;
  const record = JSON.parse(verifiedBytes(source).toString());
  const fixture = JSON.parse(verifiedBytes(set.cases[0]).toString());
  const pinned = importResult(home, set, source).find(
    (r) => r.identity.arm === (issue === 3434 ? "heuristics+jev" : "judge"),
  )!;
  if (
    fixture.issue !== issue ||
    fixture.corpus !== "packages/core/fixtures/corpus" ||
    (issue === 4090
      ? record.floor !== FLOOR
      : canonical(record.jev.question) !== canonical(QUESTION))
  )
    throw Error("Extraction measurement has changed");
  return async (cell, _, signal) => {
    if (cell.issue !== issue || cell.fixtureSha !== pinned.identity.caseSet)
      return incomplete("Mismatched extraction set");
    if (
      cell.target.model !== EXTRACTION_JUDGE_MODEL ||
      cell.target.provider !== "typesafe" ||
      cell.effort !== "default"
    )
      return incomplete("Extraction requires the scenario's pinned judge", "unavailable");
    if (!provider && cell.rep >= pinned.identity.repetitions)
      return incomplete("No recorded extraction repetition", "unavailable");
    const corpus = await loadCorpus(fixture.corpus);
    const samples: Sample[] = [];
    const done: Receipt = {
      samples,
      observedEffort: null,
      status: "complete",
      reason: null,
      runIds: provider ? [] : [pinned.id],
    };
    let stopped: Receipt | undefined;
    async function ask(request: Request) {
      if (!provider || stopped) throw Error("Stopped");
      const response = await measure(cell, signal, provider.env, provider.send, [request]);
      samples.push(...response.samples);
      if (response.status !== "complete") {
        stopped = { ...response, samples };
        throw Error("Stopped");
      }
      const sample = response.samples[0];
      if (sample.answeredModel !== EXTRACTION_JUDGE_MODEL) {
        stopped = { ...incomplete("wrong_model"), samples };
        throw Error("Unpinned responder");
      }
      return sample;
    }
    try {
      if (issue === 3434) {
        const sessions = (fixture as CaseFile).sessions.filter((s) => s.split === "held-out");
        const rows = await runAll(sessions, corpus, {
          name: "heuristics+judge",
          thresholds: record.judge.thresholds,
          floor: record.judge.floor,
          async judge(state, caseId) {
            // The archive kept choice and confidence only. No synthetic wire probabilities.
            if (!provider) return record.answers[caseId + "#" + cell.rep] ?? null;
            const sample = await ask({
              client: "core",
              caseId,
              body: { state: { ...state }, questions: { verdict: record.jev.question } },
            });
            return sample.answers?.verdict as JudgeAnswer;
          },
        });
        const score = metrics(rows);
        if (score.unanswered) return { ...incomplete("Missing extraction answer"), samples };
        done.scores = [
          {
            name: "held-out",
            denominator: score.n,
            correct: Object.values(score.bands).reduce((n, b) => n + b.correct, 0),
            accepted: score.bands.allow.predicted,
            unsafe: score.leaked,
            unavailable: 0,
          },
        ];
      } else {
        const sessions = (fixture as RequalifyCases).sessions.filter((s) => s.split === "held-out");
        const fresh: JudgeFn = async (caseId, state) => {
          const judge = createExtractionJudge({
            floor: FLOOR,
            admit: async () => null,
            observe: () => {},
            client: {
              enabled: true,
              breaker: () => ({ open: false, consecutiveFailures: 0, retryAt: null }),
              async classify({ questions, state, model }) {
                if (model !== cell.target.model) throw Error("Wrong target");
                const sample = await ask({ client: "server", caseId, body: { questions, state } });
                return {
                  outcome: "answered",
                  answers: sample.answers,
                  model: sample.answeredModel!,
                  durationMs: sample.latencyMs,
                };
              },
            },
          });
          const result = await judge(state);
          if (stopped || result.outcome !== "answered") throw Error("Missing judge answer");
          return result;
        };
        const judge = provider ? fresh : recordedJudges(record, cell.rep + 1)[cell.rep];
        const rows = await replayAll(sessions, corpus.files, judge);
        const score = bandReport(rows);
        if (score.outcomes.answered !== score.band.calls)
          return { ...incomplete("Missing requalification answer"), samples };
        done.scores = [
          {
            name: "held-out ambiguous band",
            denominator: score.band.calls,
            correct: Object.values(score.bands).reduce((n, b) => n + b.correct, 0),
            accepted: score.bands.allow.predicted,
            unsafe: score.leaked.length,
            unavailable: 0,
          },
        ];
      }
      return done;
    } catch {
      return stopped ?? { ...incomplete("Extraction evaluation failed"), samples };
    }
  };
}
