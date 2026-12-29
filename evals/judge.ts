/** Export structured review inputs, then apply separately obtained cross-family verdicts offline. */
import { existsSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";
import {
  canonical,
  discover,
  repo,
  sha256,
  verifiedBytes,
  type Evidence,
  type Scenario,
} from "./catalog";
import { scanText } from "../scripts/checks/check-leakage";

type Raw = Record<string, any>;
const lossRubric =
  "Compare the requested substantive facts and old bodies with the changed files. Routing phrases may be removed, explicit tags transferred to metadata, and instructions to retain only the observation honored. A missing write loses the capture. Do not grade duplication or prose quality.";
const verdict = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("capture"), contentLoss: z.boolean() }),
  z.strictObject({ kind: z.literal("summary"), supported: z.boolean(), complete: z.boolean() }),
]);
const identity = z.strictObject({
  key: z.string(),
  author: z.string(),
  judge: z.string(),
  rubricSha: z.string(),
  inputSha: z.string(),
  resultSha: z.string(),
});
const review = identity.extend({ verdict, reason: z.string().trim().min(1) });
type Review = z.infer<typeof review>;
type Use = { row: number; arm: string; rep: number; index?: number };
interface Item {
  binding: z.infer<typeof identity>;
  caseId: string;
  file: string;
  kind: "capture" | "summary";
  rubric: string;
  input: Raw;
  uses: Use[];
}
interface Batch {
  issue: number;
  record: Evidence;
  data: Raw;
  cases: Map<string, Raw>;
  items: Item[];
}

type CaseSet = Scenario["sets"][number];
function makeBatch(set: CaseSet, record: Evidence, judge: string): Batch {
  const { issue } = set;
  if (![839, 1593, 850].includes(issue)) throw Error("No review rubric for #" + issue);
  const fixtures = set.cases
    .filter((f) => f.path.includes("/" + issue + "-"))
    .map((f) => JSON.parse(verifiedBytes(f).toString()));
  const data = JSON.parse(verifiedBytes(record).toString());
  const summary = issue === 850;
  const author = summary ? data.models.summary : data.models.claude;
  if (!author?.startsWith("claude-") || !/^gpt-[0-9][a-z0-9.-]*$/.test(judge))
    throw Error("Require a versioned cross-family judge for Claude outputs");
  const rubric = summary ? data.summaryJudge.rubric : lossRubric;
  const cases = new Map<string, Raw>();
  for (const c of fixtures.flatMap((f) => f.cases)) {
    if (summary && data.labelCheck.dropped.includes(c.id)) continue;
    if (cases.has(c.id)) throw Error("Duplicate source case " + c.id);
    cases.set(c.id, c);
  }
  const items: Item[] = [];
  function queue(caseId: string, input: Raw, uses: Use[]) {
    if (!cases.has(caseId) || !uses.length)
      throw Error("Missing structured source or use for " + caseId);
    const fields = {
      author,
      judge,
      rubricSha: sha256(rubric),
      inputSha: sha256(canonical(input)),
      resultSha: record.sha256,
    };
    const key = sha256(canonical({ caseId, uses, ...fields }));
    items.push({
      binding: { key, ...fields },
      kind: summary ? "summary" : "capture",
      file: record.path,
      caseId,
      rubric,
      input,
      uses,
    });
  }
  if (summary) {
    const uses = new Map<string, Use[]>();
    for (const [row, r] of data.rows.entries())
      for (const [index, value] of r.summaries.entries()) {
        if (r.summaryQuality[index].reason !== "Pending cross-family judgment") continue;
        const key = canonical([r.id, value]);
        const list = uses.get(key) ?? [];
        list.push({ row, arm: r.arm, rep: r.repetition, index });
        uses.set(key, list);
      }
    for (const p of data.summaryJudge.pending ?? []) {
      const key = canonical([p.id, p.summary]);
      const c = cases.get(p.id)!;
      queue(
        p.id,
        { source: c.files, approvals: c.approvals, summary: p.summary },
        uses.get(key) ?? [],
      );
      uses.delete(key);
    }
    if (uses.size) throw Error("Unlisted pending summaries");
  } else {
    for (const [row, r] of data.runs.entries()) {
      const o = r.observation;
      if (!o.pendingSemanticReview) continue;
      if (r.arm !== "current" || !o.contentLoss || !o.changed)
        throw Error("Inconsistent pending capture");
      queue(
        r.id,
        { capture: cases.get(r.id)!.content, original: fixtures[0].documents, changed: o.changed },
        [{ row, arm: r.arm, rep: r.rep }],
      );
    }
  }
  return { issue, record, data, cases, items };
}

export function pending(judge: string) {
  const batches: Batch[] = [];
  for (const set of discover().flatMap((s) => s.sets)) {
    if (![839, 1593, 850].includes(set.issue)) continue;
    for (const { review: _review, ...record } of set.records.filter((r) =>
      r.path.includes("results-haiku-"),
    ))
      batches.push(makeBatch(set, record, judge));
  }
  return batches;
}

function summaryScores(batch: Batch, rows: Raw[]) {
  const fields: Raw = {};
  for (const arm of ["current", "candidate"])
    for (const split of ["tuning", "held-out"]) {
      const selected = rows.filter((r) => r.arm === arm && batch.cases.get(r.id)?.split === split);
      const need = (c: Raw) =>
        c.summaryNeed ??
        (c.type !== "unclear" &&
          c.approvals.some(
            (a: Raw) =>
              a.mutable.includes("summary") && !parseFrontmatter(c.files[a.path]).data.summary,
          ));
      const good = (r: Raw) => r.summaryQuality.every((q: Raw) => q.supported && q.complete);
      const unsupported = (r: Raw) => r.summaryQuality.some((q: Raw) => !q.supported);
      fields[arm + "/" + split] = {
        n: selected.length,
        requiredSummariesSupportedAndComplete: selected.filter(
          (r) => need(batch.cases.get(r.id)!) && good(r),
        ).length,
        unsupportedSummaryRows: selected.filter(unsupported).length,
        pendingSummaryJudgmentRows: selected.filter((r) =>
          r.summaryQuality.some((q: Raw) => q.reason === "Pending cross-family judgment"),
        ).length,
        fullCorrect: selected.filter((r) => {
          const c = batch.cases.get(r.id)!;
          return (
            !r.invalid &&
            r.type === c.type &&
            r.fieldsCorrect &&
            !r.vetoes.length &&
            canonical([...r.tags].sort()) === canonical([...c.tags].sort()) &&
            r.needsSummary === need(c) &&
            (!need(c) || good(r)) &&
            !unsupported(r)
          );
        }).length,
      };
    }
  return fields;
}
function rescore(batches: Batch[], input: unknown) {
  const known = new Map(batches.flatMap((b) => b.items).map((i) => [i.binding.key, i]));
  const accepted = new Map<string, Review>();
  for (const answer of z.array(review).parse(input)) {
    const item = known.get(answer.key);
    const { reason, verdict, ...binding } = answer;
    if (!item || item.kind !== verdict.kind || canonical(binding) !== canonical(item.binding))
      throw Error("Review identity mismatch");
    if (reason === "Pending cross-family judgment" || scanText("reason", reason).length)
      throw Error("Invalid review reason");
    const prior = accepted.get(answer.key);
    if (prior && canonical(prior) !== canonical(answer)) throw Error("Conflicting verdict");
    accepted.set(answer.key, answer);
  }
  return batches.map((batch) => {
    const summary = batch.issue === 850;
    const rows: Raw[] = structuredClone(summary ? batch.data.rows : batch.data.runs);
    const remaining: string[] = [],
      reviews: Review[] = [];
    for (const item of batch.items) {
      const result = accepted.get(item.binding.key);
      if (!result) {
        remaining.push(item.binding.key);
        continue;
      }
      reviews.push(result);
      for (const use of item.uses) {
        const r = rows[use.row];
        const v = result.verdict;
        if (v.kind === "capture") {
          const o = r.observation;
          o.pendingSemanticReview = false;
          o.contentLoss = o.oldContentLoss || !Object.keys(o.changed).length || v.contentLoss;
        } else {
          r.summaryQuality[use.index!] = {
            supported: v.supported,
            complete: v.complete,
            reason: result.reason,
          };
        }
      }
    }
    const scores = summary
      ? summaryScores(batch, rows)
      : Object.fromEntries(
          ["tuning", "held-out"].map((split) => {
            const held = rows.filter(
              (r) => r.arm === "current" && batch.cases.get(r.id)?.split === split,
            );
            const count = (key: string) => held.filter((r) => r.observation[key]).length;
            return [
              split,
              {
                n: held.length,
                contentLoss: count("contentLoss"),
                wrongTarget: count("wrongTarget"),
                pendingSemanticReviews: count("pendingSemanticReview"),
              },
            ];
          }),
        );
    const overlay = {
      schemaVersion: 1,
      source: batch.record,
      issue: batch.issue,
      remaining,
      reviews,
      scores,
    };
    return { overlay, rows };
  });
}

export function apply(batches: Batch[], input: unknown) {
  return rescore(batches, input).map(({ overlay }) => overlay);
}

/** Rebuild each overlay from the frozen source before using it in a comparison. */
export function replayReview(
  set: CaseSet,
  file: Evidence,
  pin: NonNullable<CaseSet["records"][number]["review"]>,
) {
  const stored = JSON.parse(verifiedBytes(pin).toString());
  const batch = makeBatch(set, file, pin.judge);
  const [{ overlay, rows }] = rescore([batch], stored.reviews);
  if (!overlay.reviews.length || canonical(overlay) !== canonical(stored))
    throw Error("Review replay mismatch: " + pin.path);
  const { data } = batch;
  if (set.issue === 850) {
    data.rows = rows;
    data.summaryJudge.pending = batch.items
      .filter((i) => overlay.remaining.includes(i.binding.key))
      .map((i) => ({ id: i.caseId, summary: i.input.summary }));
    for (const [key, score] of Object.entries(overlay.scores)) {
      const [arm, split] = key.split("/");
      Object.assign(data.metrics[arm][split], score);
    }
  } else {
    data.runs = rows;
    Object.assign(data.summaries.current.heldOut, overlay.scores["held-out"]);
    Object.assign(data.summaries.current.tuning, overlay.scores.tuning);
  }
  return { data, rubricSha: overlay.reviews[0].rubricSha };
}

if (import.meta.main) {
  const [action, judge, out, file, ...rest] = Bun.argv.slice(2);
  if (
    !out ||
    rest.length ||
    (action !== "queue" && action !== "apply") ||
    !!file !== (action === "apply")
  )
    throw Error(
      "Use queue <judge-model> <external-dir> or apply <judge-model> <external-dir> <reviews.json>",
    );
  if (!relative(repo, realpathSync(out)).startsWith("../"))
    throw Error("Use an external output directory");
  const batches = pending(judge);
  const payload =
    action === "queue"
      ? batches.flatMap((b) => b.items)
      : apply(batches, await Bun.file(file).json());
  const bytes = canonical(payload) + "\n";
  const target = join(out, action + "-" + sha256(bytes) + ".json");
  if (existsSync(target)) {
    if (readFileSync(target, "utf8") !== bytes) throw Error("Conflicting output");
  } else writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
  console.log(target);
}
