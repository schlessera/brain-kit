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
import { getClusterGraph, getGraphStats } from "../src/lib/graph/queries";
import { indexAll } from "../src/lib/indexer";
import { classifyContent } from "../src/lib/ingestion";
import { lineSearch } from "../src/lib/line-search";
import { filterSearch, hybridSearch } from "../src/lib/search-engine";
import type { EmbeddingProvider } from "../src/lib/seams";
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
