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

test("assembleContext batches chunk match lines, indexed chunks and neighbours (#6201)", async () => {
  const { root, ctx } = makeVoyageCorpus(20);
  const db = openDatabase(ctx.dbPath);
  const prepare = db.prepare;
  try {
    await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true, graph: false });
    const sqls: string[] = [];
    db.prepare = ((...args: Parameters<typeof prepare>) => {
      if (typeof args[0] === "string") sqls.push(args[0]);
      return prepare.apply(db, args);
    }) as typeof prepare;

    const out = await assembleContext(db, ctx, { query: "Odysseus Ithaca", maxTokens: 8000 });
    expect(out).toContain("Voyage Note");

    const highlightCalls = sqls.filter((s) => s.includes("highlight(chunks_fts")).length;
    const indexedChunkCalls = sqls.filter(
      (s) => s.includes("FROM chunks c JOIN documents d") && s.includes("content_hash"),
    ).length;
    const neighbourLinkCalls = sqls.filter((s) => s.includes("FROM links l")).length;

    expect(highlightCalls, "BATCHED_HIGHLIGHT").toBeLessThanOrEqual(1);
    expect(indexedChunkCalls, "BATCHED_INDEXED_CHUNKS").toBeLessThanOrEqual(1);
    expect(neighbourLinkCalls, "BATCHED_NEIGHBOUR_LINKS").toBeLessThanOrEqual(1);
  } finally {
    db.prepare = prepare;
    db.close();
  }
});

test("walkLinks and GraphReader.neighborhood batch BFS frontiers per hop (#6201)", async () => {
  const { root, ctx } = makeVoyageCorpus(25);
  const db = openDatabase(ctx.dbPath);
  const query = db.query;
  const prepare = db.prepare;
  try {
    await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true, graph: false });
    const countLinkQueries = (fn: () => void) => {
      let count = 0;
      db.query = ((...args: Parameters<typeof query>) => {
        if (typeof args[0] === "string" && /\bFROM links\b/.test(args[0])) count++;
        return query.apply(db, args);
      }) as typeof query;
      db.prepare = ((...args: Parameters<typeof prepare>) => {
        if (typeof args[0] === "string" && /\bFROM links\b/.test(args[0])) count++;
        return prepare.apply(db, args);
      }) as typeof prepare;
      try {
        fn();
      } finally {
        db.query = query;
        db.prepare = prepare;
      }
      return count;
    };

    const walkCalls = countLinkQueries(() => {
      const res = walkLinks(db, { path: "notes/n00.md", depth: 3, direction: "both" });
      expect(res.nodes.length).toBeGreaterThan(10);
    });
    expect(walkCalls, "WALK_LINKS_HOP_BATCHED").toBeLessThanOrEqual(6);

    const reader = new GraphReader(db, CLI_GRAPH_PROFILE);
    const centerId = reader.lookup("notes/n00.md")!;
    const neighborCalls = countLinkQueries(() => {
      const walk = reader.neighborhood(centerId, 3, "both");
      expect(walk.distances.size).toBeGreaterThan(10);
    });
    expect(neighborCalls, "GRAPH_READER_HOP_BATCHED").toBeLessThanOrEqual(6);
  } finally {
    db.query = query;
    db.prepare = prepare;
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
      const res = await lineSearch(
        db,
        { query: "Ithaca", mode: "grep", limit: 3 },
        { root },
      );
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
  const db = openDatabase(ctx.dbPath);
  const spy = spyOn(markdownCode, "markdownFences");
  try {
    await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true, graph: false });
    const issues = await auditWithModules(db, ctx);
    const diagramIssues = issues.filter((i) => i.category === "diagram-module");
    expect(diagramIssues.map((i) => i.path)).toEqual(["notes/with-diagram.md"]);
    // Only the one file containing a diagram fence candidate should be parsed by markdownFences.
    expect(spy.mock.calls.length, "DIAGRAM_PREFILTER").toBe(1);
    // Index lag check still detects that notes/_index.md (2026-07-01) lags behind 2026-07-12 notes.
    expect(issues.some((i) => i.category === "index-lag" && i.path === "notes/_index.md")).toBe(
      true,
    );
  } finally {
    spy.mockRestore();
    db.close();
  }
});
