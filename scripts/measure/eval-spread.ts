#!/usr/bin/env bun
/**
 * The run-to-run spread of saved `brain eval` runs: every pair of them,
 * compared query by query on hit@1 (#920).
 *
 *   bun scripts/measure/eval-spread.ts <run.json> <run.json> [<run.json> ...] [--json]
 *
 * It reads files `brain eval --out` wrote and searches nothing, so comparing
 * needs no key and no further request, however many pairs there are.
 * `brain eval --baseline` cannot do this: it always scores a new run first.
 *
 * The runs must be repeats of one configuration, so everything in `meta` (set,
 * model, documents, reference date, version) has to be the same. Splits are
 * reported apart, never pooled. No-answer queries have no hit to lose.
 */

import { readFileSync, realpathSync } from "node:fs";

import {
  BaselineError,
  compareRuns,
  parseStoredRun,
  type StoredRun,
} from "../../packages/core/src/lib/eval-baseline";

/** What this reads beyond the fields a baseline comparison validates. */
interface SavedRun extends StoredRun {
  meta: StoredRun["meta"] & { reranker?: string | null };
  per_query: (StoredRun["per_query"][number] & { split?: string; rr: number | null })[];
}

export interface Spread {
  reranker: string | null;
  runs: {
    run: string;
    mode: string;
    split: string;
    n: number;
    hit_at_1: number;
    mrr_at_10: number;
  }[];
  /** Runs `a` and `b`; `lost` names the queries only `a` got right, `gained` only `b`. */
  pairs: {
    a: string;
    b: string;
    mode: string;
    split: string;
    n: number;
    lost: string[];
    gained: string[];
  }[];
}

export class SpreadError extends Error {}

function loadRun(file: string): SavedRun {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
    parseStoredRun(text);
  } catch (e) {
    if (e instanceof BaselineError) throw new SpreadError(`${file} is ${e.message}`);
    throw new SpreadError(`${file} cannot be read: ${(e as Error).message}`);
  }
  // parseStoredRun drops the fields it does not check; they are read from the file.
  const run = JSON.parse(text) as SavedRun;
  if (!run.meta.k.includes(1)) throw new SpreadError(`${file} has no hit@1`);
  const bad = run.per_query.find((q) => (q.hit_at === null) !== (typeof q.rr !== "number"));
  if (bad) throw new SpreadError(`${file} has no reciprocal rank for query "${bad.id}"`);
  return run;
}

export function spread(files: readonly string[]): Spread {
  if (files.length < 2) throw new SpreadError("give at least two saved runs");
  const runs = files.map((file) => ({ file, run: loadRun(file) }));
  // A run compared with itself would read as a spread of zero.
  if (new Set(files.map((file) => realpathSync(file))).size < files.length)
    throw new SpreadError("the same file is given twice");

  const first = runs[0]!;
  for (const { file, run } of runs.slice(1)) {
    const keys = new Set([...Object.keys(first.run.meta), ...Object.keys(run.meta)]);
    const meta = (r: SavedRun, key: string) =>
      JSON.stringify((r.meta as Record<string, unknown>)[key]);
    const differs = [...keys].filter((key) => meta(first.run, key) !== meta(run, key));
    if (differs.length > 0)
      throw new SpreadError(
        `${file} is not a repeat of ${first.file}: ${differs.join(", ")} differ(s)`,
      );
  }

  /** The answerable queries of one run, by mode and split. */
  const parts = (run: SavedRun) =>
    Map.groupBy(
      run.per_query.filter((q) => q.hit_at !== null),
      (q) => JSON.stringify([q.mode, q.split ?? "all"]),
    );
  const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

  return {
    reranker: first.run.meta.reranker ?? null,
    runs: runs.flatMap(({ file, run }) =>
      [...parts(run)].map(([key, queries]) => {
        const [mode, split] = JSON.parse(key) as [string, string];
        return {
          run: file,
          mode,
          split,
          n: queries.length,
          hit_at_1: mean(queries.map((q) => (q.hit_at!["1"] ? 1 : 0))),
          mrr_at_10: mean(queries.map((q) => q.rr!)),
        };
      }),
    ),
    pairs: runs.flatMap((a, i) =>
      runs.slice(i + 1).flatMap((b) => {
        const report = compareRuns(a.run, b.run, {
          maxNetLoss: Infinity,
          mustPass: [],
          allowSetChange: false,
        });
        if (!report.comparable)
          throw new SpreadError(`${a.file} and ${b.file}: ${report.not_comparable.join("; ")}`);
        return [...parts(a.run)].map(([key, queries]) => {
          const [mode, split] = JSON.parse(key) as [string, string];
          const ids = new Set(queries.map((q) => q.id));
          const flips = report.modes.find((m) => m.mode === mode)!.hit_at["1"]!;
          return {
            a: a.file,
            b: b.file,
            mode,
            split,
            n: queries.length,
            lost: flips.lost.filter((id) => ids.has(id)),
            gained: flips.gained.filter((id) => ids.has(id)),
          };
        });
      }),
    ),
  };
}

export function render(result: Spread): string {
  const points = (value: number) => `${(100 * value).toFixed(1)}%`;
  const list = (ids: string[]) => `${ids.length}${ids.length > 0 ? ` (${ids.join(", ")})` : ""}`;
  return [
    `reranker: ${result.reranker ?? "none"}`,
    ...result.runs.map(
      (r) =>
        `${r.run} [${r.mode}, ${r.split}, n ${r.n}]: hit@1 ${points(r.hit_at_1)}, MRR@10 ${r.mrr_at_10.toFixed(3)}`,
    ),
    ...result.pairs.map((p) => {
      const flipped = p.lost.length + p.gained.length;
      return `${p.a} -> ${p.b} [${p.mode}, ${p.split}]: ${flipped} of ${p.n} flipped (${points(flipped / p.n)}); lost ${list(p.lost)}, gained ${list(p.gained)}`;
    }),
  ].join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    const result = spread(args.filter((arg) => arg !== "--json"));
    console.log(args.includes("--json") ? JSON.stringify(result, null, 2) : render(result));
  } catch (e) {
    if (!(e instanceof SpreadError)) throw e;
    console.error(`eval-spread: ${e.message}`);
    process.exit(2);
  }
}
