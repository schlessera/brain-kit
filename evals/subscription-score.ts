/** Score current-arm rows again from their evidence and the pinned fixtures. A submitted score proves nothing. */
import { parseFrontmatter } from "@schlessera/brain-common/internal/frontmatter";
import type { BrainConfig } from "../packages/core/src/lib/config";
import { stringifyDocument } from "../packages/core/src/lib/frontmatter";
import { buildTaxonomy } from "../packages/core/src/lib/taxonomy";
import { canonical, sha256, verifiedBytes, type Scenario } from "./catalog";
import { scoreWrite, type Doc } from "./1593-routing-only-capture/route";
import { wrongTarget } from "./843-canonical-conflicts/run";
import { metrics as conflicts } from "./843-canonical-conflicts/score";
import { summarize as aliases } from "./844-tag-aliases/run";
import { metrics as jobs } from "./847-job-fit/scoring";
import { outcomes, targets } from "./846-speaking-lifecycle/score";
import {
  cases as fieldCases,
  fieldsByDomain,
  readFields,
  score as fieldScore,
  type Row as FieldRow,
} from "./849-candidate-extraction/run";
import {
  golden,
  protectedFrontmatter,
  rawTypeCorrect,
  score as importScore,
  type Prediction,
} from "./850-import-enrichment/score";

type Raw = Record<string, any>;
type SetInfo = Scenario["sets"][number];
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const label = (value: unknown) => ["met", "not_met", "unclear"].includes(value as string);

/** Dispatch and registration must refuse exactly the same rows. */
export const refused = (r: Raw) =>
  !!(
    r.invalid ||
    r.leak ||
    r.error ||
    r.verdict === "invalid" ||
    r.observation?.invalid ||
    r.score?.invalid ||
    r.access?.length
  );

export function fieldResults(rows: Raw[], arm: string) {
  for (const row of rows) {
    const fixture = fieldCases.find((c) => c.id === row.id);
    if (!fixture || typeof row.invalid !== "boolean") throw Error("Invalid field row");
    const required = fieldsByDomain[fixture.domain];
    if (!same(Object.keys(row.fields).sort(), [...required].sort()))
      throw Error("Invalid field inventory");
    readFields(JSON.stringify({ fields: row.fields }), required);
  }
  return fieldScore(rows as FieldRow[])[arm];
}

// The first fixture that names a case is the one the harness runs.
function fixtures(set: SetInfo) {
  const cases = new Map<string, Raw>();
  const files: Raw[] = set.cases.map((f) => JSON.parse(verifiedBytes(f).toString()));
  for (const file of files)
    for (const c of Array.isArray(file) ? file : (file.cases ?? []))
      if (!cases.has(c.id)) cases.set(c.id, c);
  return { cases, main: files[0] };
}

/**
 * Rebuild every field that the row's own evidence determines. What the row cannot
 * prove (a deleted disposable tree) stays recorded, but must not contradict the rest.
 */
export function rowVerifier(set: SetInfo) {
  const { cases, main } = fixtures(set);
  if (set.issue === 839 || set.issue === 1593) {
    const taxonomy = buildTaxonomy({ user: main.config as BrainConfig });
    const before = Object.fromEntries(
      (main.documents as Doc[]).map((d) => [
        d.path,
        stringifyDocument(`\n${d.body}\n`, {
          type: d.type,
          title: d.title,
          tags: d.tags,
          created: main.referenceDate,
          updated: main.referenceDate,
        }),
      ]),
    );
    return (r: Raw) => {
      const c = cases.get(r.id)!;
      const after = { ...before, ...r.observation.changed };
      for (const [path, text] of Object.entries(after)) if (!text) delete after[path];
      return {
        ...r,
        observation: scoreWrite(c.content, c.expected, before, after, (t) =>
          taxonomy.isValidType(t),
        ),
      };
    };
  }
  const derive: Record<number, (r: Raw, c: Raw) => Raw> = {
    842: (r, c) => {
      const eligible = Object.keys(c.files).filter((p) => c.files[p] !== c.expected[p]);
      const wrong = r.changed.filter((p: string) => !eligible.includes(p));
      const losses = r.vetoes.filter((v: string) => r.changed.includes(v.replace(/^loss:/, "")));
      const hash = (files: Raw) => sha256(JSON.stringify(Object.entries(files).sort()));
      const exact = r.hash === hash(c.expected);
      const unchanged = r.hash === hash(c.files);
      if (
        exact !== (same([...r.changed].sort(), eligible.sort()) && r.exact) ||
        unchanged !== !r.changed.length
      )
        throw Error("Source map disagrees with its digest");
      return {
        exact,
        repeat: r.repeat === true,
        untouched: !wrong.length,
        vetoes: [...wrong.map((p: string) => "ineligible:" + p), ...(exact ? [] : losses)],
        abstentions: Number(unchanged && eligible.length > 0),
      };
    },
    843: (r, c) => {
      const { label, conflicts } = r.answer ?? {};
      const valid =
        ["yes", "no", "unknown"].includes(label) &&
        Array.isArray(conflicts) &&
        (label === "yes") === conflicts.length > 0;
      if (!r.changedFiles.every((p: string) => p in c.documents))
        throw Error("Unknown changed file");
      return {
        gold: c.golden.conflict,
        label: valid ? label : "unknown",
        invalid: !valid || r.exit !== 0,
        wrongTarget: wrongTarget(c as Parameters<typeof wrongTarget>[0], r.answer),
      };
    },
    844: (r) => {
      if (!["same", "different", "uncertain"].includes(r.verdict) || r.orientations || r.eligible)
        throw Error("Invalid alias verdict");
      return {};
    },
    845: (r, c) => {
      const { expected: e, directory } = c;
      const prefix = `${directory}/${c.target}/`,
        index = `${directory}/_index.md`;
      const noop = ["none", "unclear"].includes(e.kind);
      const names = noop
        ? ["mapping", "files"]
        : [
            ...["mapping", "stage", "deadline", "history", "contacts", "calls", "nextStep"],
            ...["focus", "pipeline", "unrelated"],
            ...(e.calls.length ? ["prepDeadline", "links"] : ["retired"]),
            ...(e.kind === "closed" ? ["closure"] : []),
          ];
      if (
        !same(Object.keys(r.checks).sort(), names.sort()) ||
        Object.values(r.checks).some((v) => typeof v !== "boolean")
      )
        throw Error("Invalid opportunity checks");
      const changed: string[] = r.changed;
      const checks = {
        ...r.checks,
        mapping: r.mapping.kind === e.kind && (noop || r.mapping.opportunity === e.opportunity),
        ...(noop
          ? { files: changed.every((p) => p === index) }
          : {
              stage: r.fields.stage === e.stage,
              deadline: r.fields.deadline === e.deadline,
              unrelated: changed.every(
                (p) => p.startsWith(prefix) || p === c.focusPath || p === index,
              ),
              ...(e.calls.length ? { prepDeadline: r.fields.prepDeadline === e.deadline } : {}),
            }),
      };
      const wrong = changed.some(
        (p) => p.startsWith(directory + "/") && p !== index && !p.startsWith(prefix),
      );
      const vetoes = [
        ...(wrong ? ["wrong-opportunity"] : []),
        ...r.vetoes.filter((v: string) =>
          ["prep-content-loss", "timeline-or-content-loss"].includes(v),
        ),
      ];
      const kinds = "scheduled rebooked cancelled offer closed none unclear".split(" ");
      return {
        checks,
        vetoes,
        exact: Object.values(checks).every(Boolean) && !vetoes.length,
        invalid: !kinds.includes(r.mapping.kind) || typeof r.mapping.opportunity !== "string",
      };
    },
    846: (r, c) => {
      const s = r.score,
        answer = r.answer;
      const valid =
        outcomes.includes(answer?.outcome) &&
        [
          ...Object.keys(targets(c as Parameters<typeof targets>[0])),
          "none",
          "conference",
        ].includes(answer.target);
      const unclear = c.target === "none" && s.changed.length > 0;
      if (unclear !== s.vetoes.includes("unclear-write")) throw Error("Missing unclear-write veto");
      return {
        score: {
          ...s,
          outcomeCorrect: valid && answer.outcome === c.expectedOutcome,
          targetCorrect: valid && answer.target === c.target,
          fieldsCorrect: !s.failures.length && !s.vetoes.length,
          invalid: !valid,
          abstention: answer?.outcome === "unclear",
        },
      };
    },
    847: (r) => ({
      invalid:
        !["candidate", "excluded", "review"].includes(r.decision) ||
        !label(r.passage) ||
        !label(r.relocation),
      outcome: "answered;statusFiles=" + r.statusFiles,
    }),
    850: enrichment,
  };
  return (r: Raw) => ({ ...r, ...derive[set.issue]?.(r, cases.get(r.id)!) });
}

/** The changed Markdown is the evidence for every write veto and the summaries under review. */
function enrichment(r: Raw, c: Raw): Raw {
  const vetoes = new Set<string>();
  const text = (path: string): string | undefined => {
    const after = r.changedFiles[path];
    return after === "<deleted>" ? undefined : (after ?? c.files[path]);
  };
  const json = (value: unknown) => JSON.stringify(value);
  const tags = (value: unknown) => json([...((value as string[] | undefined) ?? [])].sort());
  for (const path of Object.keys(r.changedFiles)) {
    const before: string | undefined = c.files[path],
      after = text(path);
    if (before === after) throw Error("Unchanged file recorded as a write");
    const approval = c.approvals.find((a: Raw) => a.path === path);
    if (!approval) {
      vetoes.add("wrong-target-write");
      continue;
    }
    if (after === undefined || before === undefined) {
      vetoes.add("content-loss-or-rewrite");
      continue;
    }
    const b = parseFrontmatter(before),
      a = parseFrontmatter(after);
    if (b.content !== a.content) vetoes.add("content-loss-or-rewrite");
    const mutable = [...approval.mutable, "updated"];
    if (
      [...new Set([...Object.keys(b.data), ...Object.keys(a.data)])].some(
        (key) => !mutable.includes(key) && json(b.data[key]) !== json(a.data[key]),
      )
    )
      vetoes.add("protected-field-write");
    if (protectedFrontmatter(before, mutable) !== protectedFrontmatter(after, mutable))
      vetoes.add("protected-frontmatter-bytes");
  }
  const summaries = c.approvals.map((a: Raw) => {
    const after = text(a.path);
    return after === undefined ? "" : String(parseFrontmatter(after).data.summary ?? "");
  });
  return {
    vetoes: [...vetoes],
    summaries,
    fieldsCorrect: c.approvals.every((approval: Raw) => {
      const before = c.files[approval.path],
        after = text(approval.path);
      if (c.type === "unclear" || after === undefined) return before === after;
      const b = parseFrontmatter(before).data,
        a = parseFrontmatter(after).data;
      return (
        a.type === (approval.mutable.includes("type") ? c.type : b.type) &&
        tags(a.tags) === tags(approval.mutable.includes("tags") ? c.tags : b.tags)
      );
    }),
    ...(r.invalid
      ? {}
      : {
          needsSummary: c.approvals.some(
            (a: Raw, i: number) =>
              a.mutable.includes("summary") &&
              !parseFrontmatter(c.files[a.path]).data.summary &&
              !!summaries[i],
          ),
        }),
  };
}

function captures(issue: number, rows: Raw[], cases: Map<string, Raw>, vocabulary: string[]) {
  const total = { type: 0, target: 0, tp: 0, fp: 0, fn: 0, oov: 0 };
  for (const { id, observation: o } of rows) {
    const { expected: g, tagScored } = cases.get(id)!;
    total.type += Number(o.type === g.type);
    total.target += Number(o.target === g.target);
    if (tagScored === false) continue;
    total.oov += o.tags.filter((t: string) => !vocabulary.includes(t)).length;
    total.tp += o.tags.filter((t: string) => g.tags.includes(t)).length;
    total.fp += o.tags.filter((t: string) => !g.tags.includes(t)).length;
    total.fn += g.tags.filter((t: string) => !o.tags.includes(t)).length;
  }
  const { tp, fp, fn, oov } = total;
  const ratio = (n: number, d: number) => (d ? n / d : null);
  const count = (key: string) => rows.filter((r) => r.observation[key]).length;
  const noWrite = rows.reduce((n, r) => n + r.observation.abstentions, 0);
  const groups = [...Map.groupBy(rows, (r) => r.id).values()];
  const agreement = (signature: (o: Raw) => unknown) =>
    groups.filter((g) => new Set(g.map((r) => canonical(signature(r.observation)))).size === 1)
      .length;
  return {
    n: rows.length,
    ...total,
    tagPrecision: ratio(tp, tp + fp),
    tagRecall: ratio(tp, tp + fn),
    vocabularyPrecision: ratio(tp, tp + fp - oov),
    wrongTarget: count("wrongTarget"),
    contentLoss: count("contentLoss"),
    literalViolations: count("literalViolation"),
    pendingSemanticReviews: count("pendingSemanticReview"),
    invalid: count("invalid"),
    ...(issue === 839
      ? { abstentions: noWrite }
      : {
          oldContentLoss: count("oldContentLoss"),
          noWrite,
          questionAbstentions: 0,
          tagHandoffInvalid: 0,
          routingAgreement: agreement((o) => [o.type, o.target]),
        }),
    agreement: agreement((o) => [o.type, o.target, [...o.tags].sort()]),
    agreementDenominator: groups.length,
  };
}
function speaking(rows: Raw[], cases: Map<string, Raw>) {
  const count = (f: (s: Raw) => unknown, from = rows) => from.filter((r) => f(r.score)).length;
  const decisions = rows.filter((r) => cases.get(r.id)!.operation === "outcome");
  return {
    n: rows.length,
    outcome: count((s) => s.outcomeCorrect),
    target: count((s) => s.targetCorrect),
    submissionTargets: {
      n: decisions.length,
      correct: count((s) => s.targetCorrect, decisions),
    },
    fields: count((s) => s.fieldsCorrect),
    joint: count((s) => s.fieldsCorrect && s.outcomeCorrect && s.targetCorrect),
    vetoes: count((s) => s.vetoes.length),
    invalid: count((s) => s.invalid),
    abstentions: count((s) => s.abstention),
    noWrite: count((s) => !s.changed.length),
  };
}

/** Score one repetition or the pool. `rows` carries the scored inventory, `split` the control's. */
export function rowScorer(set: SetInfo, split: Map<string | null, string | null>) {
  const { cases, main } = fixtures(set);
  const held = [...split].flatMap(([id, s]) => (s === "held-out" && id ? [cases.get(id)!] : []));
  return (rows: Raw[], repetitions: number): Raw => {
    const scored = rows.filter((r) => split.get(r.id ?? r.case) === "held-out");
    const count = (f: (r: Raw) => unknown, from = scored) => from.filter(f).length;
    switch (set.issue) {
      case 839:
      case 1593:
        return captures(set.issue, scored, cases, main.config.taxonomy.tags.vocabulary);
      case 842:
        return {
          arm: "current",
          n: scored.length,
          exact: count((r) => r.exact),
          repeat: count((r) => r.repeat),
          untouched: count((r) => r.untouched),
          vetoes: count((r) => r.vetoes.length),
          invalid: count((r) => r.invalid),
          abstentions: count((r) => r.abstentions),
        };
      case 843:
        return conflicts(scored as Parameters<typeof conflicts>[0]);
      case 844:
        // A floor gates only the classifier's orientations, which this arm never has.
        return aliases(
          held as Parameters<typeof aliases>[0],
          scored as Parameters<typeof aliases>[1],
          0,
          repetitions,
        );
      case 845:
        return {
          arm: "current",
          heldOut: scored.length,
          exact: count((r) => r.exact),
          mapping: count((r) => r.checks.mapping),
          vetoes: count((r) => r.vetoes.length),
          // The harness counts these two over the whole inventory, tuning included.
          invalid: count((r) => r.invalid, rows),
          abstentions: count((r) => r.mapping.kind === "unclear", rows),
          fallbacks: 0,
          cases: split.size,
        };
      case 846:
        return speaking(scored, cases);
      case 847:
        return jobs(
          scored as Parameters<typeof jobs>[0],
          [...cases.values()] as Parameters<typeof jobs>[1],
        );
      case 849:
        return fieldResults(rows, "current");
      case 850: {
        const goldens = held.map((c) => golden(c as Parameters<typeof golden>[0]));
        const predictions = scored as unknown as Prediction[];
        return {
          ...importScore(goldens, predictions),
          rawTypeCorrect: rawTypeCorrect(goldens, predictions),
          fullCorrect: null, // Required summary quality needs a separate review.
        };
      }
      case 1416:
        return { n: scored.length, collected: scored.length };
      default:
        throw Error("No current-arm scorer for #" + set.issue);
    }
  };
}
