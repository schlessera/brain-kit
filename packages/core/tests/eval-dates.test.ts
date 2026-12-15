/**
 * `brain eval`'s time-relative answers: a selector over frontmatter dates,
 * resolved at the run's pinned now (set header, then --now, then the clock),
 * and the stale-vs-current `current_first` rate. Keep real bin successes and
 * refusals, then vary inputs through the same CLI on the keyless FTS lane.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { selectPaths } from "../src/lib/retrieval-eval";
import { indexFixture } from "./index-fixture";

let root: string;

beforeAll(async () => {
  root = makeTempBrain();
  await indexFixture(root);
  mkdirSync(join(root, "evals"), { recursive: true });
});

afterAll(() => cleanup(root));

function writeSet(name: string, lines: object[]): string {
  const path = join(root, "evals", name);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return path;
}

async function evalRun(set: string, flags: string[] = [], run = runCliInProcess) {
  const result = await run(root, ["eval", "--mode", "fts", "--json", "--set", set, ...flags]);
  return { ...result, out: result.code === 0 ? JSON.parse(result.stdout) : undefined };
}

// The raft status's deadline is 2026-07-29; no other fixture has one.
const DUE_NEXT = {
  id: "due-next",
  q: "what is due next",
  class: "time",
  expect: { select: { field: "deadline", after: "now", order: "asc", take: 1 } },
};

describe.serial("selectors", () => {
  test("the deadline selector resolves to the raft status at the header's now", async () => {
    const { code, out } = await evalRun(
      writeSet("due.jsonl", [{ now: "2026-07-12" }, DUE_NEXT]),
      [],
      runCli,
    );
    expect(code).toBe(0);
    expect(out.per_query[0].expected).toEqual(["projects/active/raft/status.md"]);
    expect(out.meta.now).toBe("2026-07-12T00:00:00.000Z");
  });

  test("past the deadline it selects nothing, and the run is refused", async () => {
    const { code, stdout, stderr } = await evalRun(
      writeSet("due-late.jsonl", [{ now: "2026-09-01" }, DUE_NEXT]),
      [],
      runCli,
    );
    expect(stderr).toContain("1 selector(s) select no document");
    expect(stderr).toContain("due-next:");
    expect(code).toBe(2);
    expect(stdout).toBe("");
  });

  test("--now pins the run when the header does not", async () => {
    const set = writeSet("due-flag.jsonl", [DUE_NEXT]);
    const early = await evalRun(set, ["--now", "2026-07-12"], runCli);
    expect(early.code, early.stderr).toBe(0);
    expect(early.out?.per_query?.[0]?.expected).toEqual(["projects/active/raft/status.md"]);
    expect(early.out.meta.now).toBe("2026-07-12T00:00:00.000Z");
    const late = await evalRun(set, ["--now", "2026-09-01"]);
    expect(late.code).toBe(2);
    expect(late.stdout).toBe("");
    expect(late.stderr).toContain("1 selector(s) select no document");
    expect(late.stderr).toContain("due-next:");
  });

  test("the header wins over --now, and the ignored flag is reported", async () => {
    const { code, out } = await evalRun(
      writeSet("due-both.jsonl", [{ now: "2026-07-12" }, DUE_NEXT]),
      ["--now", "2026-09-01"],
    );
    expect(code).toBe(0);
    expect(out.meta.now).toBe("2026-07-12T00:00:00.000Z");
    expect(out.warnings).toEqual([
      "--now 2026-09-01 ignored: the set's header pins now to 2026-07-12",
    ]);
  });

  test("equivalent instants in the header and flag produce no override warning", async () => {
    const set = writeSet("equivalent.jsonl", [{ now: "2026-07-12" }, DUE_NEXT]);
    const { code, stderr, out } = await evalRun(set, ["--now", "2026-07-12T02:00:00+02:00"]);
    expect(code, stderr).toBe(0);
    expect(out.meta.now).toBe("2026-07-12T00:00:00.000Z");
    expect(out.warnings).toEqual([]);
  });

  test("selectors apply strict bounds before taking results and break equal dates by path", () => {
    const now = new Date("2026-07-12T00:00:00Z");
    const docs = [
      { path: "notes/west.md", data: { type: "note", title: "West", deadline: "2026-07-13" } },
      { path: "notes/today.md", data: { type: "note", title: "Today", deadline: "2026-07-12" } },
      {
        path: "notes/east.md",
        data: { type: "note", title: "East", deadline: "2026-07-13T02:00:00+02:00" },
      },
      { path: "notes/draft.md", data: { type: "note", deadline: "2026-07-12T01:00:00Z" } },
      { path: "notes/early.md", data: { type: "note", title: "Early", deadline: "2026-07-11" } },
      { path: "notes/later.md", data: { type: "note", title: "Later", deadline: "2026-07-14" } },
      {
        path: "journal/sea.md",
        data: { type: "journal", title: "Sea", deadline: "2026-07-12T01:00:00Z" },
      },
    ];
    const select = { field: "deadline", type: "note", take: 2 };
    expect(selectPaths({ ...select, after: "now", order: "asc" }, docs, now)).toEqual([
      "notes/east.md",
      "notes/west.md",
    ]);
    expect(selectPaths({ ...select, before: "now", order: "desc" }, docs, now)).toEqual([
      "notes/early.md",
    ]);
    expect(selectPaths({ ...select, before: "2026-07-14", order: "desc" }, docs, now)).toEqual([
      "notes/east.md",
      "notes/west.md",
    ]);
  });

  test("type, order and take: the next two context reviews, soonest first", async () => {
    const reviews = {
      id: "reviews",
      q: "what should I review",
      class: "time",
      expect: {
        select: { type: "context", field: "next_review", after: "now", order: "asc", take: 2 },
      },
    };
    const { code, out } = await evalRun(
      writeSet("reviews.jsonl", [{ now: "2026-07-12" }, reviews]),
    );
    expect(code).toBe(0);
    expect(out.per_query[0].expected).toEqual([
      "context/current-focus.md",
      "context/reading-list.md",
    ]);
    const latest = {
      ...reviews,
      expect: { select: { ...reviews.expect.select, after: undefined, order: "desc", take: 1 } },
    };
    const desc = await evalRun(writeSet("reviews-desc.jsonl", [{ now: "2026-07-12" }, latest]));
    expect(desc.code, desc.stderr).toBe(0);
    expect(desc.out.per_query[0].expected).toEqual(["context/reading-list.md"]);
  });

  test("an invalid or impossible --now is a usage error", async () => {
    const set = writeSet("due-bad.jsonl", [DUE_NEXT]);
    for (const bad of ["soon", "2026-02-30"]) {
      const { code, stderr, stdout } = await evalRun(set, ["--now", bad]);
      expect(stdout).toBe("");
      expect(stderr).toContain("--now takes an ISO date");
      expect(code).toBe(2);
    }
  });
});

describe.serial("stale vs current", () => {
  // For "short bio" the fixture ranks the lagging short-bio.md first and its
  // source FACTS.md fourth.
  const BIO = { id: "bio", q: "short bio", class: "stale-vs-current" };

  const pinned = { now: "2026-07-12" };

  test("a stale path ranking first reports current_first = 0", async () => {
    const { code, out } = await evalRun(
      writeSet("stale.jsonl", [
        pinned,
        { ...BIO, expected: ["me/basics/FACTS.md"], stale: ["me/basics/short-bio.md"] },
      ]),
    );
    expect(code).toBe(0);
    expect(out.per_query[0]).toMatchObject({ rank: 4, current_first: false });
    expect(out.per_query[0].top[0]).toBe("me/basics/short-bio.md");
    expect(out.per_query[0].top[3]).toBe("me/basics/FACTS.md");
    expect(
      out.rows.find((r: { class: string | null }) => r.class === "stale-vs-current").current_first,
    ).toBe(0);
  });

  test("swapping stale and expected reports current_first = 1", async () => {
    const { code, out } = await evalRun(
      writeSet("stale-swapped.jsonl", [
        pinned,
        { ...BIO, expected: ["me/basics/short-bio.md"], stale: ["me/basics/FACTS.md"] },
      ]),
    );
    expect(code).toBe(0);
    expect(out.per_query[0]).toMatchObject({ rank: 1, current_first: true });
    expect(
      out.rows.find((r: { class: string | null }) => r.class === "stale-vs-current").current_first,
    ).toBe(1);
  });

  test("queries without stale paths report current_first as null", async () => {
    const { out, code } = await evalRun(
      writeSet("plain.jsonl", [pinned, { ...BIO, expected: ["me/basics/short-bio.md"] }]),
    );
    expect(code).toBe(0);
    expect(out.per_query[0].current_first).toBeNull();
    expect(out.rows.map((r: { class: string | null }) => r.class)).toEqual([
      null,
      "stale-vs-current",
    ]);
    expect(out.rows.map((r: { current_first: number | null }) => r.current_first)).toEqual([
      null,
      null,
    ]);
  });

  test("only judged queries count, and a stale result outside max(k) does not count against them", async () => {
    const current = ["health/knee-injury.md"];
    const set = writeSet("cutoff.jsonl", [
      pinned,
      { ...BIO, id: "outside", expected: current, stale: ["me/basics/FACTS.md"] },
      { ...BIO, id: "first", expected: current, stale: ["me/basics/short-bio.md"] },
      { ...BIO, id: "unjudged", expected: current },
    ]);
    const score = async (k: string) => {
      const { code, stderr, out } = await evalRun(set, ["--k", k]);
      expect(code, stderr).toBe(0);
      return out;
    };
    const shallow = await score("1,3");
    expect(shallow.per_query).toMatchObject([
      { id: "outside", rank: null, current_first: true },
      { id: "first", rank: null, current_first: false },
      { id: "unjudged", rank: null, current_first: null },
    ]);
    expect(shallow.rows).toMatchObject([
      { class: null, n: 3, current_first: 0.5 },
      { class: BIO.class, n: 3, current_first: 0.5 },
    ]);
    const deep = await score("1,4");
    expect(deep.per_query[0].top[3]).toBe("me/basics/FACTS.md");
    expect(deep.per_query[0].current_first).toBe(false);
    expect(deep.rows[0].current_first).toBe(0);
  });

  test("a stale path that does not exist is refused like an expected one", async () => {
    const { code, stderr, stdout } = await evalRun(
      writeSet("stale-missing.jsonl", [
        pinned,
        { ...BIO, expected: ["me/basics/FACTS.md"], stale: ["me/basics/gone.md"] },
      ]),
    );
    expect(stdout).toBe("");
    expect(stderr).toContain("bio: me/basics/gone.md");
    expect(code).toBe(2);
  });
});

describe("now reaches search", () => {
  // Two notes whose order flips with the date: the context note wins on BM25
  // but loses recency credit fast; the identity note barely decays.
  let flip: string;
  beforeAll(async () => {
    flip = makeTempBrain();
    const doc = (type: string, title: string, updated: string, body: string) =>
      `---\ntitle: ${title}\ntype: ${type}\ncreated: ${updated}\nupdated: ${updated}\n---\n\n${body}\n`;
    writeFileSync(
      join(flip, "context", "ferry.md"),
      doc("context", "Crossing", "2026-07-11", "harbour ferry timetable"),
    );
    writeFileSync(
      join(flip, "me", "ferry.md"),
      doc("identity", "Commute", "2026-07-12", "harbour ferry timetable notes"),
    );
    await indexFixture(flip);
    mkdirSync(join(flip, "evals"), { recursive: true });
  });
  afterAll(() => cleanup(flip));

  test("the pinned now decides the ranking the run scores", async () => {
    const query = { id: "ferry", q: "harbour", class: "exact", expected: ["context/ferry.md"] };
    const run = async (now: string) => {
      const path = join(flip, "evals", `ferry-${now}.jsonl`);
      writeFileSync(path, [{ now }, query].map((l) => JSON.stringify(l)).join("\n"));
      const res = await runCli(flip, [
        "eval",
        "--mode",
        "fts",
        "--rerank",
        "heuristic",
        "--json",
        "--set",
        path,
      ]);
      expect(res.code).toBe(0);
      const out = JSON.parse(res.stdout);
      expect(out.meta.now).toBe(`${now}T00:00:00.000Z`);
      expect(out.per_query).toHaveLength(1);
      return out.per_query[0].rank;
    };
    expect(await run("2026-07-12")).toBe(1);
    expect(await run("2028-07-12")).toBe(2);
  });
});

describe("selectors over a brain with notes the indexer skips", () => {
  // An earlier deadline on a draft the indexer skips (no title or type), and
  // one on a note whose date does not exist and YAML rolls into range.
  let messy: string;
  beforeAll(async () => {
    messy = makeTempBrain();
    writeFileSync(
      join(messy, "notes", "draft.md"),
      "---\ndeadline: 2026-07-20\n---\n\nhalf an idea\n",
    );
    writeFileSync(
      join(messy, "notes", "typo.md"),
      "---\ntitle: Typo\ntype: note\ncreated: 2026-07-01\nupdated: 2026-07-01\ndeadline: 2026-07-32\n---\n\nbody\n",
    );
    await indexFixture(messy);
    mkdirSync(join(messy, "evals"), { recursive: true });
  });
  afterAll(() => cleanup(messy));

  test("the deadline selector still resolves to the raft status", async () => {
    const set = join(messy, "evals", "due.jsonl");
    const latest = {
      ...DUE_NEXT,
      id: "latest",
      expect: { select: { field: "deadline", before: "2026-09-01", order: "desc", take: 1 } },
    };
    // July 32 rolls into August and would win the descending query. The
    // untitled draft would win the ascending one.
    writeFileSync(
      set,
      [{ now: "2026-07-12" }, DUE_NEXT, latest].map((l) => JSON.stringify(l)).join("\n"),
    );
    const run = await runCli(messy, ["eval", "--mode", "fts", "--json", "--set", set]);
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).per_query).toMatchObject([
      { id: "due-next", expected: ["projects/active/raft/status.md"] },
      { id: "latest", expected: ["projects/active/raft/status.md"] },
    ]);
  });
});
