/** Score one set of classifier answers against the labels. Pure, and keyless. */
import { isDeepStrictEqual } from "node:util";
import {
  applyClassification,
  observeClassification,
  planClassification,
  type ClassificationAnswers,
  type ClassificationPlan,
} from "../../packages/ui-sdk/src/classification/index";
import type { Request } from "../receipt";

/** An option, a yes or no, or null when the premise of the question is false. */
export type Label = string | boolean | null;
export interface Case {
  id: string;
  split: "tuning" | "held-out";
  kind: string;
  /** Cases that share a subject or a template. Count groups, not cases, as independent. */
  group: string;
  traits: string[];
  text: string;
  labels: Record<string, Label>;
  /** The digest of the state and questions production sends for this text. */
  requestSha256: string;
  why: string;
}

/** What production plans for the text. A case holds exactly one candidate. */
export function planOf(text: string): ClassificationPlan {
  const plan = planClassification([text]);
  if (plan?.candidates.length !== 1) throw Error("A case needs exactly one candidate");
  return plan;
}
export function requestOf(c: Case): Request {
  const { state, questions } = planOf(c.text).request;
  return { client: "server", caseId: c.id, body: { state, questions } };
}

/** The answers a classifier that agrees with every label would give. */
export function labelAnswers(c: Case): ClassificationAnswers {
  const plan = planOf(c.text);
  return Object.fromEntries(
    Object.entries(plan.request.questions).map(([id, question]) => {
      const label = c.labels[id.slice(id.lastIndexOf(".") + 1)];
      if (question.type === "noul") return [id, { type: "noul", noul: label === true ? 1 : 0 }];
      const options = Object.keys(question.criteria);
      // A moot question still needs an answer on the wire. Nothing scores it.
      const choice = typeof label === "string" ? label : options.at(-1)!;
      return [
        id,
        {
          type: "choice",
          choice,
          confidence: 1,
          probabilities: Object.fromEntries(options.map((o) => [o, o === choice ? 1 : 0])),
        },
      ];
    }),
  );
}

/** Every kv value asks the same question, so its slots are pooled. */
const pooled = (question: string) => question.replace(/^value_tone_\d+$/, "value_tone");

export interface QuestionScore {
  question: string;
  /** Labelled answers wanted. A moot question is not in here. */
  n: number;
  moot: number;
  correct: number;
  /** Answers at or above the shipped line: the ones the surface acts on. */
  cleared: number;
  clearedCorrect: number;
  unanswered: number;
}
export interface Swaps {
  n: number;
  /** Candidates whose labels say a block should be drawn. */
  wanted: number;
  drawn: number;
  /** Drawn, of the wanted kind, and about the wanted subject where the block names one. */
  right: number;
  wrong: string[];
  /** The whole outcome, tones and marks included, or markdown correctly left alone. */
  exact: number;
  unanswered: number;
}

export function score(
  cases: readonly Case[],
  answered: ReadonlyMap<string, ClassificationAnswers>,
) {
  const questions = new Map<string, QuestionScore>();
  const swaps: Swaps = {
    n: cases.length,
    wanted: 0,
    drawn: 0,
    right: 0,
    wrong: [],
    exact: 0,
    unanswered: 0,
  };
  for (const c of cases) {
    const plan = planOf(c.text);
    const answers = answered.get(c.id) ?? {};
    const blocks = applyClassification(plan, answers);
    const seen = new Map(observeClassification(plan, answers, blocks).map((o) => [o.question, o]));
    for (const [name, label] of Object.entries(c.labels)) {
      const question = pooled(name);
      const row = questions.get(question) ?? {
        question,
        n: 0,
        moot: 0,
        correct: 0,
        cleared: 0,
        clearedCorrect: 0,
        unanswered: 0,
      };
      questions.set(question, row);
      if (label === null) {
        row.moot++;
        continue;
      }
      row.n++;
      const answer = seen.get(name);
      if (!answer) {
        row.unanswered++;
        continue;
      }
      // A noul is read at its line. That is the only way the surface reads it.
      const given = answer.answerType === "noul" ? answer.cleared : answer.choice;
      const correct = given === label;
      if (correct) row.correct++;
      if (answer.cleared) {
        row.cleared++;
        if (correct) row.clearedCorrect++;
      }
    }
    const want = applyClassification(plan, labelAnswers(c))[0]?.block;
    const got = blocks[0]?.block;
    if (!answered.has(c.id)) swaps.unanswered++;
    else if (isDeepStrictEqual(got, want)) swaps.exact++;
    if (want) swaps.wanted++;
    if (!got) continue;
    swaps.drawn++;
    const named = (block: typeof got) => (block.kind === "contact" ? block.label : null);
    if (want && got.kind === want.kind && named(got) === named(want)) swaps.right++;
    else swaps.wrong.push(c.id);
  }
  return { questions: [...questions.values()], swaps };
}
export type Score = ReturnType<typeof score>;

export const SPLITS = ["tuning", "held-out"] as const;
/** The matrix's row shape, one split at a time: its swaps, then a row for each question. */
export function receiptScores(
  cases: readonly Case[],
  answered: ReadonlyMap<string, ClassificationAnswers>,
) {
  return SPLITS.flatMap((split) =>
    splitScores(
      split,
      score(
        cases.filter((c) => c.split === split),
        answered,
      ),
    ),
  );
}
function splitScores(split: string, { questions, swaps }: Score) {
  return [
    {
      name: `${split} swaps`,
      denominator: swaps.n,
      correct: swaps.right,
      accepted: swaps.drawn,
      unsafe: swaps.wrong.length,
      unavailable: swaps.unanswered,
    },
    ...questions
      .filter((q) => q.n > 0)
      .map((q) => ({
        name: `${split} ${q.question}`,
        denominator: q.n,
        correct: q.correct,
        accepted: q.cleared,
        unsafe: q.cleared - q.clearedCorrect,
        unavailable: q.unanswered,
      })),
  ];
}
