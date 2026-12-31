/**
 * A row of the index whose columns do not hold what the reader expects is
 * refused by name (`docs/decisions/sqlite-row-reads.md`). Each test damages one
 * column of an index the real indexer built, and reads it through the reader a
 * surface uses: an older-schema fallback or a "no rows yet" catch around the
 * read must not turn the refusal into an empty or partial answer.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { RowShapeError } from "@schlessera/brain-common/internal/sqlite-rows";
import { cpSync } from "fs";
import { join } from "path";

import { upcomingDeadlines } from "../src/lib/briefing-reads";
import { initContext } from "../src/lib/context";
import { openDatabase } from "../src/lib/db";
import { runGraphPrecompute } from "../src/lib/graph/precompute";
import { getClusterGraph, getGraphStats } from "../src/lib/graph/queries";
import { indexAll } from "../src/lib/indexer";
import { classifyContent } from "../src/lib/ingestion";
import { loadAuditDocs } from "../src/lib/auditor";
import { lineSearch } from "../src/lib/line-search";
import { listDocuments, searchDocuments } from "../src/lib/ops/read";
import { filterSearch, hybridSearch } from "../src/lib/search-engine";
import type { EmbeddingProvider } from "../src/lib/seams";
import { collectStats } from "../src/lib/stats";
import { checkIndexDrift } from "../src/lib/validate";
import { listIndexDocuments } from "../src/queries/index";
import { cleanup, makeTempBrain } from "./cli-harness";
import { embedTempBrain, fakeEmbeddingProvider, loadVec, vecAvailable } from "./vec-fixture";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) cleanup(root);
});

const indexed = (() => {
  let built: Promise<string> | undefined;
  return () =>
    (built ??= (async () => {
      const root = makeTempBrain();
      roots.push(root);
      const ctx = await initContext({ root });
      const db = openDatabase(ctx.dbPath);
      try {
        await indexAll(db, { root, taxonomy: ctx.taxonomy, quiet: true });
        db.run("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      return root;
    })());
})();

/** Damage one copy of the indexed corpus, then read it. */
async function damaged<T>(
  sql: string,
  read: (db: Database, root: string, dbPath: string) => T | Promise<T>,
): Promise<T> {
  const root = makeTempBrain();
  roots.push(root);
  const dbPath = join(root, ".brain-index", "brain.db");
  cpSync(join(await indexed(), ".brain-index"), join(root, ".brain-index"), { recursive: true });
  const db = openDatabase(dbPath);
  try {
    expect(db.prepare(sql).run().changes).toBeGreaterThan(0);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    return await read(db, root, dbPath);
  } finally {
    db.close();
  }
}

const refusal = (row: string, column: string, expected: string, found: string) =>
  `The ${row} row's column "${column}" must be ${expected}, but it is ${found}.`;

describe("a damaged index row", () => {
  test("a direct read names the row and the column, not the value", async () => {
    await damaged(
      "UPDATE documents SET title = CAST('Calypso' AS BLOB) WHERE deadline IS NOT NULL",
      (db) => {
        expect(() => upcomingDeadlines(db, "0000-01-01", "9999-12-31")).toThrow(
          refusal("deadline", "title", "text", "a blob"),
        );
        expect(() => filterSearch(db, { limit: 500 })).toThrow(
          refusal("search result", "title", "text", "a blob"),
        );
      },
    );
  });

  test("the queries API answers corrupt_index", async () => {
    await damaged("UPDATE documents SET title = CAST(title AS BLOB)", (_db, root) => {
      expect(listIndexDocuments({ brainPath: root })).toEqual({
        ok: false,
        error: { code: "corrupt_index", retryable: false },
      });
    });
  });

  test("the queries API answers incompatible_index for a malformed version of any type", async () => {
    const corrupt = "INSERT INTO index_metadata (key, value) VALUES ('odyssey', x'31')";
    for (const [sql, code] of [
      [
        "UPDATE index_metadata SET value = CAST(value AS BLOB) WHERE key = 'schema_version'",
        "incompatible_index",
      ],
      [
        `UPDATE index_metadata SET value = '15junk' WHERE key = 'schema_version'; ${corrupt}`,
        "incompatible_index",
      ],
      [corrupt, "corrupt_index"],
    ] as const)
      await damaged(sql, (_db, root) => {
        expect(listIndexDocuments({ brainPath: root }), sql).toEqual({
          ok: false,
          error: { code, retryable: false },
        });
      });
  });

  test("a derived graph table is refused, not read as absent", async () => {
    await damaged(
      "INSERT OR REPLACE INTO graph_communities (community, size, label) VALUES (0, 'many', 'crew')",
      (db) => {
        expect(() => getGraphStats(db)).toThrow(refusal("community", "size", "a number", "text"));
      },
    );
  });

  test("a renamed nullable column is refused, not read as null", async () => {
    await damaged(
      "INSERT OR REPLACE INTO graph_metrics (document_id, component, community) SELECT MIN(id), 1, 7 FROM documents",
      (db) => {
        expect(getClusterGraph(db).nodes.map((node) => node.community)).toContain(7);
        db.run("ALTER TABLE graph_metrics RENAME COLUMN community TO former_community");
        let failure: unknown;
        try {
          getClusterGraph(db);
        } catch (error) {
          failure = error;
        }
        expect(failure, "MISSING_METRIC_COLUMN").toBeInstanceOf(RowShapeError);
        expect(failure).toMatchObject({
          code: "ROW_SHAPE",
          row: "graph metrics",
          column: "community",
        });
      },
    );
  });

  test("capture does not classify as if the document were not there", async () => {
    await damaged(
      "UPDATE documents SET title = CAST(title AS BLOB) WHERE type = 'project'",
      async (db, root) => {
        const { taxonomy } = await initContext({ root });
        expect(taxonomy.appendMatchTypes()).toContain("project");
        expect(() => classifyContent("# The raft\n\nThe mast is stepped.", db, taxonomy)).toThrow(
          refusal("document title", "title", "text", "a blob"),
        );
      },
    );
  });

  test("validate reports that it could not check drift", async () => {
    await damaged(
      "UPDATE documents SET path = CAST(path AS BLOB) WHERE id = (SELECT MIN(id) FROM documents WHERE asset_type = 'markdown')",
      async (_db, root, dbPath) => {
        const { taxonomy } = await initContext({ root });
        expect(await checkIndexDrift(root, dbPath, taxonomy)).toEqual([
          {
            file: ".brain-index/brain.db",
            level: "warning",
            message: `Index drift not checked: ${refusal("path", "path", "text", "a blob")} Run \`brain index --force\``,
          },
        ]);
      },
    );
  });
});

/**
 * `documents.status` and `documents.relevance` may be NULL: the table allows it
 * and the listing, its output schema and the queries API all answer null.
 */
describe("a document without a status or relevance", () => {
  const RAFT = "projects/active/raft/status.md";
  const unset = `UPDATE documents SET status = NULL, relevance = NULL WHERE path = '${RAFT}'`;
  const NULLS = { path: RAFT, status: null, relevance: null };
  const only = <T extends { path: string }>(results: T[]) =>
    results.filter((result) => result.path === RAFT);

  test("is listed with nulls once archives are included, and left out before", async () => {
    await damaged(unset, (db) => {
      const all = { includeArchived: true, limit: 500 };
      expect(only(filterSearch(db, all))).toEqual([expect.objectContaining(NULLS)]);
      expect(only(listDocuments(db, all).documents)).toEqual([expect.objectContaining(NULLS)]);
      expect(filterSearch(db, all)).toHaveLength(
        Number(Object.values(db.query("SELECT COUNT(*) AS n FROM documents").get() as object)[0]),
      );
      const current = filterSearch(db, { limit: 500 });
      expect(current.length).toBeGreaterThan(0);
      expect(only(current)).toEqual([]);
      expect(only(filterSearch(db, { ...all, relevance: "primary" }))).toEqual([]);
    });
  });

  test("is found by its text and by its exact title", async () => {
    await damaged(unset, async (db, root) => {
      const { title } = db.query("SELECT title FROM documents WHERE path = ?").get(RAFT) as {
        title: string;
      };
      const ctx = await initContext({ root });
      const input = {
        mode: "fts" as const,
        includeArchived: true,
        assetsOnly: false,
        limit: 50,
        upcoming: false,
      };
      for (const query of ["raft timber", title]) {
        const { results, warnings } = await searchDocuments(
          { db, brain: ctx, embeddings: undefined },
          { ...input, query },
        );
        expect(warnings, query).toEqual([]);
        expect(only(results), query).toEqual([expect.objectContaining(NULLS)]);
      }
      // The full-text index no longer knows the document: only its name does.
      db.run("DELETE FROM documents_fts WHERE rowid = (SELECT id FROM documents WHERE path = ?)", [
        RAFT,
      ]);
      db.run("INSERT INTO chunks_fts(chunks_fts) VALUES ('delete-all')");
      const named = await hybridSearch(db, { query: title, mode: "fts", includeArchived: true });
      expect(named.warnings).toEqual([]);
      expect(named.results[0]).toMatchObject(NULLS);
    });
  });

  test("ranks as one of secondary relevance that is not a draft", async () => {
    const score = (relevance: string, status: string) =>
      damaged(
        `UPDATE documents SET relevance = ${relevance}, status = ${status} WHERE path = '${RAFT}'`,
        async (db) => {
          const { results } = await hybridSearch(db, {
            query: "raft timber",
            mode: "fts",
            rerank: "heuristic",
            includeArchived: true,
            now: new Date("2026-07-12T00:00:00Z"),
            limit: 50,
          });
          return only(results)[0]!.score;
        },
      );
    const unranked = await score("NULL", "NULL");
    expect(unranked).toBeCloseTo(await score("'secondary'", "'active'"), 4);
    expect(unranked).toBeLessThan(await score("'primary'", "'active'"));
    expect(unranked).toBeGreaterThan(await score("'historical'", "'active'"));
  });

  test("is counted, audited and placed in the graph", async () => {
    await damaged(unset, async (db, root, dbPath) => {
      const { taxonomy } = await initContext({ root });
      const stats = await collectStats(db, { root, dbPath, taxonomy, config: null });
      expect(stats.byStatus).toMatchObject({ null: 1 });
      expect(stats.byRelevance).toMatchObject({ null: 1 });
      expect(only(loadAuditDocs(db))).toEqual([expect.objectContaining(NULLS)]);
      runGraphPrecompute(db, { root, taxonomy });
      expect(only(getClusterGraph(db).nodes)).toHaveLength(1);
    });
  });

  test.each(["status", "relevance"])("is not one whose %s is damaged", async (column) => {
    const refused = (row: string) => refusal(row, column, "text or null", "a blob");
    await damaged(
      `UPDATE documents SET ${column} = CAST('primary' AS BLOB) WHERE path = '${RAFT}'`,
      async (db, root, dbPath) => {
        const { taxonomy } = await initContext({ root });
        const all = { includeArchived: true, limit: 500 };
        expect(() => filterSearch(db, all)).toThrow(refused("search result"));
        const found = await hybridSearch(db, { ...all, query: "raft timber", mode: "fts" });
        expect(found).toEqual({
          results: [],
          warnings: [expect.stringContaining(refused("search result"))],
        });
        expect(() => loadAuditDocs(db)).toThrow(refused("audit doc"));
        const counted = collectStats(db, { root, dbPath, taxonomy, config: null });
        let failure: unknown;
        await counted.catch((error) => (failure = error));
        expect(String(failure)).toContain(refused(`${column} count`));
        if (column === "status")
          expect(() => runGraphPrecompute(db, { root, taxonomy })).toThrow(refused("graph node"));
        // A column that is not there is named too, never read as NULL.
        db.run(`DROP INDEX idx_documents_${column}`);
        db.run(`ALTER TABLE documents RENAME COLUMN ${column} TO former`);
        expect(() => filterSearch(db, all)).toThrow(`no such column: d.${column}`);
      },
    );
  });
});

test("a document without an asset type stops an index run before it deletes anything", async () => {
  await damaged("UPDATE documents SET asset_type = NULL", async (db, root) => {
    const { taxonomy } = await initContext({ root });
    const count = () => db.query("SELECT COUNT(*) AS n FROM documents").get();
    const before = count();
    let failure: unknown;
    await indexAll(db, { root, taxonomy, quiet: true }).catch((error) => (failure = error));
    expect(String(failure)).toContain(refusal("indexed document", "asset_type", "text", "null"));
    expect(count()).toEqual(before);
  });
});

describe.skipIf(!vecAvailable)("vector rows", () => {
  async function embedded<T>(read: (db: Database, root: string) => Promise<T>): Promise<T> {
    const root = makeTempBrain();
    roots.push(root);
    await embedTempBrain(root);
    const db = openDatabase(join(root, ".brain-index", "brain.db"));
    try {
      await loadVec(db);
      return await read(db, root);
    } finally {
      db.close();
    }
  }

  test("a damaged chunk line is a reported failure, not a chunk without lines", async () => {
    await embedded(async (db, root) => {
      db.run("UPDATE chunks SET start_line = 'first'");
      const found = await lineSearch(
        db,
        { query: "raft", mode: "semantic-grep", limit: 3 },
        { root, embeddings: fakeEmbeddingProvider() },
      );
      expect(found).toEqual({
        mode: "semantic-grep",
        passages: [],
        warnings: [
          `vector search failed: ${refusal("chunk", "start_line", "a number or null", "text")}`,
        ],
      });
    });
  });

  test("a document without a status or relevance is found by its vector", async () => {
    await embedded(async (db) => {
      db.run("UPDATE documents SET status = NULL, relevance = NULL");
      for (const mode of ["vector", "hybrid"] as const) {
        const { warnings, results } = await hybridSearch(
          db,
          { query: "raft", mode, includeArchived: true, limit: 3 },
          { embeddings: fakeEmbeddingProvider() },
        );
        expect(warnings, mode).toEqual([]);
        expect(results, mode).toHaveLength(3);
        for (const result of results)
          expect(result, mode).toMatchObject({ status: null, relevance: null });
      }
      db.run("UPDATE documents SET relevance = CAST('primary' AS BLOB)");
      const refused = await hybridSearch(
        db,
        { query: "raft", mode: "vector", includeArchived: true, limit: 3 },
        { embeddings: fakeEmbeddingProvider() },
      );
      expect(refused).toEqual({
        results: [],
        warnings: [
          `vector search failed: ${refusal("vector hit", "relevance", "text or null", "a blob")}`,
        ],
      });
    });
  });

  test("a document without a status gets its vector, as one that is not archived", async () => {
    await embedded(async (db, root) => {
      const before = db.query("SELECT COUNT(*) AS n FROM vec_chunks").get();
      db.run("UPDATE documents SET status = NULL WHERE asset_type = 'markdown'");
      db.run("DELETE FROM vec_chunks");
      const { taxonomy } = await initContext({ root });
      const provider = fakeEmbeddingProvider();
      await indexAll(db, { root, taxonomy, quiet: true, embeddings: true, provider });
      expect(db.query("SELECT COUNT(*) AS n FROM vec_chunks").get()).toEqual(before);
      expect(db.query("SELECT DISTINCT is_archived FROM vec_chunks").all()).toEqual([
        { is_archived: 0 },
      ]);
    });
  });

  test("a zero query vector, whose distances are NULL, still answers", async () => {
    await embedded(async (db) => {
      const base = fakeEmbeddingProvider();
      const zero: EmbeddingProvider = {
        ...base,
        embedQuery: async () => new Float32Array(base.dimensions),
      };
      const { warnings, results } = await hybridSearch(
        db,
        { query: "raft", mode: "vector", rerank: "none", limit: 3 },
        { embeddings: zero },
      );
      expect(warnings).toEqual([]);
      expect(results).toHaveLength(3);
    });
  });
});
