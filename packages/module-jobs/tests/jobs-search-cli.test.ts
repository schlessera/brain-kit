import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cleanup, makeTempBrain, runCli } from "../../core/tests/cli-harness";
import { runCliInProcess } from "../../core/tests/cli-in-process-runner";
import { openDatabase } from "../src/db";
import { ingestJobs } from "../src/scrape";
import type { JobRow, RawJob } from "../src/types";

// Shorter documents rank higher for the single shared title term. The best
// match is deliberately neither the first nor the last inserted row.
const rankedIds = [2, 1, ...Array.from({ length: 63 }, (_, i) => i + 3)];
const roots: string[] = [];
const packageRoot = resolve(import.meta.dir, "..");
afterAll(() => {
  for (const root of roots) cleanup(root);
});

function fixture(seed = false, dbPath = "jobs.db"): string {
  const root = makeTempBrain({ empty: true });
  roots.push(root);
  const moduleDir = join(root, "modules/jobs");
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(
    join(moduleDir, "module.ts"),
    `export { default } from ${JSON.stringify(join(packageRoot, "src/module.ts"))};\n`,
  );
  cpSync(join(packageRoot, "skills"), join(moduleDir, "skills"), { recursive: true });
  cpSync(join(packageRoot, "README.md"), join(moduleDir, "README.md"));
  writeFileSync(
    join(root, "brain.config.json"),
    JSON.stringify({
      modules: { "./modules/jobs": { criteria: "career/criteria.md", dbPath } },
    }),
  );
  if (seed) {
    const path = join(root, dbPath);
    mkdirSync(dirname(path), { recursive: true });
    const db = openDatabase(path);
    try {
      const jobs: RawJob[] = Array.from({ length: 66 }, (_, i) => ({
        source: "remoteok",
        source_id: `ithaca-${i}`,
        title: `Ithaca navigation role ${String(i).padStart(2, "0")}`,
        company: "Ithaca Fleet",
        description: "Odysseus seeks a crew. " + "sailing ".repeat(i + 10),
        url: `https://example.com/jobs/ithaca-${i}`,
      }));
      jobs[0].description = "Bronze loom " + "sailing ".repeat(8);
      jobs[1] = {
        ...jobs[1],
        description: "Bronze <b>helm</b>",
        tags: ["trireme", "oars"],
        location: "Ithaca",
        salary_min: 42000,
        salary_max: 56000,
        salary_currency: "EUR",
        published_at: "2026-07-12T08:30:00Z",
      };
      jobs[65].description = "Beacon";
      jobs.push({
        source: "remoteok",
        source_id: "scheria",
        title: "Weaver",
        company: "Scheria",
        description: "Helm OR loom",
      });
      expect(ingestJobs(db, jobs).new).toBe(67);
      // FTS rank must also win over the module's own relevance score.
      db.exec("UPDATE jobs SET relevance_score = 95 WHERE id = 1");
      db.exec("UPDATE jobs SET is_duplicate = 1 WHERE id = 66");
      db.exec("UPDATE jobs SET relevance_score = 81.6, review_status = 'starred' WHERE id = 2");
      // A tie would let SQLite choose the order of the tied rows.
      const ranks = db
        .query("SELECT rank FROM jobs_fts WHERE jobs_fts MATCH 'navigation'")
        .all() as { rank: number }[];
      expect(new Set(ranks.map(({ rank }) => rank)).size).toBe(66);
    } finally {
      db.close();
    }
  }
  return root;
}

let populated: string;
beforeAll(() => {
  populated = fixture(true);
});

const invalidValues = [
  ["nonnumeric", "abc"],
  ["zero", "0"],
  ["negative", "-1"],
  ["fraction", "1.5"],
  ["infinity", "Infinity"],
  ["negative infinity", "-Infinity"],
  ["NaN", "NaN"],
  ["overflow", "1e309"],
  ["unsafe integer", "9007199254740992"],
  ["empty", ""],
  ["whitespace", " "],
] as const;

const invalidCases: readonly (readonly [string, readonly string[]])[] = [
  ...invalidValues.map(([name, value]) => [name, ["--limit", value, "--json"]] as const),
  ["missing at end", ["--json", "--limit"]],
  ["missing before a flag", ["--limit", "--json"]],
];

for (const [name, flags] of invalidCases) {
  for (const seeded of [false, true]) {
    test.serial(
      `jobs search gives usage for ${name} with ${seeded ? "populated" : "absent"} database`,
      async () => {
        const root = seeded ? populated : fixture();
        const path = join(root, "jobs.db");
        expect(existsSync(path)).toBe(seeded);
        // Exercise real process exits and streams on both database states. Run
        // the other argument variants serially through the same CLI entry point.
        const run = name === "missing before a flag" ? runCli : runCliInProcess;
        const result = await run(root, ["jobs", "search", "navigation", ...flags]);
        // Keep this before the usage assertion: it independently observes opening
        // with CREATE, even when the later SQL query fails for the expected reason.
        expect(existsSync(path)).toBe(seeded);
        expect(result.stderr).toContain("--limit must be a positive safe integer");
        expect(result.stderr).toContain("Usage: brain jobs search");
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).not.toMatch(/datatype mismatch|SQLITE|SQLiteError/);
      },
    );
  }
}

for (const [name, flags, count] of [
  ["default", [], 20],
  ["one", ["--limit", "1"], 1],
  ["two", ["--limit", "2"], 2],
  ["above default", ["--limit", "25"], 25],
  ["above review tool cap", ["--limit", "60"], 60],
  ["largest safe integer", ["--limit", String(Number.MAX_SAFE_INTEGER)], 65],
  ["existing numeric notation", ["--limit", "1e1"], 10],
] as const) {
  test.serial(
    `jobs search preserves the nonempty JSON envelope and order for ${name}`,
    async () => {
      const run = name === "default" ? runCli : runCliInProcess;
      const result = await run(populated, ["jobs", "search", "navigation", ...flags, "--json"]);
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const body = JSON.parse(result.stdout) as { query: string; results: JobRow[] };
      expect(Object.keys(body).sort()).toEqual(["query", "results"]);
      expect(body.query).toBe("navigation");
      expect(
        body.results.map((job) => job.id),
        "SEARCH_RANKED_LIMIT",
      ).toEqual(rankedIds.slice(0, count));
      expect(body.results[0], "SEARCH_JOB_FIELDS").toMatchObject({
        title: "Ithaca navigation role 01",
        company: "Ithaca Fleet",
        source: "remoteok",
        source_id: "ithaca-1",
        url: "https://example.com/jobs/ithaca-1",
        description: "Bronze <b>helm</b>",
        description_text: "Bronze helm",
        review_status: "starred",
        relevance_score: 81.6,
        location: "Ithaca",
        salary_min: 4200000,
        salary_max: 5600000,
        salary_currency: "EUR",
      });
    },
  );
}

test("jobs search preserves multiword queries and human output", async () => {
  const json = await runCli(populated, [
    "jobs",
    "search",
    "Ithaca",
    "navigation",
    "--limit",
    "2",
    "--json",
  ]);
  expect(json.code).toBe(0);
  expect(json.stderr).toBe("");
  const body = JSON.parse(json.stdout) as { query: string; results: JobRow[] };
  expect(body.query).toBe("Ithaca navigation");
  expect(body.results.map((job) => job.id)).toEqual([2, 1]);
  const human = await runCli(populated, [
    "jobs",
    "search",
    "navigation",
    "--limit",
    "2",
    "--human",
  ]);
  expect(human.code).toBe(0);
  expect(human.stderr).toBe("");
  expect(
    human.stdout
      .trimEnd()
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
    "SEARCH_HUMAN_ROWS",
  ).toEqual([
    'Search results for "navigation": 2 jobs',
    "#1 [82] Ithaca navigation role 01 (id:2)",
    "Ithaca Fleet | Ithaca | €42,000 - €56,000",
    "Source: remoteok | Published: 2026-07-12 | Status: starred",
    "Tags: trireme, oars",
    "https://example.com/jobs/ithaca-1",
    "#2 [95] Ithaca navigation role 00 (id:1)",
    "Ithaca Fleet",
    "Source: remoteok | Status: pending",
    "https://example.com/jobs/ithaca-0",
  ]);
});

test("invalid limits are refused before opening an existing corrupt database", async () => {
  const root = fixture();
  writeFileSync(join(root, "jobs.db"), "fictional corrupt database sentinel");
  const result = await runCli(root, ["jobs", "search", "navigation", "--limit", "abc", "--json"]);
  expect(result.stderr).toContain("--limit must be a positive safe integer");
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(readFileSync(join(root, "jobs.db"), "utf8"), "SEARCH_CORRUPT_UNTOUCHED").toBe(
    "fictional corrupt database sentinel",
  );
});

test("jobs search uses the configured database path", async () => {
  const root = fixture(true, "data/opportunities.db");
  const result = await runCli(root, ["jobs", "search", "navigation", "--limit", "2", "--json"]);
  expect(result.code).toBe(0);
  const body = JSON.parse(result.stdout) as { query: string; results: JobRow[] };
  expect(body.results.map((job) => job.id)).toEqual([2, 1]);
  expect(existsSync(join(root, "jobs.db"))).toBe(false);
});

test("valid search retains initialization of an absent database and its empty envelope", async () => {
  const root = fixture();
  const result = await runCli(root, ["jobs", "search", "navigation", "--json"]);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ query: "navigation", results: [] });
  expect(existsSync(join(root, "jobs.db"))).toBe(true);
});

test.serial("search without a query refuses before database creation", async () => {
  const root = fixture();
  const result = await runCliInProcess(root, ["jobs", "search", "--limit", "2", "--json"]);
  expect(existsSync(join(root, "jobs.db")), "SEARCH_QUERY_REQUIRED").toBe(false);
  expect(result.code).toBe(1);
  expect(result.stdout).toBe("");
  expect(result.stderr.trim(), "SEARCH_QUERY_USAGE").toBe(
    "Usage: jobs search <query> [--limit <n>]",
  );
});

for (const [name, words, query, ids] of [
  [
    "requires both terms across a limit flag",
    ["bronze", "--limit", "5", "helm"],
    "bronze helm",
    [2],
  ],
  ["matches tags without a title match", ["trireme"], "trireme", [2]],
  ["treats a boolean operator as a word", ["OR"], "OR", [67]],
  ["strips embedded quotes for matching", ['he"lm', "loom"], 'he"lm loom', [67]],
  ["ignores a punctuation token beside a word", ["!!!", "weaver"], "!!! weaver", [67]],
  ["returns no matches for punctuation alone", ["!!!"], "!!!", []],
  ["omits a duplicate even when it is the only match", ["beacon"], "beacon", []],
] as const) {
  test.serial(`jobs search ${name}`, async () => {
    const result = await runCliInProcess(populated, ["jobs", "search", ...words, "--json"]);
    expect(result.code, "SEARCH_TERMS_EXIT").toBe(0);
    expect(result.stderr).toBe("");
    const body = JSON.parse(result.stdout) as { query: string; results: JobRow[] };
    expect(body.query, "SEARCH_ORIGINAL_QUERY").toBe(query);
    expect(
      body.results.map((job) => job.id),
      "SEARCH_TERM_MATCHES",
    ).toEqual([...ids]);
  });
}

test.serial("human search reports the original query when nothing matches", async () => {
  const result = await runCliInProcess(populated, [
    "jobs",
    "search",
    "empty",
    "harbour",
    "--human",
  ]);
  expect(result.code, "SEARCH_EMPTY_EXIT").toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout.trim(), "SEARCH_EMPTY_MESSAGE").toBe('No results for "empty harbour"');
});
