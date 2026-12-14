/**
 * Regression guards for batched context/search/graph/grep/audit queries
 * and redundant root canonicalisation (#6201).
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveContainedSync } from "@schlessera/brain-common/internal/safe-path";
import { assembleContext } from "../src/lib/context-assembler";
import { openDatabase } from "../src/lib/db";
import { CLI_GRAPH_PROFILE, GraphReader } from "../src/lib/graph/reader";
import { indexAll } from "../src/lib/indexer";
import { lineSearch } from "../src/lib/line-search";
import { walkLinks } from "../src/lib/link-walk";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { auditWithModules } from "../src/lib/auditor";
import * as markdownCode from "../src/lib/markdown-code";
import type { BrainContext } from "../src/lib/context";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeVoyageCorpus(count: number): { root: string; ctx: BrainContext } {
  const root = mkdtempSync(join(tmpdir(), "odysseus-batch-"));
  temps.push(root);
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(
    join(root, "notes/_index.md"),
    `---\ntitle: Notes Index\ntype: index\nstatus: active\ncreated: 2026-07-01\nupdated: 2026-07-01\n---\n\n# Notes Index\n`,
  );
  for (let i = 0; i < count; i++) {
    const id = String(i).padStart(2, "0");
    const next = String((i + 1) % count).padStart(2, "0");
    const hop = String((i + 3) % count).padStart(2, "0");
    writeFileSync(
      join(root, `notes/n${id}.md`),
      `---\ntitle: Voyage Note ${id}\ntype: note\nstatus: active\ncreated: 2026-07-12\nupdated: 2026-07-12\nsummary: Odysseus sails toward Ithaca in log ${id}.\n---\n\n# Voyage Note ${id}\n\n## Bearing\n\nOdysseus charts the sea toward Ithaca from Ogygia (${id}).\nSee [[n${next}]] and [[n${hop}]].\n`,
    );
  }
  const taxonomy = buildTaxonomy({});
  const dbPath = join(root, ".brain-index", "brain.db");
  const ctx: BrainContext = {
    root,
    dbPath,
    config: null,
    configPath: null,
    modules: [],
    taxonomy,
  };
  return { root, ctx };
}

function recordStatementExecutions(
  db: ReturnType<typeof openDatabase>,
  fn: () => void | Promise<void>,
): Promise<string[]> {
  const executed: string[] = [];
  const origPrepare = db.prepare;
  const origQuery = db.query;
  const wrapped = new WeakSet<object>();
  const instrument = <T extends object>(sql: string, stmt: T): T => {
    if (wrapped.has(stmt)) return stmt;
    wrapped.add(stmt);
    for (const method of ["all", "get", "iterate", "values"] as const) {
      const target = stmt as Record<string, unknown>;
      const orig = target[method];
      if (typeof orig !== "function") continue;
      target[method] = function (this: unknown, ...args: unknown[]) {
        executed.push(sql);
        return (orig as (...a: unknown[]) => unknown).apply(this, args);
      };
    }
    return stmt;
  };
  db.prepare = ((...args: Parameters<typeof origPrepare>) => {
    const stmt = origPrepare.apply(db, args);
    return typeof args[0] === "string" ? instrument(args[0], stmt) : stmt;
  }) as typeof origPrepare;
  db.query = ((...args: Parameters<typeof origQuery>) => {
    const stmt = origQuery.apply(db, args);
    return typeof args[0] === "string" ? instrument(args[0], stmt) : stmt;
  }) as typeof origQuery;
  return Promise.resolve(fn())
    .then(() => executed)
    .finally(() => {
      db.prepare = origPrepare;
      db.query = origQuery;
    });
}

test("assembleContext batches chunk match lines, indexed chunks and neighbours (#6201)", async () => {
  const { root, ctx } = makeVoyageCorpus(20);
  const db = openDatabase(ctx.dbPath);
  try {
    await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true, graph: false });
    const sqls = await recordStatementExecutions(db, async () => {
      const out = await assembleContext(db, ctx, { query: "Odysseus Ithaca", maxTokens: 8000 });
      expect(out).toContain("Voyage Note");
    });

    const highlightExecutions = sqls.filter((s) => s.includes("highlight(chunks_fts")).length;
    const indexedChunkExecutions = sqls.filter(
      (s) => s.includes("FROM chunks c JOIN documents d") && s.includes("content_hash"),
    ).length;
    const neighbourLinkExecutions = sqls.filter((s) => s.includes("FROM links l")).length;

    expect(highlightExecutions, "BATCHED_HIGHLIGHT").toBeLessThanOrEqual(1);
    expect(indexedChunkExecutions, "BATCHED_INDEXED_CHUNKS").toBeLessThanOrEqual(1);
    expect(neighbourLinkExecutions, "BATCHED_NEIGHBOUR_LINKS").toBeLessThanOrEqual(1);
  } finally {
    db.close();
  }
});

test("walkLinks and GraphReader.neighborhood batch BFS frontiers per hop (#6201)", async () => {
  const { root, ctx } = makeVoyageCorpus(25);
  const db = openDatabase(ctx.dbPath);
  try {
    await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true, graph: false });

    const walkSqls = await recordStatementExecutions(db, () => {
      const res = walkLinks(db, { path: "notes/n00.md", depth: 3, direction: "both" });
      expect(res.nodes.length).toBeGreaterThan(10);
    });
    expect(
      walkSqls.filter((s) => /\bFROM links\b/.test(s)).length,
      "WALK_LINKS_HOP_BATCHED",
    ).toBeLessThanOrEqual(6);

    const reader = new GraphReader(db, CLI_GRAPH_PROFILE);
    const centerId = reader.lookup("notes/n00.md")!;
    const neighborSqls = await recordStatementExecutions(db, () => {
      const walk = reader.neighborhood(centerId, 3, "both");
      expect(walk.distances.size).toBeGreaterThan(10);
    });
    expect(
      neighborSqls.filter((s) => /\bFROM links\b/.test(s)).length,
      "GRAPH_READER_HOP_BATCHED",
    ).toBeLessThanOrEqual(6);
  } finally {
    db.close();
  }
});

test("literal grep resolves files lazily and stops at limit+1 without statting every note (#6201)", async () => {
  const { root, ctx } = makeVoyageCorpus(40);
  const db = openDatabase(ctx.dbPath);
  try {
    await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true, graph: false });
    const openSpy = spyOn(fs, "openSync");
    const statSpy = spyOn(fs, "statSync");
    try {
      const res = await lineSearch(db, { query: "Ithaca", mode: "grep", limit: 3 }, { root });
      expect(res.mode).toBe("grep");
      if (res.mode === "grep") {
        expect(res.matches).toHaveLength(3);
        expect(res.warnings).toContain(
          "grep stopped at the limit of 3 matching lines; more lines match (narrow the query or raise the limit)",
        );
      }
      // Stopping at 4 matching lines (limit+1) across ~2-4 files must not stat/open all 40 files.
      expect(openSpy.mock.calls.length + statSpy.mock.calls.length, "LAZY_GREP_IO").toBeLessThan(
        15,
      );
    } finally {
      openSpy.mockRestore();
      statSpy.mockRestore();
    }

    // Literal grep must still refuse ':' paths identically to safeResolve (#3422).
    writeFileSync(
      join(root, "notes/10:30.md"),
      "---\ntitle: Colon Note\ntype: note\nstatus: active\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\nCOLON_SECRET_MARKER\n",
    );
    db.prepare(
      "INSERT INTO documents (path, title, type, status, relevance, created, updated, content, asset_type, indexed_at) VALUES (?, 'Colon Note', 'note', 'active', 'primary', '2026-07-12', '2026-07-12', 'COLON_SECRET_MARKER', 'markdown', '2026-07-12')",
    ).run("notes/10:30.md");
    const colonRes = await lineSearch(
      db,
      { query: "COLON_SECRET_MARKER", mode: "grep", limit: 10 },
      { root },
    );
    expect(colonRes.mode).toBe("grep");
    if (colonRes.mode === "grep") {
      expect(colonRes.matches).toEqual([]);
      expect(colonRes.warnings).toContain(
        "grep skipped 1 indexed document(s) that could not be read at their indexed path",
      );
    }
  } finally {
    db.close();
  }
});

test("resolveContainedSync does not realpath the root directory twice when components=every (#6201)", () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-safepath-"));
  temps.push(root);
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes/raft.md"), "# Raft\n");
  const canonicalRoot = fs.realpathSync(root);

  const spy = spyOn(fs, "realpathSync");
  try {
    const res = resolveContainedSync(canonicalRoot, "notes/raft.md", {
      missingRoot: "refuse",
      danglingLinks: "refuse",
      components: "every",
    });
    expect(res.ok).toBe(true);
    const rootRealpathCalls = spy.mock.calls.filter(([p]) => p === canonicalRoot).length;
    expect(rootRealpathCalls, "SINGLE_ROOT_REALPATH").toBe(1);
  } finally {
    spy.mockRestore();
  }
});

test("auditWithModules skips markdownFences parsing for notes without diagram fences (#6201)", async () => {
  const { root, ctx } = makeVoyageCorpus(15);
  writeFileSync(
    join(root, "notes/with-diagram.md"),
    `---\ntitle: Chart\ntype: note\nstatus: active\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\n\`\`\`diagram\nA -> B\n\`\`\`\n`,
  );
  // CommonMark decodes numeric character references in fence info strings.
  writeFileSync(
    join(root, "notes/with-entity-diagram.md"),
    `---\ntitle: Entity Chart\ntype: note\nstatus: active\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\n\`\`\`&#100;iagram\nA -> B\n\`\`\`\n`,
  );
  writeFileSync(
    join(root, "notes/with-hex-tilde-diagram.md"),
    `---\ntitle: Hex Tilde Chart\ntype: note\nstatus: active\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\n~~~&#x64;iagram\nA -> B\n~~~\n`,
  );
  writeFileSync(
    join(root, "notes/with-code-fence.md"),
    `---\ntitle: Code Sample\ntype: note\nstatus: active\ncreated: 2026-07-12\nupdated: 2026-07-12\n---\n\n\`\`\`ts\nconst x = 1 & 2;\n\`\`\`\n`,
  );
  const db = openDatabase(ctx.dbPath);
  const spy = spyOn(markdownCode, "markdownFences");
  try {
    await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true, graph: false });
    const issues = await auditWithModules(db, ctx);
    const diagramIssues = issues
      .filter((i) => i.category === "diagram-module")
      .map((i) => i.path)
      .sort();
    expect(diagramIssues).toEqual([
      "notes/with-diagram.md",
      "notes/with-entity-diagram.md",
      "notes/with-hex-tilde-diagram.md",
    ]);
    // Only the 3 files carrying candidate diagram fences should be parsed by markdownFences (the ts fence is skipped).
    expect(spy.mock.calls.length, "DIAGRAM_PREFILTER").toBe(3);
    // Index lag check still detects that notes/_index.md (2026-07-01) lags behind 2026-07-12 notes.
    expect(issues.some((i) => i.category === "index-lag" && i.path === "notes/_index.md")).toBe(
      true,
    );
  } finally {
    spy.mockRestore();
    db.close();
  }
});
