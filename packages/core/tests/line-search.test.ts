/**
 * `brain search --mode grep|semantic-grep` (#6026): line-level answers from
 * canonical brain data only.
 *
 * The grep tests run the real bin on a temp copy of the fixture corpus with a
 * workspace and a scratch file beside it. The semantic-grep tests stage one
 * vector axis per chunk, so the nearest passages are known exactly and the
 * test proves the plumbing (chunks, filters, line placement), never retrieval
 * quality. Both modes' answers on the corpus are pinned in
 * `fixtures/corpus/evals/line-goldens.json`; rerun with BRAIN_UPDATE_GOLDENS=1
 * to rewrite it and explain the diff in the PR.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import * as fs from "fs";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";

import { openDatabase } from "../src/lib/db";
import {
  lineSearch,
  LineSearchInputError,
  type GrepMatch,
  type Passage,
} from "../src/lib/line-search";
import { hybridSearch } from "../src/lib/search-engine";
import type { EmbeddingProvider } from "../src/lib/seams";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";
import { embedTempBrain, loadVec, vecAvailable } from "./vec-fixture";

const GOLDENS_PATH = resolve(import.meta.dir, "../fixtures/corpus/evals/line-goldens.json");
const UPDATE = process.env.BRAIN_UPDATE_GOLDENS === "1";

/** The grep queries the goldens pin: literal, regex, filtered and archived. */
const GREP_QUERIES: Record<string, string[]> = {
  "literal-calypso": ["Calypso", "--limit", "50"],
  "regex-tools": ["Calypso's (adze|tools)", "--regex"],
  "type-filter": ["Ogygia", "--type", "project"],
  "archived-included": ["practice spar", "--include-archived"],
  "case-sensitive": ["calypso"],
};

type Goldens = { grep: Record<string, string[]>; "semantic-grep": Record<string, string[]> };
const goldens: Goldens = existsSync(GOLDENS_PATH)
  ? JSON.parse(readFileSync(GOLDENS_PATH, "utf-8"))
  : { grep: {}, "semantic-grep": {} };
const updated: Goldens = { grep: {}, "semantic-grep": {} };

afterAll(() => {
  if (UPDATE) writeFileSync(GOLDENS_PATH, JSON.stringify(updated, null, 2) + "\n");
});

/** A golden's form of a match: where it is, and the line it found. */
const matchKey = (m: GrepMatch) => `${m.path}:${m.line}: ${m.text}`;
const passageKey = (p: Passage) => `${p.path}:${p.start_line}-${p.end_line} [${p.heading}]`;

function expectGolden(kind: keyof Goldens, id: string, actual: string[]): void {
  if (UPDATE) {
    updated[kind][id] = actual;
    return;
  }
  expect(
    goldens[kind][id],
    `${kind} ${id} has no golden; run with BRAIN_UPDATE_GOLDENS=1`,
  ).toBeDefined();
  expect({ id, actual }).toEqual({ id, actual: goldens[kind][id]! });
}

const MARKER = "Suitorsmarker";

describe("grep mode", () => {
  let root: string;

  beforeAll(async () => {
    root = makeTempBrain();
    // The same words outside canonical data: a workspace checkout and the
    // scratch area, both with frontmatter a document walk would accept.
    const note = (title: string) =>
      `---\ntype: note\ntitle: ${title}\n---\n\n${MARKER} lingers in the hall.\nCalypso was here.\n`;
    for (const path of ["workspaces/ithaca/notes/suitors.md", ".brain/scratch/suitors.md"]) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), note("Suitors"));
    }
    expect((await runCli(root, ["index", "--json"])).code).toBe(0);
  });

  afterAll(() => cleanup(root));

  async function grep(args: string[]) {
    const run = await runCli(root, ["search", ...args, "--mode", "grep", "--json"]);
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
    return JSON.parse(run.stdout) as {
      results: unknown[];
      matches: GrepMatch[];
      warnings: string[];
    };
  }

  test("a match that exists only under workspaces/ and the scratch area is not returned", async () => {
    const only = await grep([MARKER, "--limit", "50"]);
    expect(only).toEqual({ results: [], matches: [], warnings: [] });
    // The same files hold a word canonical documents also hold: only the canonical lines come back.
    const shared = await grep(["Calypso was here"]);
    expect(shared.matches).toEqual([]);
  });

  test("returns the matching line with its number in the file and two lines of context each side", async () => {
    const { matches, warnings } = await grep(["below Calypso's cave in February"]);
    expect(warnings).toEqual([]);
    const lines = readFileSync(join(root, "health/knee-injury.md"), "utf-8").split("\n");
    const at = lines.findIndex((l) => l.includes("below Calypso's cave in February"));
    expect(matches).toEqual([
      {
        path: "health/knee-injury.md",
        line: at + 1,
        text: lines[at]!,
        before: lines.slice(at - 2, at),
        after: lines.slice(at + 1, at + 3),
      },
    ]);
  });

  test("a literal miss skips splitting the document into lines", async () => {
    const path = "notes/quick-note-water.md";
    const text = readFileSync(join(root, path), "utf8");
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    const split = spyOn(String.prototype, "split");
    try {
      const found = await lineSearch(
        db,
        { query: MARKER, mode: "grep", limit: 1, paths: { allow: [path] } },
        { root },
      );
      expect(found).toEqual({ mode: "grep", matches: [], warnings: [] });
      expect(split.mock.contexts.map(String)).not.toContain(text);
    } finally {
      split.mockRestore();
      db.close();
    }
  });

  test("literal matches and their context come from one open of the indexed document", async () => {
    const path = "notes/quick-note-water.md";
    const file = fs.realpathSync(join(root, path));
    const original = readFileSync(file, "utf8");
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    const query = "Ithaca[?] \u{1F989}";
    const twice = `${query} and ${query}`;
    const search = (query: string) =>
      lineSearch(db, { query, mode: "grep", limit: 2, paths: { allow: [path] } }, { root });
    const open = spyOn(fs, "openSync");
    try {
      writeFileSync(file, `Odysseus\r\n${twice}\r\n\r\nAthena\r\n${query}\r`);
      open.mockClear();
      expect(await search(query)).toEqual({
        mode: "grep",
        matches: [
          { path, line: 2, text: twice, before: ["Odysseus"], after: ["", "Athena"] },
          { path, line: 5, text: query, before: ["", "Athena"], after: [] },
        ],
        warnings: [],
      });
      expect(open.mock.calls.filter(([name]) => name === file)).toHaveLength(1);
      for (const absent of ["\r", `Athena\r\n${query}`]) {
        expect(await search(absent)).toEqual({ mode: "grep", matches: [], warnings: [] });
      }
    } finally {
      open.mockRestore();
      db.close();
      writeFileSync(file, original);
    }
  });

  test("reads the indexed file as it is now, frontmatter lines included", async () => {
    const path = join(root, "notes/quick-note-eagle.md");
    const before = readFileSync(path, "utf-8");
    try {
      writeFileSync(path, `${before.trimEnd()}\nEaglegrepmarker landed.\n`);
      const { matches } = await grep(["Eaglegrepmarker"]);
      expect(matches.map((m) => [m.path, m.line])).toEqual([
        ["notes/quick-note-eagle.md", before.trimEnd().split("\n").length + 1],
      ]);
      const title = await grep(["^title: ", "--regex", "--type", "note"]);
      expect(title.matches.every((m) => m.line > 1 && m.text.startsWith("title: "))).toBe(true);
      expect(title.matches.length).toBeGreaterThan(0);
    } finally {
      writeFileSync(path, before);
    }
  });

  test("stops at the limit and says more lines match", async () => {
    const { matches, warnings } = await grep(["Calypso", "--limit", "3"]);
    expect(matches).toHaveLength(3);
    expect(warnings).toEqual([
      "grep stopped at the limit of 3 matching lines; more lines match (narrow the query or raise the limit)",
    ]);
  });

  test("a long line is cut around the match", async () => {
    const path = join(root, "notes/quick-note-water.md");
    const before = readFileSync(path, "utf-8");
    try {
      writeFileSync(
        path,
        `${before.trimEnd()}\n${"a".repeat(500)} Longlinemarker ${"b".repeat(500)}\n`,
      );
      const { matches } = await grep(["Longlinemarker"]);
      expect(matches).toHaveLength(1);
      expect(matches[0]!.text).toContain("Longlinemarker");
      expect(matches[0]!.text.startsWith("…")).toBe(true);
      expect(matches[0]!.text.endsWith("…")).toBe(true);
      expect(matches[0]!.text.length).toBe(242);
    } finally {
      writeFileSync(path, before);
    }
  });

  test("an invalid regex, assets-only, regex outside grep and a missing query are usage errors", async () => {
    for (const [args, message] of [
      [["(", "--regex", "--mode", "grep"], "invalid regular expression"],
      [["Calypso", "--assets-only", "--mode", "grep"], "assets_only does not apply"],
      [["Calypso", "--regex", "--mode", "fts"], "--regex applies to --mode grep only"],
      [["Calypso", "--regex", "--mode", "semantic-grep"], "--regex applies to --mode grep only"],
      [["--type", "note", "--mode", "grep"], "--mode grep needs a query"],
    ] as const) {
      const run = await runCli(root, ["search", ...args, "--json"]);
      expect({ args, code: run.code, stdout: run.stdout }).toEqual({ args, code: 1, stdout: "" });
      expect(run.stderr).toContain(message);
    }
  });

  test("a backtracking regex is stopped at its deadline and refused, never left running", async () => {
    const path = join(root, "notes/quick-note-water.md");
    const before = readFileSync(path, "utf-8");
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    try {
      // The engine bounds each line's backtracking, but twenty such lines run for seconds.
      writeFileSync(path, `${before.trimEnd()}\n${`${"a".repeat(34)}!\n`.repeat(20)}`);
      const run = lineSearch(
        db,
        { query: "^(a+)+$", mode: "grep", regex: true, limit: 1 },
        { root, regexTimeoutMs: 300 },
      );
      await expect(run).rejects.toBeInstanceOf(LineSearchInputError);
      await expect(run).rejects.toThrow("ran longer than 300 ms");
      // The same pattern over lines it cannot backtrack on still answers.
      const ok = await lineSearch(
        db,
        { query: "^(a+)+$", mode: "grep", regex: true, limit: 1, type: "project" },
        { root, regexTimeoutMs: 5_000 },
      );
      expect(ok.mode === "grep" && ok.matches).toEqual([]);
    } finally {
      db.close();
      writeFileSync(path, before);
    }
  });

  test("a note swapped for a link into workspaces/ after its path was checked is not read", async () => {
    const path = join(root, "notes/loose-idea.md");
    const canonical = fs.realpathSync(path);
    const before = readFileSync(path, "utf-8");
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    const send = Worker.prototype.postMessage;
    const descriptor = Object.getOwnPropertyDescriptor(Worker.prototype, "postMessage")!;
    let intercepted = false;
    let pendingRelease: (() => void) | undefined;
    let onWorkerReady!: (release: () => void) => void;
    const readyToSwap = new Promise<() => void>((resolve) => {
      onWorkerReady = resolve;
    });
    function hold(
      worker: Worker,
      args: [message: unknown, options?: StructuredSerializeOptions | Transferable[]],
    ): () => void {
      return () => {
        Reflect.apply(send, worker, args);
      };
    }
    const postMessage = spyOn(Worker.prototype, "postMessage").mockImplementation(function (
      this: Worker,
      ...args: [message: unknown, options?: StructuredSerializeOptions | Transferable[]]
    ) {
      const message = args[0] as { files?: string[] } | undefined;
      if (!intercepted && Array.isArray(message?.files) && message.files.includes(canonical)) {
        intercepted = true;
        onWorkerReady(hold(this, args));
        return;
      }
      Reflect.apply(send, this, args);
    });
    let run: ReturnType<typeof lineSearch> | undefined;
    try {
      // The paths are checked before the regex worker starts; hold its dispatch so the swap lands
      // before it reads.
      run = lineSearch(
        db,
        { query: MARKER, mode: "grep", regex: true, limit: 50 },
        { root, regexTimeoutMs: 5_000 },
      );
      const outcome = await Promise.race([
        readyToSwap.then((release) => ({ release })),
        run.then(() => ({ release: undefined })),
      ]);
      if (!outcome.release) {
        throw new Error("regex worker did not wait for dispatch with the indexed note path");
      }
      pendingRelease = outcome.release;
      rmSync(path);
      symlinkSync(join(root, "workspaces/ithaca/notes/suitors.md"), path);
      pendingRelease = undefined;
      outcome.release();
      const found = await run;
      expect(found).toEqual({
        mode: "grep",
        matches: [],
        warnings: [
          "grep skipped 1 indexed document(s) that could not be read at their indexed path",
        ],
      });
    } finally {
      postMessage.mockRestore();
      Object.defineProperty(Worker.prototype, "postMessage", descriptor);
      try {
        if (pendingRelease) {
          const release = pendingRelease;
          pendingRelease = undefined;
          release();
          await run?.catch(() => {
            // Drain the started scan worker before restoring the fixture.
          });
        }
      } catch {
        // Still close the database and restore the fixture file if worker teardown fails.
      } finally {
        db.close();
        rmSync(path, { force: true });
        writeFileSync(path, before);
      }
    }
  });

  test("an indexed path that now holds a FIFO is skipped, never waited on", async () => {
    const path = join(root, "notes/loose-idea.md");
    const before = readFileSync(path, "utf-8");
    rmSync(path);
    expect(Bun.spawnSync(["mkfifo", path]).exitCode).toBe(0);
    try {
      for (const regex of [false, true]) {
        const args = regex ? ["Calypso", "--regex"] : ["Calypso"];
        const { warnings } = await grep([...args, "--limit", "50"]);
        expect(warnings).toEqual([
          "grep skipped 1 indexed document(s) that could not be read at their indexed path",
        ]);
      }
    } finally {
      rmSync(path);
      writeFileSync(path, before);
    }
  });

  test.each(Object.entries(GREP_QUERIES))("%s matches the golden", async (id, args) => {
    const { matches } = await grep(args);
    expectGolden("grep", id, matches.map(matchKey));
  });
});

describe("semantic-grep mode without a provider", () => {
  let root: string;

  beforeAll(async () => {
    root = makeTempBrain();
    expect((await runCli(root, ["index", "--json"])).code).toBe(0);
  });

  afterAll(() => cleanup(root));

  test("returns no passages and the warning vector mode returns", async () => {
    const run = async (mode: string) => {
      const out = await runCli(root, ["search", "raft timber", "--mode", mode, "--json"]);
      expect(out.code).toBe(0);
      return JSON.parse(out.stdout) as Record<string, unknown> & { warnings: string[] };
    };
    const vector = await run("vector");
    const passages = await run("semantic-grep");
    expect(vector.results).toEqual([]);
    expect(passages).toEqual({ results: [], passages: [], warnings: vector.warnings });
    expect(passages.warnings.length).toBe(1);
    expect(passages.warnings[0]).toStartWith("vector search unavailable:");
  });
});

describe.skipIf(!vecAvailable)("semantic-grep mode (staged vectors)", () => {
  let root: string;
  let db: Database;
  let chunks: { id: number; path: string; heading: string; content: string }[];
  let dimensions: number;

  /** A provider whose query vector ranks the chunks with these ids first, in order. */
  function provider(order: number[]): EmbeddingProvider {
    return {
      id: `fake:${dimensions}`,
      dimensions,
      embed: async (texts) => texts.map(() => new Float32Array(dimensions)),
      embedQuery: async () => {
        const v = new Float32Array(dimensions);
        order.forEach((id, i) => {
          v[chunks.findIndex((c) => c.id === id)] = 1 / (1 + i);
        });
        return v;
      },
    };
  }

  beforeAll(async () => {
    root = makeTempBrain();
    // One axis per chunk: wide enough for every chunk of the corpus.
    dimensions = 64;
    await embedTempBrain(root, { dimensions });
    db = openDatabase(join(root, ".brain-index", "brain.db"));
    await loadVec(db);
    chunks = db
      .prepare(
        "SELECT c.id, d.path, c.heading, c.content FROM chunks c JOIN documents d ON d.id = c.document_id ORDER BY d.path, c.chunk_index",
      )
      .all() as typeof chunks;
    expect(chunks.length).toBeLessThanOrEqual(dimensions);
    const statuses = new Map(
      (
        db
          .prepare(
            "SELECT c.id, d.status, d.type FROM chunks c JOIN documents d ON d.id = c.document_id",
          )
          .all() as { id: number; status: string; type: string }[]
      ).map((r) => [r.id, r]),
    );
    db.run("DELETE FROM vec_chunks");
    const insert = db.prepare(
      "INSERT INTO vec_chunks(chunk_id, embedding, is_archived, doc_type) VALUES (?, ?, ?, ?)",
    );
    chunks.forEach((chunk, i) => {
      const axis = new Float32Array(dimensions);
      axis[i] = 1;
      const row = statuses.get(chunk.id)!;
      insert.run(
        chunk.id,
        new Uint8Array(axis.buffer),
        row.status === "archived" ? 1 : 0,
        row.type,
      );
    });
  });

  afterAll(() => {
    db?.close();
    cleanup(root);
  });

  const byPath = (path: string) => chunks.filter((c) => c.path === path).map((c) => c.id);

  test("returns the nearest chunks in order, each with the file lines it spans", async () => {
    const order = [...byPath("projects/active/raft/plan.md"), ...byPath("health/knee-injury.md")];
    const found = await lineSearch(
      db,
      { query: "raft", mode: "semantic-grep", limit: order.length },
      { root, embeddings: provider(order) },
    );
    expect(found.mode).toBe("semantic-grep");
    if (found.mode !== "semantic-grep") return;
    expect(found.warnings).toEqual([]);
    expect(found.passages.map((p) => p.path)).toEqual(
      order.map((id) => chunks.find((c) => c.id === id)!.path),
    );
    for (const passage of found.passages) {
      expect(passage.start_line, passageKey(passage)).not.toBeNull();
      const file = readFileSync(join(root, passage.path), "utf-8").split("\n");
      const span = file.slice(passage.start_line! - 1, passage.end_line!).join("\n");
      // The span is the chunk's own text in the file, wherever a merged section added a heading.
      const chunk = chunks.find((c) => c.path === passage.path && c.heading === passage.heading)!;
      const lastLine = chunk.content.trimEnd().split("\n").at(-1)!;
      expect(span, passageKey(passage)).toContain(lastLine);
      expect(file[passage.end_line! - 1], passageKey(passage)).toContain(lastLine);
    }
    expect(found.passages[0]!.score).toBeGreaterThan(found.passages.at(-1)!.score);
  });

  test("filters apply: archived chunks only on request, and type", async () => {
    const archived = byPath("projects/archive/one-old-build.md");
    const order = [...archived, ...byPath("me/identity.md")];
    const run = (includeArchived: boolean, type?: string) =>
      lineSearch(
        db,
        { query: "spar", mode: "semantic-grep", limit: 3, includeArchived, type },
        { root, embeddings: provider(order) },
      ).then((r) => (r.mode === "semantic-grep" ? r.passages.map((p) => p.path) : []));
    expect(await run(false)).not.toContain("projects/archive/one-old-build.md");
    expect((await run(true))[0]).toBe("projects/archive/one-old-build.md");
    expect(await run(true, "identity")).not.toContain("projects/archive/one-old-build.md");
  });

  test("a vector query that fails degrades as vector does", async () => {
    // Same model id, other width: the store refuses the query vector.
    const narrow: EmbeddingProvider = {
      id: `fake:${dimensions}`,
      dimensions: 8,
      embed: async (texts) => texts.map(() => new Float32Array(8)),
      embedQuery: async () => new Float32Array(8).fill(1),
    };
    const vector = await hybridSearch(
      db,
      { query: "raft", mode: "vector", rerank: "none", limit: 3 },
      { embeddings: narrow },
    );
    expect(vector.results).toEqual([]);
    expect(vector.warnings).toHaveLength(1);
    expect(vector.warnings[0]).toStartWith("vector search failed:");
    const found = await lineSearch(
      db,
      { query: "raft", mode: "semantic-grep", limit: 3 },
      { root, embeddings: narrow },
    );
    expect(found).toEqual({ mode: "semantic-grep", passages: [], warnings: vector.warnings });
  });

  test("the staged corpus passages match the golden", async () => {
    const order = [
      ...byPath("studies/star-bearings.md"),
      ...byPath("context/current-focus.md"),
      ...byPath("projects/active/raft/status.md"),
    ];
    const found = await lineSearch(
      db,
      { query: "bearings", mode: "semantic-grep", limit: 10 },
      { root, embeddings: provider(order) },
    );
    expectGolden(
      "semantic-grep",
      "staged-bearings-focus-status",
      found.mode === "semantic-grep" ? found.passages.map(passageKey) : [],
    );
  });
});
