/** The full rows and caller options used by the CLI alongside the default MCP projections. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { initContext, type BrainContext } from "../src/lib/context";
import { openDatabase } from "../src/lib/db";
import { readDocument, searchDocuments } from "../src/lib/ops/read";
import { cleanup, makeTempBrain, runCli } from "./cli-harness";

let root: string;
let brain: BrainContext;
let db: Database;

beforeAll(async () => {
  root = makeTempBrain();
  const indexed = await runCli(root, ["index", "--json"]);
  expect(indexed.code, indexed.stderr).toBe(0);
  brain = await initContext({ root });
  db = openDatabase(brain.dbPath);
});

afterAll(() => {
  db?.close();
  cleanup(root);
});

const archived = "projects/archive/one-old-build.md";

test("filter-only search preserves full archived rows with empty chunks", async () => {
  const found = await searchDocuments(
    { db, brain },
    {
      mode: "hybrid",
      status: "archived",
      includeArchived: true,
      assetsOnly: false,
      chunks: true,
      limit: 20,
      upcoming: false,
      full: true,
    },
  );
  expect(found.results.map((r) => r.path)).toEqual([archived]);
  expect(found.results[0]!.chunks).toEqual([]);
  const cli = await runCli(root, ["search", "--status", "archived", "--chunks", "--json"]);
  expect(cli).toEqual({ code: 0, stdout: JSON.stringify(found, null, 2) + "\n", stderr: "" });
});

test("grep honors status and ignores document ranking flags", async () => {
  const cli = await runCli(root, [
    "search",
    "raft",
    "--mode",
    "grep",
    "--status",
    "archived",
    "--rerank",
    "unknown",
    "--chunks",
    "--json",
  ]);
  expect(cli.code, cli.stderr).toBe(0);
  const output = JSON.parse(cli.stdout);
  expect(output.results).toEqual([]);
  expect(output.matches.map((m: { path: string }) => m.path)).toEqual([archived]);
  expect(output.warnings).toEqual([]);
});

test("empty scoped context starts with coverage even under --json", async () => {
  const cli = await runCli(root, ["context", "raft", "--include", "nothing/", "--json"]);
  expect(cli).toEqual({
    code: 0,
    stdout: [
      "### Coverage",
      "Scoped briefing: ranked excerpts within a budget, not an inventory of the scope.",
      "- Scope: include nothing/",
      "- Excerpts: 0",
      "",
    ].join("\n"),
    stderr: "",
  });
});

test("the CLI outline uses its own section hint and appends a newline", async () => {
  const path = "me/identity.md";
  const sectionHint = '--section "<heading>"';
  const outline = readDocument(root, { path, maxTokens: 1, sectionHint });
  expect(outline).toContain(sectionHint);
  const cli = await runCli(root, ["read", path, "--max-tokens", "1"]);
  expect(cli).toEqual({ code: 0, stdout: outline + "\n", stderr: "" });
});

test("read distinguishes missing and refused documents from a failed file read", async () => {
  for (const path of ["notes/missing.md", "../outside.md"]) {
    const cli = await runCli(root, ["read", path]);
    expect(cli).toEqual({ code: 1, stdout: "", stderr: `File not found: ${path}\n` });
  }
  const directory = await runCli(root, ["read", "me"]);
  expect(directory.code, directory.stderr).toBe(2);
  expect(directory.stdout).toBe("");
  expect(directory.stderr).toContain("EISDIR");
});
