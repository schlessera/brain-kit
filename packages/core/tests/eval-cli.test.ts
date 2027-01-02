/**
 * Keyless `brain eval` against the real corpus. Keep the bin for output,
 * exit codes and file effects. Repeated scoring and argument variations
 * can call the same CLI entry point without launching another process.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { Database } from "bun:sqlite";
import { basename, join } from "path";

import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { indexFixture } from "./index-fixture";

type Query = { id: string; q: string; class: string; expected: string[] };

// Each is the FTS top-1 hit for its query on the fixture corpus.
const TOP1: Query[] = [
  { id: "scope", q: "star guide setup", class: "exact", expected: ["studies/star-bearings.md"] },
  { id: "knee", q: "knee injury", class: "exact", expected: ["health/knee-injury.md"] },
  { id: "sleep", q: "sleep tracking", class: "paraphrase", expected: ["health/sleep-tracking.md"] },
];

let root: string;
// A directory beside the brain, holding real files a path could escape to.
let outside: string;

function writeSet(name: string, lines: object[], dir = root): string {
  const path = join(dir, "evals", name);
  writeFileSync(
    path,
    [{ now: "2026-07-12" }, ...lines].map((l) => JSON.stringify(l)).join("\n") + "\n",
  );
  return path;
}

async function evalJson(args: string[], runCommand = runCli) {
  const run = await runCommand(root, ["eval", "--mode", "fts", "--json", ...args]);
  return { ...run, out: run.code === 0 ? JSON.parse(run.stdout) : undefined };
}

beforeAll(async () => {
  root = makeTempBrain();
  await indexFixture(root);
  mkdirSync(join(root, "evals"), { recursive: true });
  outside = mkdtempSync(join(tmpdir(), "brain-eval-outside-"));
  writeFileSync(
    join(outside, "outside.md"),
    "---\ntitle: Outside\ntype: note\n---\n\nknee injury\n",
  );
});

afterAll(() => {
  cleanup(root);
  cleanup(outside);
});

describe("scores", () => {
  test("three known top-1 hits score hit@1 = 1.0", async () => {
    const set = writeSet("top1.jsonl", TOP1);
    const { code, out } = await evalJson(["--set", set]);
    expect(code).toBe(0);
    expect(out.meta).toMatchObject({
      now: "2026-07-12T00:00:00.000Z",
      modes: ["fts"],
      k: [1, 3, 10],
      queries: 3,
    });
    expect(out.per_query).toHaveLength(TOP1.length);
    for (const [i, query] of TOP1.entries()) {
      expect(out.per_query[i]).toMatchObject({
        ...query,
        mode: "fts",
        rank: 1,
        hit_at: { 1: true, 3: true, 10: true },
        rr: 1,
      });
      expect(out.per_query[i].top[0]).toBe(query.expected[0]);
    }
    const overall = out.rows.find((r: { class: string | null }) => r.class === null);
    expect(overall.n).toBe(3);
    expect(overall.hit_at["1"]).toBe(1);
    expect(overall.mrr_at_10).toBe(1);
  });

  test("splits add rows and a column, and change nothing else", async () => {
    const plain = writeSet("no-split.jsonl", TOP1);
    const splits = ["tuning", "held-out", "held-out"];
    const split = writeSet(
      "split.jsonl",
      TOP1.map((q, i) => ({ ...q, split: splits[i] })),
    );
    const without = (await evalJson(["--set", plain], runCliInProcess)).out;
    const withSplit = (await evalJson(["--set", split], runCliInProcess)).out;

    const added = withSplit.rows.filter((r: { split?: string }) => r.split !== undefined);
    expect(
      added.map((r: { split: string; class: string | null; n: number }) => [r.split, r.class, r.n]),
    ).toEqual([
      ["tuning", null, 1],
      ["tuning", "exact", 1],
      ["held-out", null, 2],
      ["held-out", "exact", 1],
      ["held-out", "paraphrase", 1],
    ]);
    // Take the splits out again and the two runs are the same bytes.
    const stripped = {
      ...withSplit,
      meta: { ...withSplit.meta, set: without.meta.set, set_sha256: without.meta.set_sha256 },
      rows: withSplit.rows.filter((r: { split?: string }) => r.split === undefined),
      per_query: withSplit.per_query.map((o: object) => ({ ...o, split: undefined })),
    };
    expect(JSON.stringify(stripped)).toBe(JSON.stringify(without));

    const human = async (set: string) =>
      (await runCli(root, ["eval", "--mode", "fts", "--human", "--set", set])).stdout;
    const table = (text: string) => text.split("\n").filter((l) => /^(mode|fts) /.test(l));
    expect(table(await human(plain))[0]).toMatch(/^mode +class +n /);
    expect(table(await human(plain)).join("\n")).not.toMatch(/split|held-out|\(both\)/);
    const shown = table(await human(split));
    expect(shown[0]).toMatch(/^mode +split +class +n /);
    expect(shown[1]).toMatch(/^fts +\(both\) +\(all answerable\) +3 /);
    expect(shown.some((l) => /^fts +held-out +\(all answerable\) +2 /.test(l))).toBe(true);
  });

  test("one expected path on an irrelevant document scores hit@1 = 2/3", async () => {
    const set = writeSet("two-of-three.jsonl", [
      TOP1[0],
      TOP1[1],
      { ...TOP1[2], expected: ["notes/quick-note-eagle.md"] },
    ]);
    const { code, out } = await evalJson(["--set", set], runCliInProcess);
    expect(code).toBe(0);
    expect(out.per_query).toHaveLength(3);
    const overall = out.rows.find((r: { class: string | null }) => r.class === null);
    expect(overall.n).toBe(3);
    expect(overall.hit_at["1"]).toBeCloseTo(2 / 3, 10);
    // The eagle note never came back for "sleep tracking": a recall miss, which
    // the oracle column separates from a ranking miss.
    const miss = out.per_query[2];
    expect(miss).toMatchObject({
      id: "sleep",
      rank: null,
      hit_at: { 1: false, 3: false, 10: false },
      rr: 0,
    });
    expect(miss.top).toContain("health/sleep-tracking.md");
    expect(miss.top).not.toContain("notes/quick-note-eagle.md");
    expect(overall.mrr_at_10).toBeCloseTo(2 / 3, 10);
    expect(overall.oracle).toBeCloseTo(2 / 3, 10);
    const paraphrase = out.rows.find((r: { class: string | null }) => r.class === "paraphrase");
    expect(paraphrase.hit_at["1"]).toBe(0);
  });

  test("a no-answer query is reported, never scored", async () => {
    const set = writeSet("no-answer.jsonl", [
      TOP1[0],
      { id: "none", q: "star guide", class: "no-answer", expected: [] },
    ]);
    const { code, out } = await evalJson(["--set", set], runCliInProcess);
    expect(code).toBe(0);
    const overall = out.rows.find((r: { class: string | null }) => r.class === null);
    expect(overall.n).toBe(1);
    expect(overall.hit_at["1"]).toBe(1);
    const noAnswer = out.rows.find((r: { class: string | null }) => r.class === "no-answer");
    expect(noAnswer).toMatchObject({ n: 1, hit_at: null, mrr_at_10: null, oracle: null });
    expect(noAnswer.top1_score_median).toBeGreaterThan(0);
    const query = out.per_query.find((o: { id: string }) => o.id === "none");
    expect(query).toMatchObject({ rank: null, hit_at: null, rr: null });
    expect(query.top1_score).toBeGreaterThan(0);
    expect(query.top[0]).toBe("studies/star-bearings.md");
    expect(noAnswer.top1_score_median).toBe(query.top1_score);
  });

  test("a relative --out is relative to the brain root", async () => {
    const set = writeSet("rel.jsonl", TOP1);
    const { code, out } = await evalJson(["--set", set, "--out", "evals/runs/relative.json"]);
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(join(root, "evals", "runs", "relative.json"), "utf-8"))).toEqual(
      out,
    );
  });

  test("--out writes the same envelope that --json prints", async () => {
    const set = writeSet("out.jsonl", TOP1);
    const outPath = join(root, "evals", "runs", "latest.json");
    const { code, out } = await evalJson(["--set", set, "--out", outPath]);
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(outPath, "utf-8"))).toEqual(out);
    expect(out.meta.set).toBe("evals/out.jsonl");
    expect(out.meta.set_sha256).toBe(
      new Bun.CryptoHasher("sha256").update(readFileSync(set)).digest("hex"),
    );
  });

  test("the default set is evals/retrieval.jsonl under the brain root", async () => {
    // The default set also works without a date header.
    writeFileSync(join(root, "evals", "retrieval.jsonl"), JSON.stringify(TOP1[0]) + "\n");
    const { code, out } = await evalJson([]);
    expect(code).toBe(0);
    expect(out.meta.set).toBe("evals/retrieval.jsonl");
    expect(out.per_query.map((o: { id: string }) => o.id)).toEqual(["scope"]);
  });
});

describe("validity gates exit 2 with no score", () => {
  test("an expected path that does not exist", async () => {
    const set = writeSet("missing-path.jsonl", [
      TOP1[0],
      { ...TOP1[1], expected: ["health/no-such-note.md"] },
    ]);
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "fts",
      "--json",
      "--set",
      set,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    // The not-indexed gate would also refuse this path, so the assertion is
    // on the missing-on-disk diagnostic itself.
    expect(stderr).toContain("1 expected path(s) do not exist in the brain");
    expect(stderr).toContain("knee: health/no-such-note.md");
  });

  // Assets are indexed only on an embedding run, so the rows are staged
  // directly; the freshness gate checks markdown only, so nothing else
  // would notice an asset that is now a directory.
  test("an indexed expected asset that is now a directory, or a link to one", async () => {
    const assetRoot = makeTempBrain();
    try {
      await indexFixture(assetRoot);
      const db = new Database(join(assetRoot, ".brain-index", "brain.db"));
      try {
        for (const path of ["studies/star-chart.pdf", "studies/star-link.pdf"]) {
          db.run(
            "INSERT INTO documents(path,title,type,status,created,updated,content,asset_type,indexed_at) VALUES (?,?,?,?,?,?,?,?,?)",
            [
              path,
              "Star chart",
              "study",
              "active",
              "2026-07-01",
              "2026-07-01",
              "",
              "application/pdf",
              "2026-07-01",
            ],
          );
        }
      } finally {
        db.close();
      }
      // The fixture's real PDF, replaced by a directory of the same name.
      rmSync(join(assetRoot, "studies", "star-chart.pdf"));
      mkdirSync(join(assetRoot, "studies", "star-chart.pdf"));
      symlinkSync(
        join(assetRoot, "studies", "navigation"),
        join(assetRoot, "studies", "star-link.pdf"),
      );

      for (const path of ["studies/star-chart.pdf", "studies/star-link.pdf"]) {
        const set = writeSet(
          "not-a-file.jsonl",
          [TOP1[0], { ...TOP1[1], expected: [path] }],
          assetRoot,
        );
        const { code, stdout, stderr } = await runCli(assetRoot, [
          "eval",
          "--mode",
          "fts",
          "--json",
          "--set",
          set,
        ]);
        expect(stderr).toContain("are not regular files");
        expect(stderr).toContain(`knee: ${path}`);
        expect(code).toBe(2);
        expect(stdout).toBe("");
      }
    } finally {
      cleanup(assetRoot);
    }
  });

  // The outside file is real, so without containment the path would exist
  // and a later gate (not indexed) would refuse with another message.
  test("an expected path that escapes the brain root by ..", async () => {
    const escape = `../${basename(outside)}/outside.md`;
    expect(existsSync(join(root, escape))).toBe(true);
    const set = writeSet("escape.jsonl", [TOP1[0], { ...TOP1[1], expected: [escape] }]);
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "fts",
      "--json",
      "--set",
      set,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("resolve outside the brain root");
    expect(stderr).toContain(`knee: ${escape}`);
  });

  test("an expected path that escapes the brain root through a symlink", async () => {
    symlinkSync(join(outside, "outside.md"), join(root, "notes", "linked-out.md"));
    try {
      const set = writeSet("escape-link.jsonl", [
        TOP1[0],
        { ...TOP1[1], expected: ["notes/linked-out.md"] },
      ]);
      const { code, stdout, stderr } = await runCli(root, [
        "eval",
        "--mode",
        "fts",
        "--json",
        "--set",
        set,
      ]);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain("resolve outside the brain root");
      expect(stderr).toContain("knee: notes/linked-out.md");
    } finally {
      rmSync(join(root, "notes", "linked-out.md"));
    }
  });

  test("an expected path that exists but is not indexed", async () => {
    const set = writeSet("unindexed.jsonl", [{ ...TOP1[0], expected: ["brain.config.ts"] }]);
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "fts",
      "--json",
      "--set",
      set,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("not in the index");
    expect(stderr).toContain("scope: brain.config.ts");
  });

  test("--mode vector with no provider names the degradation and scores nothing", async () => {
    const set = writeSet("vector.jsonl", TOP1);
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "vector",
      "--json",
      "--set",
      set,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("vector lane degraded");
    expect(stderr).toContain("no embedding provider configured");
  });

  test("--mode hybrid with no provider refuses instead of scoring the FTS fallback", async () => {
    const set = writeSet("hybrid.jsonl", TOP1);
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "hybrid",
      "--json",
      "--set",
      set,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain('hybrid lane degraded on query "scope"');
    expect(stderr).toContain("no embedding provider configured");
  });

  test("a missing set points at docs/evaluating-search.md", async () => {
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "fts",
      "--json",
      "--set",
      join(root, "evals", "nope.jsonl"),
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("no query set at evals/nope.jsonl");
    expect(stderr).toContain("docs/evaluating-search.md");
  });

  test("an empty set points at docs/evaluating-search.md", async () => {
    const set = join(root, "evals", "empty.jsonl");
    writeFileSync(set, "\n");
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "fts",
      "--json",
      "--set",
      set,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("evals/empty.jsonl has no queries");
    expect(stderr).toContain("docs/evaluating-search.md");
  });
});

describe("--out stays inside the brain", () => {
  const refusedOut = async (out: string) => {
    const set = writeSet("out-escape.jsonl", TOP1);
    const result = await runCli(root, [
      "eval",
      "--mode",
      "fts",
      "--json",
      "--set",
      set,
      "--out",
      out,
    ]);
    expect(result.stdout).toBe("");
    return result;
  };

  test("an absolute path outside the brain is refused before anything is written", async () => {
    const target = join(outside, "abs.json");
    const { code, stderr } = await refusedOut(target);
    expect(code).toBe(2);
    expect(stderr).toContain("Output path is not inside the brain");
    expect(existsSync(target)).toBe(false);
  });

  // --mode vector with no provider would refuse (exit 2) after searching;
  // the out-path check answers first, before any search runs.
  test("the out path is checked before the run, not only at the write", async () => {
    const set = writeSet("out-first.jsonl", TOP1);
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "vector",
      "--json",
      "--set",
      set,
      "--out",
      join(outside, "first.json"),
    ]);
    expect(stderr).toContain("Output path is not inside the brain");
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(existsSync(join(outside, "first.json"))).toBe(false);
  });

  test("a .. traversal out of the brain is refused", async () => {
    const { code, stderr } = await refusedOut(`../${basename(outside)}/traversal.json`);
    expect(code).toBe(2);
    expect(stderr).toContain("Output path is not inside the brain");
    expect(existsSync(join(outside, "traversal.json"))).toBe(false);
  });

  test("a symlinked directory inside the brain does not redirect the write", async () => {
    symlinkSync(outside, join(root, "evals", "linked-dir"));
    const { code, stderr } = await refusedOut("evals/linked-dir/through-dir.json");
    expect(code).toBe(2);
    expect(stderr).toContain("Output path is not inside the brain");
    expect(existsSync(join(outside, "through-dir.json"))).toBe(false);
  });

  test("an absolute path through a symlinked directory that leaves the brain is refused (#3422)", async () => {
    symlinkSync(outside, join(root, "evals", "abs-linked-dir"));
    const { code, stderr } = await refusedOut(
      join(root, "evals", "abs-linked-dir", "through-abs.json"),
    );
    expect(code).toBe(2);
    expect(stderr).toContain("Output path is not inside the brain");
    expect(existsSync(join(outside, "through-abs.json"))).toBe(false);
  });

  test("a symlinked file inside the brain does not redirect the write", async () => {
    const target = join(outside, "through-file.json");
    writeFileSync(target, "untouched");
    symlinkSync(target, join(root, "evals", "linked-file.json"));
    const { code, stderr } = await refusedOut("evals/linked-file.json");
    expect(code).toBe(2);
    expect(stderr).toContain("Output path is not inside the brain");
    expect(readFileSync(target, "utf-8")).toBe("untouched");
  });
});

describe("usage errors exit 2 under brain eval (1 is kept for a failed gate)", () => {
  test("a malformed line names its line number", async () => {
    const set = join(root, "evals", "malformed.jsonl");
    writeFileSync(
      set,
      JSON.stringify(TOP1[0]) + "\n" + JSON.stringify({ id: "x", q: "y", class: "exact" }) + "\n",
    );
    const { code, stdout, stderr } = await runCli(root, [
      "eval",
      "--mode",
      "fts",
      "--json",
      "--set",
      set,
    ]);
    expect(code).toBe(2);
    expect(stdout).toBe("");
    expect(stderr).toContain("line 2");
    expect(stderr).toContain("expected");
  });

  test("an unknown --mode, including an inherited property name", async () => {
    for (const mode of ["semantic", "toString", "constructor", "__proto__"]) {
      const { code, stdout, stderr } = await runCliInProcess(root, [
        "eval",
        "--mode",
        mode,
        "--json",
      ]);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain(`--mode must be one of fts, vector, hybrid, all (got "${mode}")`);
    }
  });

  test("a value option given no value is refused, not defaulted", async () => {
    const set = writeSet("bare.jsonl", TOP1);
    for (const flag of [
      "--k",
      "--mode",
      "--rerank",
      "--out",
      "--set",
      "--now",
      "--budgets",
      "--baseline",
      "--max-net-loss",
      "--must-pass",
    ]) {
      const { code, stdout, stderr } = await runCliInProcess(root, [
        "eval",
        "--set",
        set,
        "--mode",
        "fts",
        flag,
        "--json",
      ]);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain(`${flag} requires a value`);
    }
  });

  test("a cutoff past the supported bound is refused before searching", async () => {
    const set = writeSet("big-k.jsonl", TOP1);
    const limit = await evalJson(["--set", set, "--k", "1000"], runCliInProcess);
    expect(limit.code, limit.stderr).toBe(0);
    expect(limit.out.meta.k).toEqual([1000]);
    expect(limit.out.rows[0].hit_at).toEqual({ 1000: 1 });
    for (const k of ["1001", "9007199254740993", "9".repeat(400)]) {
      const { code, stdout, stderr } = await runCliInProcess(root, [
        "eval",
        "--set",
        set,
        "--mode",
        "fts",
        "--k",
        k,
        "--json",
      ]);
      expect(code).toBe(2);
      expect(stdout).toBe("");
      expect(stderr).toContain("--k cutoffs go up to 1000");
    }
  });
});

describe("a stale index", () => {
  let stale: string;
  beforeEach(async () => {
    stale = makeTempBrain();
    await indexFixture(stale);
    writeSet("retrieval.jsonl", TOP1, stale);
  });
  afterEach(() => cleanup(stale));

  test("an edit after the last index run is refused until the next one", async () => {
    const first = await runCli(stale, ["eval", "--mode", "fts", "--json"]);
    expect(first.code).toBe(0);

    appendFileSync(join(stale, "health", "knee-injury.md"), "\nOne more line.\n");
    const refused = await runCli(stale, ["eval", "--mode", "fts", "--json"]);
    expect(refused.code).toBe(2);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("health/knee-injury.md: changed since it was indexed");

    expect((await runCli(stale, ["index", "--json"])).code).toBe(0);
    const recovered = await runCli(stale, ["eval", "--mode", "fts", "--json"]);
    expect(recovered.code, recovered.stderr).toBe(0);
    const original = JSON.parse(first.stdout).per_query;
    // The edit changes the index, but all three answers must still be found.
    for (const result of [original, JSON.parse(recovered.stdout).per_query]) {
      expect(result.map((row: { id: string; rank: number }) => [row.id, row.rank])).toEqual([
        ["scope", 1],
        ["knee", 1],
        ["sleep", 1],
      ]);
    }
  });

  test("a note with an invalid byte is fresh once indexed, and another invalid byte is a change", async () => {
    const path = join(stale, "health", "knee-injury.md");
    const text = readFileSync(path);
    // Both decode to U+FFFD, so only the bytes tell them apart.
    const put = (byte: number) =>
      writeFileSync(path, Buffer.concat([text, Buffer.from([10, byte, 10])]));
    const score = () => runCliInProcess(stale, ["eval", "--mode", "fts", "--json"]);
    const fresh = async (...args: string[]) => {
      expect((await runCliInProcess(stale, ["index", ...args, "--json"])).code).toBe(0);
      const scored = await score();
      expect(scored.code, scored.stderr).toBe(0);
    };
    put(0xff);
    await fresh();
    await fresh("--force");
    put(0xfe);
    const refused = await score();
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("health/knee-injury.md: changed since it was indexed");
    await fresh();
  });

  // Root reads through any mode, so the file cannot be made unreadable there.
  test.skipIf(process.getuid?.() === 0)(
    "an indexed file that cannot be read is refused, naming it",
    async () => {
      const path = join(stale, "health", "sleep-tracking.md");
      chmodSync(path, 0o000);
      try {
        const refused = await runCli(stale, ["eval", "--mode", "fts", "--json"]);
        expect(refused.code).toBe(2);
        expect(refused.stdout).toBe("");
        expect(refused.stderr).toContain(
          "health/sleep-tracking.md: cannot be read to check it against the index",
        );
      } finally {
        chmodSync(path, 0o644);
      }
    },
  );
});
