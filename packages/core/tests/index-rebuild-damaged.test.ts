/**
 * `brain index --force` rebuilds an index that holds damaged rows
 * (`docs/decisions/sqlite-row-reads.md`). Every other reader refuses such a row
 * and names this command, so nothing it stores may stop it, and nothing damaged
 * may be left behind. Each test damages one column of an index the real indexer
 * built and compares the rebuilt index with a rebuild of the undamaged one.
 */
import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, rmSync, utimesSync } from "fs";
import { join } from "path";

import { initContext } from "../src/lib/context";
import { migrateVecSchema, openDatabase, storedVectorWidth, vectorCount } from "../src/lib/db";
import { silentEditCandidates } from "../src/lib/hygiene";
import { indexAll } from "../src/lib/indexer";
import { copyOperations, readOperations, recordMtimes } from "../src/lib/mtime-operations";
import { cleanup, makeTempBrain } from "./cli-harness";
import { runCliInProcess } from "./cli-in-process-runner";
import { embedTempBrain, fakeEmbeddingProvider, loadVec, vecAvailable } from "./vec-fixture";

const DOC = "projects/active/raft/_index.md";
const ASSET = "me/avatar.png";
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) cleanup(root);
});
const brain = () => {
  const root = makeTempBrain();
  roots.push(root);
  // One time for every copy, so a rewritten fingerprint can be compared.
  utimesSync(join(root, ASSET), new Date("2026-07-12"), new Date("2026-07-12"));
  return root;
};
const dbFile = (root: string) => join(root, ".brain-index", "brain.db");

/** An index with described assets, date baselines and one acknowledged edit. */
let built: Promise<string> | undefined;
const indexed = () =>
  (built ??= (async () => {
    const root = brain();
    await embedTempBrain(root);
    const db = openDatabase(dbFile(root));
    try {
      recordMtimes(db, "revoke", DOC);
      recordMtimes(db, "accept", DOC);
      db.run("UPDATE documents SET accepted_mtime = file_mtime WHERE path != ?", [DOC]);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    return root;
  })());

async function open<T>(root: string, use: (db: Database) => T | Promise<T>): Promise<T> {
  const db = openDatabase(dbFile(root));
  try {
    return await use(db);
  } finally {
    db.close();
  }
}

/** A copy of that index after `sql`, which must change something. */
async function damaged(...statements: string[]): Promise<string> {
  const root = brain();
  cpSync(join(await indexed(), ".brain-index"), join(root, ".brain-index"), { recursive: true });
  await open(root, (db) => {
    for (const sql of statements) expect(db.prepare(sql).run().changes, sql).toBeGreaterThan(0);
  });
  return root;
}
const index = (root: string, ...flags: string[]) =>
  runCliInProcess(root, ["index", "--json", ...flags]);
async function rebuild(root: string) {
  const result = await index(root, "--force");
  expect(result.code, result.stderr).toBe(0);
  return result;
}

/** Everything a rebuild is answerable for, without ids and run times. */
const contents = (root: string) =>
  open(root, (db) => ({
    documents: db
      .query(
        `SELECT path, title, type, status, relevance, summary, content, content_hash, asset_type,
           file_mtime, deadline, next_review, accepted_mtime, stat_fingerprint, generated_from,
           verification, chunker_version, typeof(created) AS created, typeof(updated) AS updated,
           typeof(indexed_at) AS indexed_at FROM documents ORDER BY path`,
      )
      .all(),
    chunks: db
      .query(
        `SELECT d.path, c.chunk_index, c.heading, c.content, c.token_estimate, c.context,
           c.start_line, c.end_line FROM chunks c LEFT JOIN documents d ON d.id = c.document_id
         ORDER BY d.path, c.chunk_index`,
      )
      .all(),
    search: db
      .query(
        `SELECT d.path, f.title, f.content, f.aliases FROM documents_fts f
         LEFT JOIN documents d ON d.id = f.rowid ORDER BY d.path`,
      )
      .all(),
    tags: db.query("SELECT name FROM tags ORDER BY name").all(),
    links: db
      .query(
        `SELECT s.path, l.target, t.path AS found FROM links l JOIN documents s ON s.id = l.source_id
         LEFT JOIN documents t ON t.id = l.target_id ORDER BY s.path, l.target`,
      )
      .all(),
    operations: readOperations(db),
    metadata: db
      .query("SELECT key, value FROM index_metadata WHERE key NOT LIKE 'graph%' ORDER BY key")
      .all(),
    graph: db
      .query("SELECT DISTINCT typeof(x) AS x, typeof(y) AS y FROM graph_layouts WHERE mode != ''")
      .all(),
    unacknowledged: silentEditCandidates(db)
      .map((row) => row.path)
      .sort(),
  }));
type Contents = Awaited<ReturnType<typeof contents>>;
let healthy: Promise<Contents> | undefined;
const undamaged = () =>
  (healthy ??= (async () => {
    const root = brain();
    cpSync(join(await indexed(), ".brain-index"), join(root, ".brain-index"), { recursive: true });
    await rebuild(root);
    return contents(root);
  })());

/** Text the reader finds stored as a blob; a number it finds stored as text. */
const blob = (column: string) => `${column} = CAST(${column} AS BLOB)`;
const byPath = (column: string, path: string) =>
  `UPDATE documents SET ${blob(column)} WHERE path = '${path}'`;
const chunkOf = (set: string, path: string) =>
  `UPDATE chunks SET ${set} WHERE document_id = (SELECT id FROM documents WHERE path = '${path}')`;

describe.skipIf(!vecAvailable)("brain index --force", () => {
  test("the fixture holds what a rebuild must keep", async () => {
    const { documents, operations } = await undamaged();
    const rows = documents as Record<string, unknown>[];
    expect(rows.find((row) => row.path === ASSET)?.content).not.toStartWith("[Image:");
    expect(rows.filter((row) => row.accepted_mtime !== null).length).toBeGreaterThan(5);
    expect(operations.map((op) => op.kind).sort()).toEqual(["accept", "revoke"]);
  });

  const notes = [
    "path",
    "title",
    "type",
    "content_hash",
    "asset_type",
    "content",
    "file_mtime",
    "accepted_mtime",
  ];
  test.each([
    ...notes.map((column) => [`a note's ${column}`, byPath(column, "notes/quick-note-water.md")]),
    [
      "a note's stat_fingerprint",
      "UPDATE documents SET stat_fingerprint = x'31' WHERE asset_type = 'markdown'",
    ],
    [
      "a note's chunker_version",
      "UPDATE documents SET chunker_version = 'first' WHERE asset_type = 'markdown'",
    ],
    ["a note's chunk", chunkOf(blob("content"), DOC)],
    ["a tag", `UPDATE tags SET ${blob("name")} WHERE id = (SELECT MIN(id) FROM tags)`],
    ["a link", `UPDATE links SET ${blob("target")}`],
    ["a name key", `UPDATE name_keys SET ${blob("key")}`],
    [
      "the schema version",
      `UPDATE index_metadata SET ${blob("value")} WHERE key = 'schema_version'`,
    ],
    ["the index metadata", `UPDATE index_metadata SET ${blob("value")}`],
    ...[
      "path",
      "title",
      "type",
      "status",
      "relevance",
      "asset_type",
      "created",
      "updated",
      "content",
      "content_hash",
    ].map((column) => [`an asset's ${column}`, byPath(column, ASSET)]),
    ["an asset's indexed_at", byPath("indexed_at", ASSET)],
    ["an asset's stat_fingerprint", byPath("stat_fingerprint", ASSET)],
    ["an asset's missing status", `UPDATE documents SET status = NULL WHERE path = '${ASSET}'`],
    ["an asset's chunk", chunkOf(blob("content"), ASSET)],
    ["an asset's chunk line", chunkOf("start_line = 'first'", ASSET)],
    [
      "an acknowledgement's path",
      `UPDATE mtime_operations SET ${blob("path")} WHERE kind = 'accept'`,
    ],
    [
      "an acknowledgement's observations",
      `UPDATE mtime_operations SET ${blob("observed")} WHERE kind = 'accept'`,
    ],
    ["a revocation's id", `UPDATE mtime_operations SET ${blob("id")} WHERE kind = 'revoke'`],
    ["a revocation's hash", `UPDATE mtime_operations SET ${blob("hash")} WHERE kind = 'revoke'`],
  ])("repairs %s and keeps everything else", async (_name, sql) => {
    const root = await damaged(sql!);
    const { stderr } = await rebuild(root);
    expect(await contents(root)).toEqual(await undamaged());
    expect(stderr).not.toContain("Graph precompute failed");
    expect(stderr).not.toContain("acknowledge");
    // What was refused is an ordinary index again.
    expect((await index(root)).code).toBe(0);
  });

  test("a layout position is computed again, not kept", async () => {
    const root = await damaged("UPDATE graph_layouts SET x = 'port'");
    expect((await rebuild(root)).stderr).not.toContain("Graph precompute failed");
    expect((await contents(root)).graph).toEqual((await undamaged()).graph);
  });

  test("an asset whose description or hash is unreadable waits on its placeholder", async () => {
    for (const column of ["content", "content_hash"]) {
      const root = await damaged(`UPDATE documents SET ${column} = x'ff' WHERE path = '${ASSET}'`);
      await rebuild(root);
      const expected = structuredClone(await undamaged()) as Record<string, any>;
      for (const table of ["documents", "chunks", "search"])
        expected[table].find((row: { path: string }) => row.path === ASSET).content =
          `[Image: ${ASSET}]`;
      expect(await contents(root), column).toEqual(expected as Contents);
    }
  });

  test("a damaged hash keeps the acknowledgement of the text it was given for, and no other", async () => {
    const path = "notes/quick-note-water.md";
    const root = await damaged(byPath("content_hash", path));
    appendFileSync(join(root, path), "\nThe jars are full.\n");
    await rebuild(root);
    const { documents } = await contents(root);
    const row = (documents as Record<string, unknown>[]).find((doc) => doc.path === path);
    expect(row?.accepted_mtime).toBeNull();
  });

  test.each(["x'ff'", "CAST('the ides' AS BLOB)"])(
    "an acknowledgement date that is itself unreadable (%s) is asked for again, by name",
    async (value) => {
      const root = await damaged(
        `UPDATE documents SET accepted_mtime = ${value} WHERE path = 'notes/quick-note-water.md'`,
      );
      const { stderr } = await rebuild(root);
      expect(stderr).toContain("acknowledge again: notes/quick-note-water.md");
      const { documents } = await contents(root);
      const kept = (rows: unknown[]) =>
        (rows as { path: string; accepted_mtime: string | null }[]).filter((r) => r.accepted_mtime);
      expect(kept(documents)).toEqual(
        kept((await undamaged()).documents).filter(
          (row) => row.path !== "notes/quick-note-water.md",
        ),
      );
    },
  );

  test("a damaged row whose file is gone leaves the index", async () => {
    for (const gone of ["notes/quick-note-water.md", ASSET])
      for (const column of ["path", "asset_type", "content_hash", "title"]) {
        const root = await damaged(byPath(column, gone));
        rmSync(join(root, gone));
        await rebuild(root);
        const { documents, chunks, search } = await contents(root);
        for (const rows of [documents, chunks, search] as { path: string }[][]) {
          expect(rows.length).toBeGreaterThan(0);
          expect(
            rows.filter((row) => row.path === gone || row.path === null),
            `${gone} ${column}`,
          ).toEqual([]);
        }
      }
  });

  test("a row whose path spells no file goes, and a double never replaces the good row", async () => {
    const copy = (path: string) =>
      `INSERT INTO documents (path, title, type, created, updated, content, indexed_at, asset_type, accepted_mtime)
       SELECT ${path}, title, type, created, updated, content, indexed_at, asset_type, '1999-01-01'
       FROM documents WHERE typeof(path) = 'text'
         AND path IN ('notes/quick-note-water.md', '${ASSET}')`;
    const root = await damaged(copy("CAST(path AS BLOB)"), copy("CAST(x'ff' || path AS BLOB)"));
    await rebuild(root);
    expect(await contents(root)).toEqual(await undamaged());
  });

  test("every other run still refuses the row", async () => {
    for (const column of ["path", "content_hash", "asset_type", "accepted_mtime"]) {
      const root = await damaged(byPath(column, "notes/quick-note-water.md"));
      const before = await open(root, (db) => db.query("SELECT * FROM documents").all());
      const result = await index(root);
      expect(result.code, column).toBe(2);
      expect(result.stderr).toContain(`The indexed document row's column "${column}"`);
      await open(root, async (db) => {
        const { taxonomy } = await initContext({ root });
        const targeted = indexAll(db, { root, taxonomy, quiet: true, paths: [DOC] });
        let refused: unknown;
        await targeted.catch((error) => (refused = error));
        expect(refused).toMatchObject({ code: "ROW_SHAPE", column });
        expect(db.query("SELECT * FROM documents").all()).toEqual(before);
      });
    }
  });

  test("a damaged acknowledgement is held back, copied as it is, and never observed", async () => {
    const root = await damaged(`UPDATE mtime_operations SET ${blob("id")} WHERE kind = 'revoke'`);
    await open(root, (db) => {
      expect(() => recordMtimes(db, "accept", DOC)).toThrow(
        "The index holds an invalid revocation",
      );
      expect(() => readOperations(db)).toThrow('The operation row\'s column "id" must be text');
      const projection = openDatabase(":memory:");
      copyOperations(db, projection);
      const rows = (from: Database) =>
        from.query("SELECT * FROM mtime_operations ORDER BY id").all();
      expect(rows(projection)).toEqual(rows(db));
      projection.close();
    });
    expect((await index(root)).stderr).toContain("The index holds 1 invalid mechanical-edit");
  });

  test("an older index with a damaged title still opens to be rebuilt", async () => {
    const root = await damaged(byPath("title", DOC));
    await open(root, (db) => {
      db.run("DROP TABLE name_keys");
      db.run("DROP TABLE documents_fts");
      db.run("UPDATE index_metadata SET value = '13' WHERE key = 'schema_version'");
    });
    await rebuild(root);
    expect(await contents(root)).toEqual(await undamaged());
  });

  test("one damaged row costs its own vector, in a rebuild and in a table migration", async () => {
    const damage = `UPDATE chunks SET ${blob("content")} WHERE id = (SELECT MIN(c.id) FROM chunks c
      JOIN documents d ON d.id = c.document_id WHERE d.asset_type = 'markdown')`;
    const root = await damaged(damage);
    await open(root, async (db) => {
      await loadVec(db);
      const total = vectorCount(db);
      const base = fakeEmbeddingProvider(storedVectorWidth(db, 0));
      const sent: string[] = [];
      const provider = {
        ...base,
        embed: (texts: string[]) => (sent.push(...texts), base.embed(texts)),
      };
      const { taxonomy } = await initContext({ root });
      await indexAll(db, { root, taxonomy, quiet: true, force: true, embeddings: true, provider });
      expect(sent).toHaveLength(1);
      expect(vectorCount(db)).toBe(total);
    });

    const old = await damaged(
      byPath("type", DOC),
      "DELETE FROM index_metadata WHERE key = 'vec_schema'",
    );
    await open(old, async (db) => {
      await loadVec(db);
      const total = vectorCount(db);
      const { lost } = db
        .query(
          "SELECT COUNT(*) AS lost FROM chunks WHERE document_id = (SELECT id FROM documents WHERE path = ?)",
        )
        .get(DOC) as { lost: number };
      expect(lost).toBeGreaterThan(0);
      expect(await migrateVecSchema(db, storedVectorWidth(db, 0))).toBe(true);
      expect(vectorCount(db)).toBe(total - lost);
    });
  });

  test("assets rewritten and described in the same run end as the undamaged ones", async () => {
    const root = await damaged(
      "UPDATE documents SET content_hash = x'ff' WHERE asset_type != 'markdown'",
    );
    await open(root, async (db) => {
      await loadVec(db);
      const total = vectorCount(db);
      const provider = fakeEmbeddingProvider(storedVectorWidth(db, 0));
      const { taxonomy } = await initContext({ root });
      const enrichment = {
        describeAsset: async (_file: unknown, _type: string, title: string) =>
          `A fixture asset titled "${title}".`,
        generateChunkContext: async () => "",
      };
      await indexAll(db, {
        root,
        taxonomy,
        quiet: true,
        force: true,
        embeddings: true,
        provider,
        enrichment,
      });
      expect(vectorCount(db)).toBe(total);
    });
    const [now, before] = [await contents(root), await undamaged()];
    const texts = ({ documents, chunks, search }: Contents) => [
      (documents as Record<string, unknown>[]).map((doc) => [doc.path, doc.content]),
      (chunks as Record<string, unknown>[]).map((chunk) => [chunk.path, chunk.content]),
      search,
    ];
    expect(texts(now)).toEqual(texts(before));
  });

  test("a description of other bytes is not kept", async () => {
    const root = await damaged(byPath("title", ASSET));
    appendFileSync(join(root, ASSET), "x");
    await rebuild(root);
    const { documents } = await contents(root);
    const row = (documents as Record<string, unknown>[]).find((doc) => doc.path === ASSET);
    expect(row?.content).toBe(`[Image: ${ASSET}]`);
  });

  test("an acknowledgement that spells no operation is discarded and counted, alone", async () => {
    const root = await damaged("UPDATE mtime_operations SET hash = x'ff' WHERE kind = 'accept'");
    expect((await rebuild(root)).stderr).toContain("Discarded 1 invalid mechanical-edit");
    const { operations } = await contents(root);
    expect(operations).toEqual((await undamaged()).operations.filter((op) => op.kind !== "accept"));
  });
});
