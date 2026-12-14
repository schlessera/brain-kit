/**
 * Index staleness has one definition. The MCP read tools warn with it and
 * `brain doctor`'s `db` check reports it, so on one fixture brain both must
 * name the same number of stale files: one edited after indexing, one never
 * indexed, and one indexed and since deleted.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { rmSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";

import { initContext } from "../src/lib/context";
import { openDatabase } from "../src/lib/db";
import { indexStaleness } from "../src/lib/ops/staleness";
import { BRAIN_BIN, cleanup, keylessEnv, makeTempBrain, runCli } from "./cli-harness";
import { indexFixture } from "./index-fixture";

let root: string;

/** Edited after indexing, added after indexing, deleted after indexing. */
const EXPECTED_STALE = 3;

beforeAll(async () => {
  root = makeTempBrain();
  // A project MCP config, so doctor's mcp check never probes a host `claude`.
  writeFileSync(
    join(root, ".mcp.json"),
    JSON.stringify({
      mcpServers: { brain: { command: "bun", args: ["node_modules/.bin/brain", "mcp"] } },
    }),
  );
  await indexFixture(root);

  const { dbPath, taxonomy } = await initContext({ root });
  const db = openDatabase(dbPath, { readonly: true });
  try {
    const count = () => indexStaleness(db, root, taxonomy).stale;
    expect(count()).toBe(0);
    // Compare with the stored timestamp even if the host clock moves.
    const edited = "notes/loose-idea.md";
    const row = db.query("SELECT indexed_at FROM documents WHERE path = ?").get(edited) as {
      indexed_at: string;
    };
    const later = new Date(Date.parse(row.indexed_at) + 60_000);
    utimesSync(join(root, edited), later, later);
    expect(count()).toBe(1);
    writeFileSync(
      join(root, "notes/after-the-index.md"),
      "---\ntitle: After the index\ntype: note\n---\n\nWritten later.\n",
    );
    expect(count()).toBe(2);
    rmSync(join(root, "health/sleep-tracking.md"));
    expect(count()).toBe(EXPECTED_STALE);
  } finally {
    db.close();
  }
});

afterAll(() => cleanup(root));

/** The count in an `index is stale (N file(s) ...` message, or null. */
function staleCount(text: string | undefined): number | null {
  const match = /index is stale \((\d+) file\(s\)/.exec(text ?? "");
  return match ? Number(match[1]) : null;
}

test("the MCP warning and doctor's db check report the same stale count", async () => {
  const client = new Client({ name: "index-staleness-test", version: "1.0.0" });
  let mcpCount: number | null;
  try {
    await client.connect(
      new StdioClientTransport({ command: "bun", args: [BRAIN_BIN, "mcp"], env: keylessEnv(root) }),
    );
    const result = await client.callTool({ name: "brain_list", arguments: {} });
    expect(result.isError).toBeFalsy();
    const warnings = (result.structuredContent as { warnings: string[] }).warnings;
    const stale = warnings.filter((w) => w.startsWith("index is stale"));
    expect(stale).toHaveLength(1);
    mcpCount = staleCount(stale[0]);
  } finally {
    await client.close();
  }

  const { stdout, code } = await runCli(root, ["doctor", "--json"]);
  expect(code).toBe(0);
  const db = JSON.parse(stdout).checks.find((c: { id: string }) => c.id === "db") as {
    status: string;
    detail: string;
  };
  expect(db.status).toBe("warn");
  const doctorCount = staleCount(db.detail);

  expect({ mcp: mcpCount, doctor: doctorCount }).toEqual({
    mcp: EXPECTED_STALE,
    doctor: EXPECTED_STALE,
  });
});
