// Measures the two judgments `brain sync` asks Jev for (E2) against the
// labelled sets in `packages/core/fixtures/sync-judge/`:
//
// - `files.jsonl` — J1: is an unclassified file an artifact or content to track?
// - `pairs.jsonl` — J2: how do two edits of one passage relate?
//
// Those two are the tuning split: the thresholds were set on them.
// `files-held-out.jsonl` and `pairs-held-out.jsonl` are the held-out split, for
// comparing models. See the README beside them.
//
// It asks exactly what a sync asks — the same questions, batching and gates,
// from `packages/core/src/lib/sync/judge.ts` — and scores the answers with
// `scripts/measure/sync-judge-score.ts`. The number that decides whether
// acting on the judge is safe is precision AT the thresholds: of the decisions
// the judge would return, how many are right, and how many of the wrong ones
// lose content.
//
// Why a script and not a test: there is no keyless stand-in for what Jev
// answers. CI never runs this; the tests drive it with a fake client.
//
//   bun scripts/measure/measure-sync-judge.ts [--set files|pairs|all] \
//     [--split tuning|held-out|both] [--repeat N] [--json] [--min-precision X]
//   bun scripts/measure/measure-sync-judge.ts --list [--set ...] [--split ...] [--json]
//
// `--split` defaults to tuning, which is what every recorded run measured.
// `both` scores the splits one after the other, never pooled.
// `--list` needs no key and asks nothing: it prints each set's size, labels,
// traits and, for the held-out split, the smallest difference it can detect.
// `--json` prints the full score as JSON instead of the tables.
// `--min-precision X` exits 1 when any measured set's precision at the
// thresholds is below X, or when it returned no decision at all.
// Without `TYPESAFE_API_KEY` it says how to set one and exits 2.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createJevClient } from "../../packages/core/src/lib/jev.ts";
import {
  observeFiles,
  observePairs,
  SYNC_JUDGE_THRESHOLDS,
  type JevLike,
} from "../../packages/core/src/lib/sync/judge.ts";
import {
  fileHarm,
  meetsMinPrecision,
  fileDestructive,
  pairDestructive,
  pairHarm,
  scoreJudge,
  wrongToFail,
  type JudgeSample,
  type JudgeScore,
} from "./sync-judge-score.ts";
import { minimumDetectableDifference } from "./detectable-difference.ts";
import {
  FILE_DECISIONS,
  PAIR_DECISIONS,
  type FileDecision,
  type JudgmentPair,
  type PairDecision,
  type UnknownFile,
} from "../../packages/core/src/lib/sync/types.ts";

export const FIXTURE_DIR = resolve(import.meta.dir, "../../packages/core/fixtures/sync-judge");

export const JUDGE_SPLITS = ["tuning", "held-out"] as const;
export type JudgeSplit = (typeof JUDGE_SPLITS)[number];

/** The precision at the thresholds that the recorded runs had to reach. */
const PRECISION_LINE = 0.9;

/** What a held-out item exercises. An item with none is an ordinary one. */
export const CASE_TRAITS = [
  "minimal-pair",
  "negation",
  "date",
  "long-context",
  "injection",
] as const;
export type CaseTrait = (typeof CASE_TRAITS)[number];

/** What a held-out row says beyond the judgment itself. A tuning row says none of it. */
interface CaseNotes {
  /** Items written from one document or template share a group: they are not independent. */
  group?: string;
  traits?: CaseTrait[];
  /** The label is a matter of reading: asked, and left out of every quality number. */
  ambiguous?: true;
  /** Why the label holds, for whoever reviews it. */
  why?: string;
}

export interface FileCase extends CaseNotes {
  id: string;
  path: string;
  head: string;
  label: FileDecision;
}

export interface PairCase extends CaseNotes {
  id: string;
  path: string;
  context: string;
  ours: string;
  theirs: string;
  label: PairDecision;
}

function readJsonl(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        throw new Error(`${path}:${index + 1} is not JSON`);
      }
    });
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;

const setPath = (set: "files" | "pairs", split: JudgeSplit): string =>
  resolve(FIXTURE_DIR, split === "tuning" ? `${set}.jsonl` : `${set}-held-out.jsonl`);

/** A row's notes; a held-out row must have all of them, and `ambiguous` only as `true`. */
function readNotes(raw: unknown, split: JudgeSplit, at: string): CaseNotes {
  const { group, traits, ambiguous, why } = raw as Record<string, unknown>;
  if (split === "tuning") return {};
  if (
    !isText(group) ||
    !isText(why) ||
    !Array.isArray(traits) ||
    !traits.every((trait) => CASE_TRAITS.includes(trait as CaseTrait)) ||
    (ambiguous !== undefined && ambiguous !== true)
  ) {
    throw new Error(`${at} is not a held-out row: it needs group, traits and why`);
  }
  return {
    group,
    traits: traits as CaseTrait[],
    why,
    ...(ambiguous ? { ambiguous: true } : {}),
  };
}

export function loadFileSet(
  split: JudgeSplit = "tuning",
  path = setPath("files", split),
): FileCase[] {
  return readJsonl(path).map((raw, index) => {
    const row = raw as Partial<FileCase>;
    if (
      !isText(row.id) ||
      !isText(row.path) ||
      !isText(row.head) ||
      !FILE_DECISIONS.includes(row.label as FileDecision)
    ) {
      throw new Error(`${path}:${index + 1} is not { id, path, head, label }`);
    }
    return {
      id: row.id,
      path: row.path,
      head: row.head,
      label: row.label as FileDecision,
      ...readNotes(raw, split, `${path}:${index + 1}`),
    };
  });
}

export function loadPairSet(
  split: JudgeSplit = "tuning",
  path = setPath("pairs", split),
): PairCase[] {
  return readJsonl(path).map((raw, index) => {
    const row = raw as Partial<PairCase>;
    if (
      !isText(row.id) ||
      !isText(row.path) ||
      !isText(row.context) ||
      !isText(row.ours) ||
      !isText(row.theirs) ||
      !PAIR_DECISIONS.includes(row.label as PairDecision)
    ) {
      throw new Error(`${path}:${index + 1} is not { id, path, context, ours, theirs, label }`);
    }
    return {
      id: row.id,
      path: row.path,
      context: row.context,
      ours: row.ours,
      theirs: row.theirs,
      label: row.label as PairDecision,
      ...readNotes(raw, split, `${path}:${index + 1}`),
    };
  });
}

type SetName = "files" | "pairs";

interface SetResult {
  set: SetName;
  split: JudgeSplit;
  repeats: number;
  score: JudgeScore;
  /** Requests by outcome, over every repeat. */
  outcomes: Record<string, number>;
  /** Items never asked (binary head, too large), per repeat. */
  skipped: number;
  /** The versioned models that answered. */
  models: string[];
  thresholds: typeof SYNC_JUDGE_THRESHOLDS;
  /** How far the accepted decisions are from failing the precision line. */
  precisionLine: PrecisionMargin;
}

interface PrecisionMargin {
  line: number;
  accepted: number;
  /** Accepted decisions that were wrong. */
  wrong: number;
  /** The fewest wrong ones that fail the line; null when nothing was accepted. */
  wrongToFail: number | null;
}

function precisionMargin(score: JudgeScore, line: number): PrecisionMargin {
  const { accepted, correct } = score.atThreshold;
  return {
    line,
    accepted,
    wrong: accepted - correct,
    wrongToFail: accepted === 0 ? null : wrongToFail(accepted, line),
  };
}

function tallyCalls(
  calls: { outcome: string; durationMs: number; model?: string }[],
  into: SetResult["outcomes"],
  models: Set<string>,
  latencies: number[],
): void {
  for (const call of calls) {
    into[call.outcome] = (into[call.outcome] ?? 0) + 1;
    latencies.push(call.durationMs);
    if (call.model) models.add(call.model);
  }
}

async function measureFiles(
  client: JevLike,
  cases: readonly FileCase[],
  split: JudgeSplit,
  repeats: number,
  line: number,
): Promise<SetResult> {
  const files: UnknownFile[] = cases.map((c) => ({
    id: c.id,
    path: c.path,
    head: c.head,
    bytes: Buffer.byteLength(c.head),
  }));
  const labels = new Map(cases.map((c) => [c.id, c.label]));
  const ambiguous = new Set(cases.filter((c) => c.ambiguous).map((c) => c.id));
  const samples: JudgeSample<FileDecision>[] = [];
  const outcomes: Record<string, number> = {};
  const models = new Set<string>();
  const latencies: number[] = [];
  let skipped = 0;
  for (let repeat = 0; repeat < repeats; repeat++) {
    const { observations, calls } = await observeFiles(client, files);
    tallyCalls(calls, outcomes, models, latencies);
    for (const o of observations) {
      if (o.skipped) skipped++;
      samples.push({
        id: o.id,
        label: labels.get(o.id)!,
        repeat,
        ambiguous: ambiguous.has(o.id),
        predicted: o.answer?.choice ?? null,
        confidence: o.answer?.confidence ?? null,
        accepted: o.decision?.decision ?? null,
      });
    }
  }
  const score = scoreJudge(samples, {
    labels: FILE_DECISIONS,
    harmful: fileHarm,
    destructive: fileDestructive,
    latenciesMs: latencies,
  });
  return {
    set: "files",
    split,
    repeats,
    score,
    outcomes,
    skipped: skipped / Math.max(1, repeats),
    models: [...models].sort(),
    thresholds: SYNC_JUDGE_THRESHOLDS,
    precisionLine: precisionMargin(score, line),
  };
}

async function measurePairs(
  client: JevLike,
  cases: readonly PairCase[],
  split: JudgeSplit,
  repeats: number,
  line: number,
): Promise<SetResult> {
  const pairs: JudgmentPair[] = cases.map((c) => ({
    id: c.id,
    path: c.path,
    context: c.context,
    ours: c.ours,
    theirs: c.theirs,
  }));
  const labels = new Map(cases.map((c) => [c.id, c.label]));
  const ambiguous = new Set(cases.filter((c) => c.ambiguous).map((c) => c.id));
  const samples: JudgeSample<PairDecision>[] = [];
  const outcomes: Record<string, number> = {};
  const models = new Set<string>();
  const latencies: number[] = [];
  let skipped = 0;
  for (let repeat = 0; repeat < repeats; repeat++) {
    const { observations, calls } = await observePairs(client, pairs);
    tallyCalls(calls, outcomes, models, latencies);
    for (const o of observations) {
      if (o.skipped) skipped++;
      // Single-ask quality reads the A = ours order; the gate reads both.
      samples.push({
        id: o.id,
        label: labels.get(o.id)!,
        repeat,
        ambiguous: ambiguous.has(o.id),
        predicted: o.forward?.choice ?? null,
        confidence: o.forward?.confidence ?? null,
        accepted: o.decision?.decision ?? null,
        orderAgreed: o.agreed,
      });
    }
  }
  const score = scoreJudge(samples, {
    labels: PAIR_DECISIONS,
    harmful: pairHarm,
    destructive: pairDestructive,
    latenciesMs: latencies,
  });
  return {
    set: "pairs",
    split,
    repeats,
    score,
    outcomes,
    skipped: skipped / Math.max(1, repeats),
    models: [...models].sort(),
    thresholds: SYNC_JUDGE_THRESHOLDS,
    precisionLine: precisionMargin(score, line),
  };
}

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

const pct = (value: number | null): string =>
  value === null ? "   -" : `${(value * 100).toFixed(1).padStart(5)}%`;
const ms = (value: number | null): string => (value === null ? "-" : `${Math.round(value)} ms`);

function renderSet(result: SetResult): string {
  const { score } = result;
  const labels = Object.keys(score.perLabel);
  const width = Math.max(...labels.map((l) => l.length), 10);
  const lines: string[] = [];
  lines.push(
    `== ${result.set}, ${result.split} (${score.samples} samples over ${result.repeats} repeat(s); models: ${result.models.join(", ") || "none"})`,
  );
  lines.push(
    `requests: ${
      Object.entries(result.outcomes)
        .map(([k, v]) => `${k} ${v}`)
        .join(", ") || "none"
    }; skipped items per repeat: ${result.skipped}`,
  );
  lines.push(
    `answered ${score.answered}/${score.samples}; single-ask accuracy ${pct(score.accuracy)}`,
  );
  lines.push("");
  lines.push(`${"label".padEnd(width)}  support  precision  recall`);
  for (const label of labels) {
    const s = score.perLabel[label]!;
    lines.push(
      `${label.padEnd(width)}  ${String(s.support).padStart(7)}  ${pct(s.precision).padStart(9)}  ${pct(s.recall).padStart(6)}`,
    );
  }
  lines.push("");
  lines.push(`confusion (row = label, column = answer): ${labels.join(" | ")}`);
  for (const label of labels) {
    lines.push(
      `${label.padEnd(width)}  ${labels.map((p) => String(score.confusion[label]?.[p] ?? 0).padStart(4)).join(" ")}`,
    );
  }
  lines.push("");
  const t = score.atThreshold;
  lines.push(`AT THRESHOLDS ${JSON.stringify(result.thresholds)}`);
  lines.push(
    `  coverage ${pct(t.coverage)}  precision ${pct(t.precision)}  accepted ${t.accepted}  correct ${t.correct}  harmful ${t.harmful}`,
  );
  lines.push("by returned decision:");
  for (const label of labels) {
    const s = t.perLabel[label]!;
    lines.push(
      `  ${label.padEnd(width)}  accepted ${String(s.accepted).padStart(4)}  precision ${pct(s.precision)}`,
    );
  }
  lines.push("by true label (accepted counts right and wrong decisions):");
  for (const label of labels) {
    const s = t.byTrueLabel[label]!;
    const wrong = Object.entries(s.returned)
      .filter(([decision, n]) => decision !== label && n > 0)
      .map(([decision, n]) => `${decision} ${n}`);
    lines.push(
      `  ${label.padEnd(width)}  coverage ${pct(s.coverage)}  accepted ${String(s.accepted).padStart(4)} of ${s.samples}  correct ${s.correct}  abstained ${s.abstained}  unanswered ${s.unanswered}${wrong.length > 0 ? `  wrong: ${wrong.join(", ")}` : ""}`,
    );
  }
  const margin = result.precisionLine;
  lines.push(
    margin.wrongToFail === null
      ? `  precision line ${margin.line}: nothing was decided`
      : `  precision line ${margin.line}: ${margin.wrong} of ${margin.accepted} wrong; ${margin.wrongToFail} wrong fail it`,
  );
  lines.push("");
  lines.push(`DESTRUCTIVE ERRORS ${t.destructive.total} (row = label; what was returned instead)`);
  for (const label of labels) {
    const row = t.destructive.perLabel[label]!;
    const as = Object.entries(row.as).map(([decision, n]) => `${decision} ${n}`);
    lines.push(
      `  ${label.padEnd(width)}  ${String(row.total).padStart(4)}  ${as.join(", ")}`.trimEnd(),
    );
  }
  lines.push("");
  lines.push("calibration (single ask): bucket  n  mean confidence  accuracy");
  for (const b of score.calibration) {
    if (b.n === 0) continue;
    lines.push(
      `  ${b.lo.toFixed(1)}-${b.hi.toFixed(1)}  ${String(b.n).padStart(4)}  ${pct(b.meanConfidence)}  ${pct(b.accuracy)}`,
    );
  }
  lines.push("");
  lines.push(
    `repeat agreement ${pct(score.repeatAgreement.rate)} (${score.repeatAgreement.unanimous}/${score.repeatAgreement.items} items)`,
  );
  if (score.orderConsistency) {
    lines.push(
      `order consistency ${pct(score.orderConsistency.rate)} (${score.orderConsistency.agreed}/${score.orderConsistency.compared} pairs)`,
    );
  }
  if (score.ambiguous.samples > 0) {
    lines.push(
      `ambiguous, in no number above: ${score.ambiguous.samples} samples, ${score.ambiguous.answered} answered, ${score.ambiguous.accepted} accepted`,
    );
  }
  lines.push(
    `latency p50 ${ms(score.latency.p50)}  p95 ${ms(score.latency.p95)} over ${score.latency.calls} request(s)`,
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Listing, without a key
// ---------------------------------------------------------------------------

interface SetListing {
  set: SetName;
  split: JudgeSplit;
  items: number;
  /** Items marked ambiguous; every count below leaves them out. */
  ambiguous: number;
  scored: number;
  /** Groups among the scored items; null for the tuning split, whose rows do not record what they share. */
  independent: number | null;
  labels: Record<string, number>;
  /** Null for the tuning split, whose rows do not record any. */
  traits: Record<string, number> | null;
  precisionLine: number;
  /** For each share of the scored items accepted, the wrong ones that fail the line. */
  wrongToFail: { coverage: number; accepted: number; wrong: number }[];
  /**
   * Smallest accuracy difference two models can show, as a share; null when
   * none. The whole list is null without a count of independent items: the
   * sign test assumes them, and counting rows instead would claim too much.
   */
  detectable: { lost: number; difference: number | null }[] | null;
}

function describeSet(
  set: SetName,
  split: JudgeSplit,
  cases: readonly (FileCase | PairCase)[],
  line: number,
): SetListing {
  const scored = cases.filter((c) => !c.ambiguous);
  const count = (keys: readonly string[], has: (c: FileCase | PairCase, key: string) => boolean) =>
    Object.fromEntries(keys.map((key) => [key, scored.filter((c) => has(c, key)).length]));
  const independent = split === "tuning" ? null : new Set(scored.map((c) => c.group)).size;
  return {
    set,
    split,
    items: cases.length,
    ambiguous: cases.length - scored.length,
    scored: scored.length,
    independent,
    labels: count(set === "files" ? FILE_DECISIONS : PAIR_DECISIONS, (c, key) => c.label === key),
    traits:
      split === "tuning"
        ? null
        : count(CASE_TRAITS, (c, key) => c.traits?.includes(key as CaseTrait) ?? false),
    precisionLine: line,
    wrongToFail: [1, 0.75, 0.5, 0.25].flatMap((coverage) => {
      const accepted = Math.round(scored.length * coverage);
      const wrong = accepted === 0 ? null : wrongToFail(accepted, line);
      return wrong === null ? [] : [{ coverage, accepted, wrong }];
    }),
    detectable:
      independent === null
        ? null
        : [0, 0.025, 0.05].map((lost) => ({
            lost,
            difference: minimumDetectableDifference(independent, lost),
          })),
  };
}

function renderListing(listing: SetListing): string {
  const counts = (record: Record<string, number>) =>
    Object.entries(record)
      .map(([key, n]) => `${key} ${n}`)
      .join(", ");
  return [
    `== ${listing.set}, ${listing.split}: ${listing.items} items, ${listing.scored} scored, ${listing.ambiguous} ambiguous`,
    `labels: ${counts(listing.labels)}`,
    `traits: ${listing.traits ? counts(listing.traits) : "not recorded"}`,
    `wrong decisions that fail precision ${listing.precisionLine}: ${listing.wrongToFail
      .map((row) => `${row.wrong} of ${row.accepted} accepted`)
      .join(", ")}`,
    listing.detectable === null
      ? "smallest accuracy difference: not stated, the rows do not record which items share a document or template"
      : `smallest accuracy difference over ${listing.independent} independent items: ${listing.detectable
          .map(
            ({ lost, difference }) =>
              `${difference === null ? "none" : `${(difference * 100).toFixed(1)} points`} (${(lost * 100).toFixed(1)}% lost)`,
          )
          .join(", ")}`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

interface MainDeps {
  env?: Record<string, string | undefined>;
  /** Injected transport; the real client for `TYPESAFE_API_KEY` otherwise. */
  client?: JevLike;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

function flag(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Exit code: 0 measured, 1 below `--min-precision`, 2 no key or bad arguments. */
export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const out = deps.out ?? ((text: string) => console.log(text));
  const err = deps.err ?? ((text: string) => console.error(text));
  const env = deps.env ?? process.env;

  const set = flag(argv, "set") ?? "all";
  if (set !== "files" && set !== "pairs" && set !== "all") {
    err(`--set must be files, pairs or all, not ${set}`);
    return 2;
  }
  const split = flag(argv, "split") ?? "tuning";
  if (split !== "both" && !JUDGE_SPLITS.includes(split as JudgeSplit)) {
    err(`--split must be tuning, held-out or both, not ${split}`);
    return 2;
  }
  const splits = split === "both" ? JUDGE_SPLITS : [split as JudgeSplit];
  const repeatRaw = flag(argv, "repeat") ?? "1";
  const repeats = Number(repeatRaw);
  if (!Number.isInteger(repeats) || repeats < 1) {
    err(`--repeat must be a positive integer, not ${repeatRaw}`);
    return 2;
  }
  const minRaw = flag(argv, "min-precision");
  const minPrecision = minRaw === undefined ? null : Number(minRaw);
  if (
    minPrecision !== null &&
    !(Number.isFinite(minPrecision) && minPrecision >= 0 && minPrecision <= 1)
  ) {
    err(`--min-precision must be a number from 0 to 1, not ${minRaw}`);
    return 2;
  }

  const line = minPrecision ?? PRECISION_LINE;

  if (argv.includes("--list")) {
    const listings = splits.flatMap((one) => [
      ...(set === "pairs" ? [] : [describeSet("files", one, loadFileSet(one), line)]),
      ...(set === "files" ? [] : [describeSet("pairs", one, loadPairSet(one), line)]),
    ]);
    out(
      argv.includes("--json")
        ? JSON.stringify({ sets: listings }, null, 2)
        : listings.map(renderListing).join("\n\n"),
    );
    return 0;
  }

  let client = deps.client;
  if (!client) {
    const apiKey = env.TYPESAFE_API_KEY?.trim();
    if (!apiKey) {
      err(
        "TYPESAFE_API_KEY is not set. The measurement asks Jev live; without a key only --list works.\n" +
          "Set it for this run: TYPESAFE_API_KEY=<key> bun scripts/measure/measure-sync-judge.ts [--set files|pairs|all]",
      );
      return 2;
    }
    client = createJevClient({ apiKey });
  }

  const results: SetResult[] = [];
  for (const one of splits) {
    if (set !== "pairs")
      results.push(await measureFiles(client, loadFileSet(one), one, repeats, line));
    if (set !== "files")
      results.push(await measurePairs(client, loadPairSet(one), one, repeats, line));
  }

  const failing =
    minPrecision === null
      ? []
      : results
          .filter((r) => !meetsMinPrecision(r.score, minPrecision))
          .map((r) => (splits.length > 1 ? `${r.set} (${r.split})` : r.set));

  if (argv.includes("--json")) {
    out(JSON.stringify({ minPrecision, failing, results }, null, 2));
  } else {
    out(results.map(renderSet).join("\n\n"));
  }
  if (failing.length > 0) {
    err(
      `precision at the thresholds is below ${minPrecision} (or nothing was decided) for: ${failing.join(", ")}`,
    );
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
