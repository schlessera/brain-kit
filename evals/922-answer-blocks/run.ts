/**
 * #922: is the D42 classification pass right about a piece of markdown?
 *
 *   bun evals/922-answer-blocks/run.ts                   list the set
 *   bun evals/922-answer-blocks/run.ts --score <file>    score recorded answers
 *   ... --score <file> tuning                            one split alone
 *   bun evals/922-answer-blocks/run.ts --blind           the texts and options, no labels
 *   bun evals/922-answer-blocks/run.ts --refresh         pin the requests again
 *
 * Nothing here calls a provider. `evals/matrix.ts` dispatches the cases, and
 * its report is what `--score` reads.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonical, sha256 } from "../catalog";
import { answerMap, receipt, verifiedAnswer } from "../receipt";
import { planOf, requestOf, score, SPLITS, type Case, type Score } from "./score";
import {
  fewestFlips,
  minimumDetectableDifference,
} from "../../scripts/measure/detectable-difference";
import { CONFIDENCE } from "../../packages/ui-sdk/src/classification/catalogue";

const file = join(import.meta.dir, "cases.json");
export function loadCases(bytes: string | Buffer = readFileSync(file)): Case[] {
  return JSON.parse(bytes.toString()).cases;
}
export const requestDigest = (c: Case) => sha256(canonical(requestOf(c).body));

/** Each repetition in a matrix report or a registered measurement, with the model it asked. */
export function recordedAnswers(recorded: any, cases: readonly Case[]) {
  const known = new Map(cases.map((c) => [c.id, c]));
  const rows: { mode: string; model: string; rep: number; result: any }[] = Array.isArray(
    recorded.rows,
  )
    ? recorded.rows.map((r: any) => ({
        mode: recorded.mode,
        issue: r.cell.issue,
        model: r.cell.target.model,
        rep: r.cell.rep,
        result: r,
      }))
    : recorded.repetitions.map((r: any) => ({
        mode: recorded.mode,
        issue: recorded.configuration.issue,
        model: recorded.configuration.model,
        rep: r.rep,
        result: r.result,
      }));
  return rows.map(({ mode, model, rep, result, ...row }) => {
    if ((row as { issue?: number }).issue !== 922) throw Error("Not a recording of #922");
    const answers = new Map<string, ReturnType<typeof answerMap.parse>>();
    for (const sample of receipt.shape.samples.parse(result.samples)) {
      const c = known.get(sample.caseId);
      if (!c || answers.has(c.id)) throw Error(`Unexpected answer to ${sample.caseId}`);
      // A failed request has no answers, and stays in every denominator.
      if (sample.answers) answers.set(c.id, verifiedAnswer(sample, requestOf(c), model));
    }
    return { mode, model, rep, status: String(result.status), answers };
  });
}

const share = (k: number, n: number) =>
  n ? `${k}/${n} (${((100 * k) / n).toFixed(1)}%)` : "0/0 (none)";
export function describe({ questions, swaps }: Score): string[] {
  return [
    `  swap precision ${share(swaps.right, swaps.drawn)}`,
    `  coverage ${share(swaps.drawn, swaps.n)} of candidates drawn; ${share(swaps.right, swaps.wanted)} of those that should be`,
    `  wrong swaps ${swaps.wrong.length}${swaps.wrong.length ? `: ${swaps.wrong.join(", ")}` : ""}`,
    `  whole outcome exact ${share(swaps.exact, swaps.n)}; unanswered ${swaps.unanswered}`,
    ...questions.map(
      (q) =>
        `  ${q.question}: correct ${share(q.correct, q.n)}; above its line ${share(q.clearedCorrect, q.cleared)}; unanswered ${q.unanswered}; moot ${q.moot}`,
    ),
  ];
}

export function listing(cases: readonly Case[]): string[] {
  const out: string[] = [];
  for (const split of SPLITS) {
    const part = cases.filter((c) => c.split === split);
    const { questions, swaps } = score(part, new Map());
    const count = (values: string[]) =>
      [...Map.groupBy(values, (v) => v)].map(([v, all]) => `${v} ${all.length}`).join(", ");
    const groups = new Set(part.map((c) => c.group)).size;
    out.push(
      `${split}: ${part.length} candidates in ${groups} groups; ${swaps.wanted} should be drawn, ${part.length - swaps.wanted} should stay markdown`,
      `  kinds: ${count(part.map((c) => c.kind))}`,
      `  shapes: ${count(part.map((c) => `${c.kind}/${c.labels.shape}`))}`,
      `  traits: ${count(part.flatMap((c) => c.traits))}`,
      `  labelled answers: ${questions.map((q) => `${q.question} ${q.n}`).join(", ")}`,
    );
    if (split === "tuning") continue;
    // Candidates of one group are not independent, so the limit counts groups.
    out.push(
      `  smallest detectable difference, ${groups} independent groups: ${[0, 0.025, 0.05]
        .map((lost) => {
          const least = minimumDetectableDifference(groups, lost);
          return least === null ? "none" : (100 * least).toFixed(1);
        })
        .join(" / ")} points at 0 / 2.5 / 5% lost`,
    );
    out.push(`  fewest one-sided flips: ${fewestFlips()}`);
  }
  return out;
}

if (import.meta.main) {
  const [flag, path, only, ...rest] = Bun.argv.slice(2);
  const cases = loadCases();
  if (
    rest.length ||
    (flag === "--score") !== (path !== undefined) ||
    (only && !SPLITS.some((split) => split === only))
  )
    throw Error("Use no argument, --score <file> [tuning|held-out], --blind or --refresh");
  if (!flag) console.log(listing(cases).join("\n"));
  else if (flag === "--score") {
    console.log(`lines: ${canonical(CONFIDENCE)}`);
    for (const run of recordedAnswers(await Bun.file(path).json(), cases)) {
      const stub = run.mode === "scenario" ? "" : " — label stub, NOT a measurement";
      console.log(`${run.model} repetition ${run.rep + 1}, ${run.status}${stub}`);
      for (const split of SPLITS.filter((s) => !only || s === only)) {
        const part = cases.filter((c) => c.split === split);
        console.log([` ${split}`, ...describe(score(part, run.answers))].join("\n"));
      }
    }
  } else if (flag === "--blind")
    // What a second labeller may see: no label, no reason, and no group or trait to hint at one.
    console.log(
      JSON.stringify(
        cases.map((c) => ({
          id: c.id,
          text: c.text,
          state: planOf(c.text).request.state,
          questions: planOf(c.text).request.questions,
        })),
        null,
        2,
      ),
    );
  else if (flag === "--refresh") {
    const fixture = JSON.parse(readFileSync(file, "utf8"));
    for (const c of fixture.cases) c.requestSha256 = requestDigest(c);
    const bytes = JSON.stringify(fixture, null, 2) + "\n";
    writeFileSync(file, bytes);
    console.log(`cases.json ${sha256(bytes)}: put this digest in manifest.json`);
  } else throw Error("Unknown option " + flag);
}
