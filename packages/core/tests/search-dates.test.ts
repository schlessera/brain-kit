/**
 * Date filters and date sorts on `brain search` and `brain_search` (#410).
 *
 * A temp copy of the fixture corpus gains "lantern" docs whose `updated` and
 * `deadline` sit one day either side of a boundary, so each inclusive bound
 * is tested on its own document, plus offset and malformed dates. "beacon"
 * docs carry the sort tests: their text-match order is the reverse of their
 * date order, so a sort that did not run would leave them in score order.
 * The copy keeps the pinned corpus counts elsewhere untouched.
 */

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

import { BRAIN_BIN, cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";

interface Doc {
  updated: string;
  deadline?: string;
  body?: string;
  tag?: string;
}

// updated: 08-09 / 08-10 / 08-11 around 2026-08-10; deadline: 10-09 / 10-10 /
// 10-11 around 2026-10-10.
const DOCS: Record<string, Doc> = {
  "notes/lantern-a.md": { updated: "2026-08-09", deadline: "2026-10-09" },
  "notes/lantern-b.md": { updated: "2026-08-10", deadline: "2026-10-10" },
  "notes/lantern-c.md": { updated: "2026-08-11", deadline: "2026-10-11" },
  // A quoted timestamp stays a string with its time on it.
  "notes/lantern-timed.md": { updated: '"2026-08-10T09:30:00Z"' },
  // Offsets: 00:30 at +02:00 is still 08-09 in UTC; 23:30 at -02:00 is
  // already 08-10.
  "notes/lantern-east.md": { updated: '"2026-08-10T00:30:00+02:00"' },
  "notes/lantern-west.md": { updated: '"2026-08-09T23:30:00-02:00"' },
  // Malformed dates survive indexing as strings. SQLite alone would read
  // 2026-02-30 as March 2 and "now" as the current time.
  "notes/lantern-garbled.md": { updated: '"not-a-date"', deadline: '"someday"' },
  // Positive control for the day SQLite would assign to February 30.
  "notes/lantern-march.md": { updated: "2026-03-02", deadline: "2026-03-02" },
  "notes/lantern-rollover.md": { updated: '"2026-02-30"', deadline: '"2026-02-30"' },
  "notes/lantern-now.md": { updated: '"now"', deadline: '"now"' },
  "notes/lantern-midnight.md": { updated: '"2026-08-10T24:00:00"', deadline: '"2026-08-10T"' },
  // Two instants within one second: flare-early is the stronger text match,
  // flare-late the newer update.
  "notes/flare-early.md": {
    updated: '"2026-08-10T09:30:00.100Z"',
    body: "flare flare flare flare",
  },
  "notes/flare-late.md": { updated: '"2026-08-10T09:30:00.900Z"', body: "flare" },
  // Two deadlines within one second on 2026-12-05: tick-b is due first, tick-a
  // was updated later (the filter-only tie-break).
  "notes/tick-a.md": { updated: "2026-08-02", deadline: '"2026-12-05T09:00:00.900Z"' },
  "notes/tick-b.md": { updated: "2026-08-01", deadline: '"2026-12-05T09:00:00.100Z"' },
  "notes/lantern-far.md": { updated: "2026-08-03", deadline: "2099-01-01" },
  "notes/lantern-past.md": { updated: "2026-08-01", deadline: "2000-01-01" },
  // The stronger match is later by update time, but the two deadlines
  // are the same instant. The third note has no usable sort key.
  "notes/oarlock-west.md": {
    tag: "rowing",
    updated: '"2026-07-11T23:30:00-02:00"',
    deadline: '"2026-07-12T02:00:00+02:00"',
    body: "oarlock oarlock oarlock",
  },
  "notes/oarlock-east.md": {
    tag: "rowing",
    updated: '"2026-07-12T00:30:00Z"',
    deadline: "2026-07-12",
    body: "oarlock",
  },
  "notes/oarlock-draft.md": { tag: "rowing", updated: '"someday"', body: "oarlock oarlock" },
  // Text-match strength falls from beacon-u to beacon-3, while the deadline
  // gets earlier and the update newer. beacon-u has no deadline and the
  // oldest update.
  "notes/beacon-u.md": { updated: "2026-05-01", body: "beacon beacon beacon beacon beacon beacon" },
  "notes/beacon-1.md": {
    updated: "2026-05-02",
    deadline: "2026-12-03",
    body: "beacon beacon beacon beacon",
  },
  "notes/beacon-2.md": { updated: "2026-05-03", deadline: "2026-12-02", body: "beacon beacon" },
  "notes/beacon-3.md": { updated: "2026-05-04", deadline: "2026-12-01", body: "beacon" },
};

let root: string;

beforeAll(async () => {
  searches.clear();
  root = makeTempBrain();
  mkdirSync(join(root, "notes"), { recursive: true });
  for (const [path, { updated, deadline, body, tag }] of Object.entries(DOCS)) {
    // A beacon note's title leaves out "beacon": its match strength is its body's alone.
    const title =
      tag ??
      (path.includes("beacon") ? `Signal ${path.replace("beacon", "signal")}` : `Lantern ${path}`);
    const lines = [
      "---",
      "type: note",
      `title: "${title}"`,
      "created: 2026-01-01",
      `updated: ${updated}`,
      `tags: [${tag ?? "t"}]`,
    ];
    if (deadline) lines.push(`deadline: ${deadline}`);
    lines.push(
      "---",
      "",
      body ?? "Check the lantern wick.",
      "Some shared filler text for every note.",
      "",
    );
    writeFileSync(join(root, path), lines.join("\n"));
  }
  const idx = await runCli(root, ["index", "--json"]);
  expect(idx.code, idx.stderr).toBe(0);
  expect(JSON.parse(idx.stdout).added).toBeGreaterThanOrEqual(Object.keys(DOCS).length);
});

afterAll(() => cleanup(root));

// This suite indexes once and never edits the corpus. Run each distinct CLI
// invocation once, sharing only its immutable result across boundary checks.
const searches = new Map<string, readonly string[]>();
async function search(...args: string[]): Promise<readonly string[]> {
  const limit = args.includes("--limit") ? [] : ["--limit", "50"];
  const argv = ["search", ...args, ...limit, "--json"];
  const key = JSON.stringify(argv);
  const cached = searches.get(key);
  if (cached) return cached;
  const { stdout, stderr, code } = await runCliInProcess(root, argv);
  if (code !== 0) throw new Error(`exit ${code}: ${stderr}`);
  const { results, warnings } = JSON.parse(stdout);
  expect(warnings, key).toEqual([]);
  const paths: readonly string[] = Object.freeze(results.map((r: { path: string }) => r.path));
  // Every query here includes a valid match, even the exclusion cases.
  expect(paths.length, key).toBeGreaterThan(0);
  searches.set(key, paths);
  return paths;
}

// Keep the real process boundary for both search lanes. The remaining
// permutations run serially against the same indexed, unchanged brain.
test("the bin combines all four date bounds and respects explicit upcoming options", async () => {
  // Dropping one bound admits tick-b, lantern-c, lantern-a or lantern-far,
  // respectively. Each of the two matches sits on two inclusive boundaries.
  const bounds = await runCli(root, [
    "search",
    "--updated-since",
    "2026-08-02",
    "--updated-before",
    "2026-08-10",
    "--deadline-from",
    "2026-10-10",
    "--deadline-to",
    "2026-12-05",
    "--sort",
    "deadline",
    "--json",
  ]);
  expect(bounds.code, bounds.stderr).toBe(0);
  expect(JSON.parse(bounds.stdout).results).toMatchObject([
    { path: "notes/lantern-b.md", updated: "2026-08-10", deadline: "2026-10-10" },
    { path: "notes/tick-a.md", updated: "2026-08-02", deadline: "2026-12-05T09:00:00.900Z" },
  ]);

  const ranked = await runCli(root, [
    "search",
    "beacon",
    "--mode",
    "fts",
    "--rerank",
    "none",
    "--upcoming",
    "--deadline-from",
    "2026-12-01",
    "--sort",
    "score",
    "--json",
  ]);
  expect(ranked.code, ranked.stderr).toBe(0);
  expect(JSON.parse(ranked.stdout).results.map((r: { path: string }) => r.path)).toEqual([
    "notes/beacon-1.md",
    "notes/beacon-2.md",
    "notes/beacon-3.md",
  ]);
});

test.serial("invalid date flags name the option and leave stdout empty", async () => {
  for (const flag of ["--updated-since", "--updated-before", "--deadline-from", "--deadline-to"]) {
    const run = await runCliInProcess(root, ["search", "lantern", flag, "2026-02-29", "--json"]);
    expect(run.code, flag).toBe(1);
    expect(run.stdout, flag).toBe("");
    expect(run.stderr).toContain(`${flag} needs a date written YYYY-MM-DD`);
  }
});

// Each bound runs through the full-text lane (a query) and the filter-only
// lane (no query), which build their SQL separately.
for (const [lane, query] of [
  ["full-text", ["lantern", "--mode", "fts"]],
  ["filter-only", []],
] as const) {
  describe.serial(`${lane} lane`, () => {
    // One immutable result owns all boundaries for its exact lane/flag query.
    for (const [flag, date, included, excluded] of [
      ["--updated-since", "2026-08-10", ["notes/lantern-b.md"], "notes/lantern-a.md"],
      [
        "--updated-before",
        "2026-08-10",
        ["notes/lantern-b.md", "notes/lantern-timed.md"],
        "notes/lantern-c.md",
      ],
      ["--deadline-from", "2026-10-10", ["notes/lantern-b.md"], "notes/lantern-a.md"],
      ["--deadline-to", "2026-10-10", ["notes/lantern-b.md"], "notes/lantern-c.md"],
    ] as const) {
      test(`${flag} includes its own date and excludes the adjacent day`, async () => {
        const paths = await search(...query, flag, date);
        for (const path of included) expect(paths).toContain(path);
        expect(paths).not.toContain(excluded);
      });
    }
    test("a deadline filter excludes documents without a deadline", async () => {
      const paths = await search(...query, "--deadline-to", "2099-12-31");
      expect(paths).toContain("notes/lantern-b.md");
      expect(paths).not.toContain("notes/lantern-timed.md");
    });
    test("--sort deadline orders earliest first", async () => {
      const paths = await search(
        ...query,
        "--deadline-from",
        "2026-10-09",
        "--deadline-to",
        "2026-11-30",
        "--sort",
        "deadline",
      );
      expect(paths).toEqual(["notes/lantern-a.md", "notes/lantern-b.md", "notes/lantern-c.md"]);
    });
  });
}

describe.serial("stored dates are compared as UTC days", () => {
  test("an offset timestamp late on the previous UTC day is excluded by --updated-since", async () => {
    expect(await search("lantern", "--mode", "fts", "--updated-since", "2026-08-10")).not.toContain(
      "notes/lantern-east.md",
    );
  });
  test("an offset timestamp late on the previous UTC day is included by --updated-before that day", async () => {
    expect(await search("lantern", "--mode", "fts", "--updated-before", "2026-08-09")).toContain(
      "notes/lantern-east.md",
    );
  });
  test("a negative offset that crosses into the next UTC day is included by --updated-since", async () => {
    expect(await search("lantern", "--mode", "fts", "--updated-since", "2026-08-10")).toContain(
      "notes/lantern-west.md",
    );
  });
  test("a negative offset that crosses into the next UTC day is excluded by --updated-before the day before", async () => {
    expect(
      await search("lantern", "--mode", "fts", "--updated-before", "2026-08-09"),
    ).not.toContain("notes/lantern-west.md");
  });
  test("a malformed updated matches no bound", async () => {
    expect(await search("lantern", "--mode", "fts", "--updated-since", "2000-01-01")).not.toContain(
      "notes/lantern-garbled.md",
    );
    expect(
      await search("lantern", "--mode", "fts", "--updated-before", "2100-01-01"),
    ).not.toContain("notes/lantern-garbled.md");
  });
  test("a malformed deadline matches no bound", async () => {
    expect(await search("lantern", "--mode", "fts", "--deadline-from", "2000-01-01")).not.toContain(
      "notes/lantern-garbled.md",
    );
    expect(await search("lantern", "--mode", "fts", "--deadline-to", "2100-01-01")).not.toContain(
      "notes/lantern-garbled.md",
    );
  });
  for (const [value, path] of [
    ["2026-02-30", "notes/lantern-rollover.md"],
    ["now", "notes/lantern-now.md"],
    ["2026-08-10T24:00:00 / 2026-08-10T", "notes/lantern-midnight.md"],
  ] as const) {
    test(`a stored "${value}" matches no updated bound`, async () => {
      expect(
        await search("lantern", "--mode", "fts", "--updated-since", "2000-01-01"),
      ).not.toContain(path);
      expect(await search("--updated-before", "2100-01-01")).not.toContain(path);
    });
    test(`a stored "${value}" matches no deadline bound`, async () => {
      expect(
        await search(
          "lantern",
          "--mode",
          "fts",
          "--deadline-from",
          "2026-03-02",
          "--deadline-to",
          "2026-03-02",
        ),
      ).not.toContain(path);
      expect(
        await search("--deadline-from", "2000-01-01", "--deadline-to", "2100-01-01"),
      ).not.toContain(path);
    });
    test(`a stored "${value}" deadline sorts with the undated, after every valid deadline`, async () => {
      const paths = await search(
        "lantern",
        "--mode",
        "fts",
        "--rerank",
        "none",
        "--sort",
        "deadline",
      );
      expect(paths).toContain("notes/lantern-far.md");
      expect(paths.indexOf(path)).toBeGreaterThan(paths.indexOf("notes/lantern-far.md"));
    });
  }

  test("filter-only sorts normalize offset updates and put missing dates last", async () => {
    const updated = await search("--tag", "rowing", "--sort", "updated");
    expect(updated).toEqual([
      "notes/oarlock-west.md",
      "notes/oarlock-east.md",
      "notes/oarlock-draft.md",
    ]);
    const byDeadline = await search("--tag", "rowing", "--sort", "deadline");
    expect(byDeadline.at(-1)).toBe("notes/oarlock-draft.md");
    expect(byDeadline.slice(0, 2).sort()).toEqual([
      "notes/oarlock-east.md",
      "notes/oarlock-west.md",
    ]);
  });

  test("equal deadline instants preserve score order ahead of the undated result", async () => {
    const args = ["oarlock", "--mode", "fts", "--rerank", "none"];
    expect(await search(...args)).toEqual([
      "notes/oarlock-west.md",
      "notes/oarlock-draft.md",
      "notes/oarlock-east.md",
    ]);
    expect(await search(...args, "--sort", "deadline")).toEqual([
      "notes/oarlock-west.md",
      "notes/oarlock-east.md",
      "notes/oarlock-draft.md",
    ]);
  });

  test("--sort updated orders two updates within one second", async () => {
    const paths = await search("flare", "--mode", "fts", "--rerank", "none", "--sort", "updated");
    expect(paths).toEqual(["notes/flare-late.md", "notes/flare-early.md"]);
  });

  test("filter-only --sort deadline orders two deadlines within one second", async () => {
    const paths = await search(
      "--deadline-from",
      "2026-12-05",
      "--deadline-to",
      "2026-12-05",
      "--sort",
      "deadline",
    );
    expect(paths).toEqual(["notes/tick-b.md", "notes/tick-a.md"]);
  });

  test("malformed updated values sort last under --sort updated", async () => {
    const paths = await search("lantern", "--mode", "fts", "--rerank", "none", "--sort", "updated");
    const malformed = [
      "notes/lantern-garbled.md",
      "notes/lantern-midnight.md",
      "notes/lantern-now.md",
      "notes/lantern-rollover.md",
    ];
    expect(paths.slice(-4).sort()).toEqual(malformed);
  });
});

describe.serial("sorting a query's results", () => {
  // Reranking off, so the base order is the text-match score alone.
  const beacon = (...args: string[]) =>
    search("beacon", "--mode", "fts", "--rerank", "none", ...args);

  test("the premise: score order runs opposite to date order", async () => {
    expect(await beacon()).toEqual([
      "notes/beacon-u.md",
      "notes/beacon-1.md",
      "notes/beacon-2.md",
      "notes/beacon-3.md",
    ]);
  });

  test("--sort deadline orders dated results earliest first", async () => {
    expect((await beacon("--sort", "deadline")).slice(0, 3)).toEqual([
      "notes/beacon-3.md",
      "notes/beacon-2.md",
      "notes/beacon-1.md",
    ]);
  });

  test("--sort deadline puts an undated result last", async () => {
    expect((await beacon("--sort", "deadline")).at(-1)).toBe("notes/beacon-u.md");
  });

  test("--sort updated orders newest first", async () => {
    expect(await beacon("--sort", "updated")).toEqual([
      "notes/beacon-3.md",
      "notes/beacon-2.md",
      "notes/beacon-1.md",
      "notes/beacon-u.md",
    ]);
  });

  test("a date sort chooses the limit by date, not from the top of the score order", async () => {
    // beacon-3 has the weakest match and the earliest deadline and newest
    // update: a pool of only the best-scored candidates would miss it.
    expect(await beacon("--sort", "deadline", "--limit", "1")).toEqual(["notes/beacon-3.md"]);
    expect(await beacon("--sort", "updated", "--limit", "1")).toEqual(["notes/beacon-3.md"]);
  });

  test("--upcoming keeps future deadlines only, earliest first", async () => {
    setSystemTime(new Date("2026-07-12T12:00:00Z"));
    try {
      const paths = await search("lantern", "--mode", "fts", "--upcoming");
      expect(paths).toEqual([
        "notes/lantern-a.md",
        "notes/lantern-b.md",
        "notes/lantern-c.md",
        "notes/tick-b.md",
        "notes/tick-a.md",
        "notes/lantern-far.md",
      ]);
      const today = await search("oarlock", "--mode", "fts", "--rerank", "none", "--upcoming");
      expect(today).toEqual(["notes/oarlock-west.md", "notes/oarlock-east.md"]);
      const past = await search(
        "lantern",
        "--mode",
        "fts",
        "--upcoming",
        "--deadline-from",
        "2000-01-01",
        "--deadline-to",
        "2000-01-01",
      );
      expect(past).toEqual(["notes/lantern-past.md"]);
    } finally {
      setSystemTime();
    }
  });
});

describe("brain_search", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ name: "search-dates-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({ command: "bun", args: [BRAIN_BIN, "mcp"], env: keylessEnv(root) }),
    );
  });

  afterAll(async () => {
    await client?.close();
  });

  async function call(args: Record<string, unknown>) {
    return client.callTool({
      name: "brain_search",
      arguments: { query: "lantern", mode: "fts", limit: 50, ...args },
    });
  }
  const paths = (res: Awaited<ReturnType<typeof call>>) =>
    (res.structuredContent as { results: { path: string }[] }).results.map((r) => r.path);

  test("applies the date filters", async () => {
    const res = await call({ updated_since: "2026-08-10", deadline_to: "2026-10-10" });
    expect(res.isError).toBeFalsy();
    expect(paths(res)).toEqual(["notes/lantern-b.md"]);
  });

  test("combines updated_before with deadline_from, including both boundaries", async () => {
    const res = await call({ updated_before: "2026-08-10", deadline_from: "2026-10-10" });
    expect(res.isError).toBeFalsy();
    expect(paths(res).sort()).toEqual([
      "notes/lantern-b.md",
      "notes/lantern-far.md",
      "notes/tick-a.md",
      "notes/tick-b.md",
    ]);
  });

  test("explicit deadline and score order override upcoming defaults", async () => {
    const past = await call({
      upcoming: true,
      deadline_from: "2000-01-01",
      deadline_to: "2000-01-01",
    });
    expect(paths(past)).toEqual(["notes/lantern-past.md"]);
    const ranked = await call({
      query: "beacon",
      rerank: "none",
      upcoming: true,
      deadline_from: "2026-12-01",
      sort: "score",
    });
    expect(paths(ranked)).toEqual(["notes/beacon-1.md", "notes/beacon-2.md", "notes/beacon-3.md"]);
  });

  test("applies the deadline sort against score order", async () => {
    const res = await call({ query: "beacon", rerank: "none", sort: "deadline" });
    expect(paths(res)).toEqual([
      "notes/beacon-3.md",
      "notes/beacon-2.md",
      "notes/beacon-1.md",
      "notes/beacon-u.md",
    ]);
  });

  test("upcoming keeps future deadlines only", async () => {
    const res = await call({ upcoming: true });
    expect(paths(res)).toContain("notes/lantern-far.md");
    expect(paths(res)).not.toContain("notes/lantern-past.md");
  });

  test("a malformed date is a tool error", async () => {
    const res = await call({ deadline_from: "next tuesday" });
    expect(res.isError).toBe(true);
  });

  test("an impossible calendar date is a tool error", async () => {
    const res = await call({ updated_since: "2026-02-30" });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("updated_since");
  });
});
