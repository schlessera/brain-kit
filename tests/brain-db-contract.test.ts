/**
 * Read the CLI's actual index through the supported entries. A consumer
 * depends on query results and diagnostics. The former REQUIRED_COLUMNS
 * checklist is archived at
 * https://github.com/schlessera/brain-kit/blob/aaed623c9a027dbc51cd06d0c29b1819a1afb9ca/tests/brain-db-contract.test.ts
 * Metadata and graph population checks below still guard the indexer's
 * internal invariants.
 * tests/index-query-consumers.test.ts exercises the mounted consumers.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

import { SCHEMA_VERSION } from "@schlessera/brain";
import { findIndexDocuments, readLinkWalk } from "@schlessera/brain/queries";
import { openBrainDb } from "./helpers/legacy-ui/brain-db.js";
import { MIN_BRAIN_SCHEMA_VERSION } from "../packages/ui-server/src/db/brain-db.js";
import { buildKeyterms } from "../packages/ui-server/src/voice/keyterm-builder.js";
import {
  getClusters,
  getGraphMeta,
  getMaintenance,
  getNeighborhood,
} from "../packages/ui-server/src/graph/reader.js";
import {
  createCoreQueryAccess,
  type GraphQueries,
} from "../packages/ui-server/src/core-queries.js";

/** ui-server's graph operations, resolved from the workspace core as the server does. */
function graph(): GraphQueries {
  const capability = createCoreQueryAccess().graph();
  if (!capability.ok) throw new Error(`core query capability unusable: ${capability.reason}`);
  return capability.queries;
}

const ROOT = resolve(import.meta.dir, "..");
const FIXTURE_CORPUS = join(ROOT, "packages/core/fixtures/corpus");
const BRAIN_BIN = join(ROOT, "packages/core/src/cli/brain.ts");
const CONTRACT_DOC = join(ROOT, "docs/integration-contract/frontmatter.md");

let brainPath: string;

/** A real, CLI-produced brain.db — never a hand-written fixture. */
beforeAll(async () => {
  brainPath = mkdtempSync(join(tmpdir(), "brain-db-contract-"));
  cpSync(FIXTURE_CORPUS, brainPath, { recursive: true });
  rmSync(join(brainPath, ".brain-index"), { recursive: true, force: true });
  symlinkSync(join(ROOT, "node_modules"), join(brainPath, "node_modules"));
  for (const suffix of ["", "-shm", "-wal"]) {
    rmSync(join(brainPath, `brain.db${suffix}`), { force: true });
  }

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.BRAIN_ROOT = brainPath;
  // Keyless: FTS-only, deterministic, no network. Matches the CLI harness.
  delete env.GEMINI_API_KEY;
  // The jev reranker is the default with its key: a developer key would
  // turn these runs into paid network calls.
  delete env.TYPESAFE_API_KEY;
  delete env.BRAIN_RERANK_MODE;
  delete env.ANTHROPIC_API_KEY;
  delete env.GOOGLE_API_KEY;

  const proc = Bun.spawn(["bun", BRAIN_BIN, "index", "--force", "--json"], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code, `brain index failed: ${stderr}`).toBe(0);
  expect(JSON.parse(stdout).total).toBeGreaterThan(0);
});

afterAll(() => {
  if (brainPath) rmSync(brainPath, { recursive: true, force: true });
});

function openDb(): Database {
  return new Database(join(brainPath, ".brain-index", "brain.db"), { readonly: true });
}

describe("brain.db schema version has one source", () => {
  test("core writes the version core exports", () => {
    const db = openDb();
    try {
      const row = db
        .query<{ value: string }, []>(
          "SELECT value FROM index_metadata WHERE key = 'schema_version'",
        )
        .get();
      expect(Number.parseInt(row?.value ?? "", 10)).toBe(SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  test("the integration contract documents the version core writes", () => {
    const doc = readFileSync(CONTRACT_DOC, "utf8");
    const match = doc.match(/`schema_version`\s*\(currently\s*\*\*(\d+)\*\*\)/);
    expect(
      match,
      "docs/integration-contract.md no longer states the schema version in the " +
        "form this test reads; keep the phrasing or update the pattern here",
    ).not.toBeNull();
    expect(Number.parseInt(match![1], 10)).toBe(SCHEMA_VERSION);
  });

  test("the frozen comparison reader admits the index and reports the written version", () => {
    const handle = openBrainDb(brainPath);
    try {
      expect(handle.schemaVersion).toBe(SCHEMA_VERSION);
    } finally {
      handle.db.close();
    }
  });

  test("the host's publication floor is reachable by what core writes", () => {
    // A floor ABOVE what core produces means the shipped server refuses a
    // freshly indexed brain — the exact failure a bump used to cause silently.
    // (The graph's own floor now lives in core's query compatibility checks.)
    expect(MIN_BRAIN_SCHEMA_VERSION).toBeLessThanOrEqual(SCHEMA_VERSION);
  });
});

describe("internal index integrity", () => {
  test("the graph tables carry rows after an index run", () => {
    const db = openDb();
    try {
      for (const table of ["documents", "links", "graph_metrics", "graph_communities"]) {
        const row = db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table}`).get();
        expect(row?.n ?? 0, `${table} is empty after brain index --force`).toBeGreaterThan(0);
      }
      // Internal provenance used to construct the graph metadata result.
      const meta = new Map(
        db
          .query<{ key: string; value: string }, []>("SELECT key, value FROM index_metadata")
          .all()
          .map((r) => [r.key, r.value]),
      );
      expect(meta.has("graph_computed_at")).toBe(true);
      expect(meta.has("graph_algo")).toBe(true);
      expect(Number.parseInt(meta.get("graph_node_count") ?? "", 10)).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});

test("an external reader selects status documents and follows a link by path without SQL", () => {
  const projects = findIndexDocuments({
    brainPath,
    type: "project",
    excludeStatus: "archived",
    pathSuffix: "/status.md",
  });
  if (!projects.ok) throw new Error(projects.error.code);
  expect(projects.snapshot.schemaVersion).toBe(SCHEMA_VERSION);
  expect(projects.value).toEqual([
    { path: "projects/active/raft/status.md", updated: "2026-06-30" },
    { path: "projects/active/sail-repairs/status.md", updated: "2026-06-10" },
  ]);

  const path = projects.value[1].path;
  const walk = readLinkWalk({ brainPath, path, direction: "outgoing" });
  if (!walk.ok) throw new Error(walk.error.code);
  expect(walk.value.edges).toContainEqual({
    source: path,
    target: "projects/active/sail-repairs/materials.md",
    resolved: true,
  });
});

describe("ui-server's readers run against a core-produced database", () => {
  test("graph meta reports an available, populated graph", () => {
    const meta = getGraphMeta(graph(), { brainPath });
    expect(meta.available).toBe(true);
    expect(meta.schemaVersion).toBe(SCHEMA_VERSION);
    expect(meta.computedAt).toBeString();
    expect(meta.stale).toBe(false);
    expect(meta.nodeCount).toBeGreaterThan(0);
  });

  test("clusters return nodes and edges", () => {
    const clusters = getClusters(graph(), { brainPath, includeIsolates: true });
    expect(clusters.nodes.length).toBeGreaterThan(0);
    expect(clusters.nodes[0].path).toBeString();
    expect(Array.isArray(clusters.edges)).toBe(true);
  });

  test("a neighborhood around a real document resolves", () => {
    const clusters = getClusters(graph(), { brainPath, includeIsolates: true });
    // Pick a node that actually has an edge, so depth-1 is meaningful.
    const linked = clusters.edges[0];
    expect(linked, "the fixture corpus produced no links to walk").toBeDefined();
    const center = clusters.nodes.find((n) => n.id === linked.source)!;
    const hood = getNeighborhood(graph(), { brainPath, center: center.path, depth: 1 });
    expect(hood.nodes.length).toBeGreaterThan(1);
  });

  test("maintenance reads the columns it reports on", () => {
    const maintenance = getMaintenance(graph(), { brainPath });
    // Every arm touches a different part of the schema: links (orphans),
    // graph_root_distances (unreachable), the links target column
    // (brokenLinks) and documents.indexed_at (stale).
    expect(Array.isArray(maintenance.orphans)).toBe(true);
    expect(Array.isArray(maintenance.unreachable)).toBe(true);
    expect(Array.isArray(maintenance.brokenLinks)).toBe(true);
    expect(Array.isArray(maintenance.stale)).toBe(true);
    expect(maintenance.staleDays).toBeGreaterThan(0);
  });

  test("the keyterm builder extracts vocabulary from the same database", () => {
    const cache = buildKeyterms({ brainPath, cacheDir: brainPath, limit: 200 });
    // `degraded` is how the builder reports "schema too old to read" — the
    // silent-empty outcome this whole file exists to catch.
    expect(cache.degraded).toBeUndefined();
    expect(cache.keyterms.length).toBeGreaterThan(0);
  });
});
