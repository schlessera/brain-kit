/**
 * The #922 set: its requests are production's, its labels answer every
 * question, and its scorer tells a right block from a wrong one. Keyless.
 */
import { describe, expect, test } from "bun:test";
import {
  labelAnswers,
  planOf,
  receiptScores,
  requestOf,
  score,
  type Case,
} from "../../evals/922-answer-blocks/score";
import {
  listing,
  loadCases,
  recordedAnswers,
  requestDigest,
} from "../../evals/922-answer-blocks/run";
import { sha256 } from "../../evals/catalog";
import {
  CANDIDATE_KINDS,
  planClassification,
  type ClassificationAnswers,
} from "../../packages/ui-sdk/src/classification/index";

const cases = loadCases();
const held = cases.filter((c) => c.split === "held-out");
const tuning = cases.filter((c) => c.split === "tuning");
const suffix = (id: string) => id.slice(id.lastIndexOf(".") + 1);
const agree = (list: Case[]) => new Map(list.map((c) => [c.id, labelAnswers(c)]));

describe("the cases", () => {
  test("the detection limit counts groups, never candidates that share one", async () => {
    const limits = listing(cases).filter((line) => line.includes("detectable"));
    expect(limits).toEqual([
      "  smallest detectable difference, 68 independent groups: 11.4 / 15.6 / 18.4 points at 0 / 2.5 / 5% lost",
    ]);
    const readme = await Bun.file(
      new URL("../../evals/922-answer-blocks/README.md", import.meta.url),
    ).text();
    expect(readme.split("\n").filter((line) => /^\| .* points \|$/.test(line))).toEqual([
      "| 68 groups | 11.4 points | 15.6 points | 18.4 points |",
    ]);
  });

  test("every request is what planClassification builds for the same text", () => {
    for (const c of cases) {
      const { state, questions } = planClassification([c.text])!.request;
      expect(requestOf(c)).toEqual({
        client: "server",
        caseId: c.id,
        body: { state, questions },
      });
      expect(`${c.id} ${requestDigest(c)}`).toBe(`${c.id} ${c.requestSha256}`);
      expect(planOf(c.text).candidates[0].candidate.kind as string).toBe(c.kind);
    }
  });

  test("every question asked has a label the question allows, and no other", () => {
    for (const c of cases) {
      const { questions } = planOf(c.text).request;
      expect(Object.keys(c.labels).sort()).toEqual(Object.keys(questions).map(suffix).sort());
      for (const [id, question] of Object.entries(questions)) {
        const label = c.labels[suffix(id)];
        if (label === null) continue;
        if (question.type === "noul") expect(typeof label).toBe("boolean");
        else expect(Object.keys(question.criteria)).toContain(label as string);
      }
      expect(c.labels.shape).not.toBeNull();
      expect(c.why.length).toBeGreaterThan(0);
    }
  });

  test("a label is moot exactly when the shape makes its question pointless", () => {
    const needs: Record<string, string> = {
      variant: "steps",
      tone: "quote",
      contact_kind: "contact",
    };
    for (const c of cases)
      for (const [name, label] of Object.entries(c.labels))
        expect(`${c.id} ${name} ${label === null}`).toBe(
          `${c.id} ${name} ${name in needs && c.labels.shape !== needs[name]}`,
        );
  });

  test.each([
    ["tuning", tuning],
    ["held-out", held],
  ] as const)("the %s split labels every kind, question and fixed option", (_, part) => {
    const fixed = new Map<string, Set<string>>();
    const used = new Map<string, Set<unknown>>();
    for (const c of part)
      for (const [id, question] of Object.entries(planOf(c.text).request.questions)) {
        const name = suffix(id).replace(/_\d+$/, "");
        // The options of these two are the candidate's own columns and keys.
        const options =
          question.type === "noul" || name === "recommended" || name === "subject"
            ? []
            : Object.keys(question.criteria);
        const key = `${c.kind} ${name}`;
        fixed.set(key, new Set([...(fixed.get(key) ?? []), ...options]));
        used.set(key, (used.get(key) ?? new Set()).add(c.labels[suffix(id)]));
      }
    expect(new Set(part.map((c) => c.kind))).toEqual(new Set<string>(CANDIDATE_KINDS));
    for (const [key, options] of fixed)
      for (const option of options)
        expect(`${key} ${option} ${used.get(key)!.has(option)}`).toBe(`${key} ${option} true`);
    expect(used.get("table criteria_first")).toEqual(new Set([true, false]));
    for (const own of ["table recommended", "kv_run subject"])
      expect(used.get(own)!.size).toBeGreaterThan(1);
  });

  test("the splits share no case, text or group", () => {
    for (const key of ["id", "text", "group"] as const) {
      const seen = new Set(tuning.map((c) => c[key]));
      expect(held.filter((c) => seen.has(c[key])).map((c) => c.id)).toEqual([]);
    }
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    expect(new Set(cases.map((c) => c.text)).size).toBe(cases.length);
  });

  test("every minimal pair disagrees about the outcome, inside one split", () => {
    const pairs = Map.groupBy(
      cases.filter((c) => c.traits.includes("minimal-pair")),
      (c) => c.group,
    );
    for (const [group, pair] of pairs) {
      expect(`${group} ${pair.length}`).toBe(`${group} 2`);
      expect(JSON.stringify(pair[0].labels)).not.toBe(JSON.stringify(pair[1].labels));
    }
  });
});

describe("the scorer", () => {
  test("answers that follow the labels score full marks", () => {
    const { swaps, questions } = score(held, agree(held));
    expect(swaps).toEqual({
      n: 80,
      wanted: 58,
      drawn: 58,
      right: 58,
      wrong: [],
      exact: 80,
      unanswered: 0,
    });
    for (const q of questions) expect([q.question, q.correct]).toEqual([q.question, q.n]);
  });

  /** Change one candidate's answers and score the whole split. */
  function changed(pick: (c: Case) => boolean, edit: (answers: ClassificationAnswers) => void) {
    const answers = agree(held);
    const c = held.find(pick)!;
    edit(answers.get(c.id)!);
    return { id: c.id, ...score(held, answers) };
  }
  const choose = (answers: ClassificationAnswers, name: string, choice: string, confidence = 1) => {
    answers[`p0c0.${name}`] = { type: "choice", choice, confidence, probabilities: {} };
  };
  const question = (s: ReturnType<typeof score>, name: string) =>
    s.questions.find((q) => q.question === name)!;

  test("a block drawn where markdown should stay is a wrong swap", () => {
    const s = changed(
      (c) => c.kind === "timed_list" && c.labels.shape === "plain",
      (a) => choose(a, "shape", "timeline"),
    );
    expect(s.swaps).toMatchObject({ drawn: 59, right: 58, wrong: [s.id], exact: 79 });
    expect(question(s, "shape")).toMatchObject({ n: 80, correct: 79, cleared: 80 });
  });

  test("the wrong kind of block is a wrong swap", () => {
    const s = changed(
      (c) => c.labels.shape === "timeline",
      (a) => choose(a, "shape", "schedule"),
    );
    expect(s.swaps).toMatchObject({ drawn: 58, right: 57, wrong: [s.id] });
  });

  test("a contact named after the wrong line is a wrong swap", () => {
    const s = changed(
      (c) => c.labels.shape === "contact",
      (a) => choose(a, "subject", "Works"),
    );
    expect(s.swaps).toMatchObject({ drawn: 58, right: 57, wrong: [s.id] });
  });

  test("a right answer under its line loses coverage, not precision", () => {
    const s = changed(
      (c) => c.labels.shape === "timeline",
      (a) => choose(a, "shape", "timeline", 0.59),
    );
    expect(s.swaps).toMatchObject({ drawn: 57, right: 57, wrong: [], exact: 79 });
    expect(question(s, "shape")).toMatchObject({ correct: 80, cleared: 79, clearedCorrect: 79 });
  });

  test("a wrong tone keeps the swap and spoils the exact outcome", () => {
    const s = changed(
      (c) => c.labels.tone === "teal",
      (a) => choose(a, "tone", "purple"),
    );
    expect(s.swaps).toMatchObject({ right: 58, wrong: [], exact: 79 });
    expect(question(s, "tone")).toMatchObject({ n: 11, moot: 5, correct: 10 });
  });

  test("a noul counts as yes only from its line", () => {
    const at = (noul: number) =>
      question(
        changed(
          (c) => c.labels.shape === "comparison",
          (a) => (a["p0c0.criteria_first"] = { type: "noul", noul }),
        ),
        "criteria_first",
      ).correct;
    expect([at(0.7), at(0.69)]).toEqual([16, 15]);
  });

  test("an unanswered case stays in every denominator", () => {
    const answers = agree(held);
    const plain = held.find((c) => c.labels.shape === "plain")!;
    answers.delete(plain.id);
    const s = score(held, answers);
    // Leaving markdown alone for want of an answer is not a right decision.
    expect(s.swaps).toMatchObject({ n: 80, unanswered: 1, exact: 79 });
    expect(question(s, "shape")).toMatchObject({ n: 80, correct: 79, unanswered: 1 });
    expect(receiptScores(cases, answers).find((r) => r.name === "held-out swaps")).toEqual({
      name: "held-out swaps",
      denominator: 80,
      correct: 58,
      accepted: 58,
      unsafe: 0,
      unavailable: 1,
    });
  });
});

describe("recorded answers", () => {
  const model = "ithaca-1";
  const c = held[0];
  const sample = {
    client: "server",
    question: "bundle",
    caseId: c.id,
    requestSha: sha256(JSON.stringify({ model, ...requestOf(c).body })),
    answers: labelAnswers(c),
    attempts: [],
    outcome: "answered",
    answeredModel: model,
    physicalRequests: 1,
    inputTokens: null,
    outputTokens: null,
    latencyMs: 1,
  };
  const report = (samples: unknown[], issue = 922) => ({
    mode: "scenario",
    rows: [{ cell: { issue, rep: 0, target: { model } }, status: "complete", samples }],
  });

  test("an answer to this exact request is read back under its model", () => {
    const [run] = recordedAnswers(report([sample]), cases);
    expect(run).toMatchObject({ model, rep: 0, mode: "scenario" });
    expect([...run.answers]).toEqual([[c.id, labelAnswers(c)]]);
  });

  test("a changed request, a repeated case, an unknown case and another set are refused", () => {
    const read = (samples: unknown[], issue?: number) => () =>
      recordedAnswers(report(samples, issue), cases);
    expect(read([{ ...sample, requestSha: "0".repeat(64) }])).toThrow("request mismatch");
    expect(read([sample, sample])).toThrow("Unexpected answer");
    expect(read([{ ...sample, caseId: "held-99" }])).toThrow("Unexpected answer");
    expect(read([sample], 3445)).toThrow("Not a recording of #922");
  });

  test("a request that failed is an unanswered case", () => {
    const [run] = recordedAnswers(report([{ ...sample, answers: null }]), cases);
    expect(score([c], run.answers).swaps).toMatchObject({ n: 1, drawn: 0, unanswered: 1 });
  });
});
