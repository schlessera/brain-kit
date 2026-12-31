/**
 * The spread procedure of docs/evaluating-search.md, run as written over the
 * fixture set: three `brain eval --rerank jev` runs, then the comparison of the
 * saved files. The built-in jev reranker sends its real requests, to a server
 * on this machine that answers from a script. No key and no model: the ranks
 * below say nothing about Jev.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { cleanup, makeEvalBrain, runCli } from "../../packages/core/tests/cli-harness";
import { parseEvalSet } from "../../packages/core/src/lib/retrieval-eval";
import { render, spread, type Spread } from "../measure/eval-spread";

const ROOT = resolve(import.meta.dir, "../..");
const DOC = readFileSync(join(ROOT, "docs/evaluating-search.md"), "utf8");
const { queries } = parseEvalSet(
  readFileSync(join(ROOT, "packages/core/fixtures/corpus/evals/retrieval.jsonl"), "utf8"),
);
const RUNS = ["evals/jev-1.json", "evals/jev-2.json", "evals/jev-3.json"];

/** Queries whose first two candidates the stub swaps, in each run. All are first otherwise. */
const SWAPPED = [["door-key"], ["oar-length"], ["oar-length", "raft-pegs", "sail-hem"]];

/** The commands of the documented procedure, in order. */
const commands = [
  ...DOC.matchAll(/^(?:brain eval .*--out evals\/jev-|bun \S*eval-spread).*$/gm),
].map(([line]) => line);

let root: string;
let server: ReturnType<typeof Bun.serve>;
let sent: string[] = [];
const perRun: string[][] = [];
const file = (name: string) => join(root, name);

beforeAll(async () => {
  let swapped = new Set<string>();
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { state, questions } = (await request.json()) as {
        state: { query: string };
        questions: { ranking: { criteria: Record<string, string> } };
      };
      sent.push(state.query);
      const ids = Object.keys(questions.ranking.criteria);
      if (swapped.has(state.query)) ids.splice(0, 2, ids[1]!, ids[0]!);
      const probabilities = Object.fromEntries(ids.map((id, i) => [id, 1 / (i + 2)]));
      return Response.json({ answers: { ranking: { type: "choice", probabilities } } });
    },
  });

  root = makeEvalBrain();
  const config = file("brain.config.ts");
  writeFileSync(
    config,
    readFileSync(config, "utf8").replace(
      "export default defineConfig({",
      // The one file that enables the reranker also points it at the server, so
      // no run can reach TypeSafe. The key variable is not the real one's name.
      `const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (_url, init) => realFetch("http://127.0.0.1:${server.port}/", init),
  { preconnect() {} },
);
export default defineConfig({
  reranker: { enabled: true, model: "jev-1.13.0", apiKeyEnv: "BRAIN_TEST_JEV_KEY" },`,
    ),
  );
  expect((await runCli(root, ["index", "--json"])).code).toBe(0);
  for (const [i, line] of commands.filter((c) => c.startsWith("brain eval")).entries()) {
    swapped = new Set(SWAPPED[i]!.map((id) => queries.find((q) => q.id === id)!.q));
    sent = [];
    const run = await runCli(root, line.split(" ").slice(1), { BRAIN_TEST_JEV_KEY: "stub" });
    expect({ line, code: run.code, stderr: run.stderr }).toEqual({ line, code: 0, stderr: "" });
    perRun.push(sent);
  }
  sent = [];
});

afterAll(async () => {
  await server?.stop(true);
  if (root) cleanup(root);
});

describe("the documented spread procedure", () => {
  test("three saved runs, and nothing asked again, give all three pairs", async () => {
    expect(commands).toHaveLength(4);
    const [, script, ...args] = commands[3]!.split(" ");
    expect(args).toEqual(RUNS);
    const proc = Bun.spawnSync(["bun", join(ROOT, script!), ...args, "--json"], { cwd: root });
    expect(proc.stderr.toString()).toBe("");
    const result = JSON.parse(proc.stdout.toString()) as Spread;
    expect(sent).toEqual([]);

    const [one, two, three] = RUNS as [string, string, string];
    const pair = (a: string, b: string, split: string, lost: string[], gained: string[]) => ({
      a,
      b,
      mode: "fts",
      split,
      n: split === "tuning" ? 39 : 80,
      lost,
      gained,
    });
    expect(result.reranker).toBe("jev:jev-1.13.0");
    expect(result.pairs).toEqual([
      pair(one, two, "tuning", [], []),
      pair(one, two, "held-out", ["oar-length"], ["door-key"]),
      pair(one, three, "tuning", ["sail-hem"], []),
      pair(one, three, "held-out", ["oar-length", "raft-pegs"], ["door-key"]),
      pair(two, three, "tuning", ["sail-hem"], []),
      pair(two, three, "held-out", ["raft-pegs"], []),
    ]);

    // The scores are the ones each run printed for itself.
    for (const row of result.runs) {
      const saved = JSON.parse(readFileSync(file(row.run), "utf8")) as {
        rows: { split?: string; class: string | null; n: number; [k: string]: unknown }[];
      };
      const own = saved.rows.find((r) => r.split === row.split && r.class === null)!;
      expect(own.n).toBe(row.n);
      expect((own.hit_at as Record<string, number>)["1"]).toBeCloseTo(row.hit_at_1, 12);
      expect(own.mrr_at_10 as number).toBeCloseTo(row.mrr_at_10, 12);
    }
    expect(render(result)).toContain(
      `${one} -> ${three} [fts, held-out]: 3 of 80 flipped (3.8%); lost 2 (oar-length, raft-pegs), gained 1 (door-key)`,
    );
  });

  test("a run sends one request for each query with two or more candidates, as the doc says", () => {
    const single = ["alias-only", "non-english-title", "non-english-word"];
    const asked = queries.filter((q) => !single.includes(q.id));
    for (const run of perRun) expect(run.toSorted()).toEqual(asked.map((q) => q.q).toSorted());
    expect(asked.filter((q) => q.split === "held-out")).toHaveLength(80);
    expect(DOC).toContain(`Each run sends ${asked.length} requests`);
    expect(DOC).toContain(`${asked.length * RUNS.length} for all three`);
  });
});

describe("what is not a spread is refused", () => {
  const edited = (name: string, edit: (run: any) => void) => {
    const run = JSON.parse(readFileSync(file(RUNS[1]!), "utf8"));
    edit(run);
    writeFileSync(file(name), JSON.stringify(run));
    return [file(RUNS[0]!), file(name)];
  };

  test("one run, or one file twice", () => {
    expect(() => spread([file(RUNS[0]!)])).toThrow("at least two");
    expect(() => spread([file(RUNS[0]!), file(RUNS[0]!)])).toThrow("given twice");
  });

  test("another model, set or reference date", () => {
    for (const key of ["reranker", "set_sha256", "now"]) {
      const files = edited("other.json", (run) => (run.meta[key] = "other"));
      expect(() => spread(files)).toThrow(`is not a repeat of ${files[0]}: ${key} differ(s)`);
    }
  });

  test("a file that is not a complete run", () => {
    expect(() => spread(edited("other.json", (run) => run.per_query.pop()))).toThrow(
      "different queries",
    );
    expect(() => spread(edited("other.json", (run) => delete run.per_query[0].rr))).toThrow(
      "no reciprocal rank",
    );
    expect(() => spread([file(RUNS[0]!), file("absent.json")])).toThrow("cannot be read");
  });
});
