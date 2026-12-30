import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import {
  canonicalBrainEntry,
  NOT_CANONICAL,
  projectDisables,
  startsOtherServers,
} from "../src/brain-bridge-inventory-entry.js";

import { installIthacaModuleTool } from "./fixtures/brain-module-tool.js";

const ENTRY = Bun.resolveSync("../src/brain-bridge-inventory-entry", import.meta.dir);
const CANONICAL = { command: "bun", args: ["node_modules/.bin/brain", "mcp"] };
const VERSION = "0.45.0";

test("only the template's exact brain stdio entry is canonical", () => {
  expect(canonicalBrainEntry(CANONICAL)).toBe(true);
  expect(canonicalBrainEntry({ ...CANONICAL, type: "stdio" })).toBe(true);
  for (const entry of [
    undefined,
    null,
    [],
    { ...CANONICAL, env: { BRAIN_ROOT: "/ithaca" } },
    { ...CANONICAL, cwd: "/ithaca" },
    { ...CANONICAL, type: "http" },
    { ...CANONICAL, command: "node" },
    { ...CANONICAL, args: ["node_modules/.bin/brain", "mcp", "--root", "/ithaca"] },
    { ...CANONICAL, args: ["/ithaca/node_modules/.bin/brain", "mcp"] },
  ])
    expect(canonicalBrainEntry(entry), `NON_CANONICAL ${JSON.stringify(entry)}`).toBe(false);
});

// #4325 F13: the runtime would not start a project server its settings turn off.
test("project settings that turn the brain server off are recognised", () => {
  expect(projectDisables("brain", [undefined, { enableAllProjectMcpServers: true }])).toBe(false);
  expect(projectDisables("brain", [{ enabledMcpjsonServers: ["brain"] }])).toBe(false);
  for (const settings of [
    { disabledMcpjsonServers: ["brain"] },
    { enableAllProjectMcpServers: false },
    { enabledMcpjsonServers: ["ithaca"] },
  ])
    expect(projectDisables("brain", [settings]), `DISABLED ${JSON.stringify(settings)}`).toBe(true);
});

// #4415: any other server the runtime can start may list tools after the first request.
test("another project server the settings leave on, or an enabled plugin, is recognised", () => {
  const servers = { brain: CANONICAL, harbor: { command: "harbor" } };
  for (const settings of [
    [],
    [{ enabledMcpjsonServers: ["brain", "harbor"] }],
    [{ disabledMcpjsonServers: ["brain"] }],
  ])
    expect(startsOtherServers(servers, settings), `STARTS ${JSON.stringify(settings)}`).toBe(true);
  for (const settings of [
    [undefined, { disabledMcpjsonServers: ["harbor"] }],
    [{ enabledMcpjsonServers: ["brain"] }],
  ])
    expect(startsOtherServers(servers, settings), `OFF ${JSON.stringify(settings)}`).toBe(false);
  const alone = { brain: CANONICAL };
  expect(startsOtherServers(alone, [undefined, {}])).toBe(false);
  expect(startsOtherServers(alone, [{ enabledPlugins: { "loom@ithaca": false } }])).toBe(false);
  expect(startsOtherServers(alone, [{ enabledPlugins: { "loom@ithaca": true } }])).toBe(true);
});

// Runs the real entry the sandbox runs, from a fictional brain root.
function brain(
  mcp: unknown,
  options: {
    settings?: object;
    version?: string | null;
    index?: false | "rollback" | "wal-restored" | "wal-live";
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "ithaca-bridge-entry-"));
  mkdirSync(join(root, "node_modules/.bin"), { recursive: true });
  writeFileSync(
    join(root, "node_modules/.bin/brain"),
    `require("node:fs").writeFileSync("listed", process.argv.slice(2).join(" "));
require("node:fs").writeFileSync("search", String(process.env.ENABLE_TOOL_SEARCH));
console.log(JSON.stringify({ enabled: [{ key: "voyage", name: "voyage", tools: [] }], available: [] }));`,
  );
  if (options.version !== null) {
    mkdirSync(join(root, "node_modules/@schlessera/brain"), { recursive: true });
    writeFileSync(
      join(root, "node_modules/@schlessera/brain/package.json"),
      JSON.stringify({ name: "@schlessera/brain", version: options.version ?? VERSION }),
    );
  }
  // A fresh core-only brain has no index until its first `brain index`.
  const index = options.index ?? "rollback";
  if (index !== false) {
    mkdirSync(join(root, ".brain-index"));
    const db = new Database(join(root, ".brain-index/brain.db"));
    if (index !== "rollback") db.exec("PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE ithaca (voyage TEXT)");
    // Closing checkpoints and removes the sidecars, as a restored copy lacks them.
    db.close();
    if (index === "wal-live")
      for (const sidecar of ["-wal", "-shm"])
        writeFileSync(join(root, `.brain-index/brain.db${sidecar}`), "");
  }
  if (options.settings) {
    mkdirSync(join(root, ".claude"));
    writeFileSync(join(root, ".claude/settings.json"), JSON.stringify(options.settings));
  }
  if (mcp !== undefined)
    writeFileSync(
      join(root, ".mcp.json"),
      typeof mcp === "string" ? mcp : JSON.stringify({ mcpServers: { brain: mcp } }),
    );
  return root;
}
const run = (root: string) =>
  Bun.spawnSync([process.execPath, ENTRY, VERSION], { cwd: root, stdout: "pipe", stderr: "pipe" });

for (const [name, mcp, options] of [
  ["environment override", { ...CANONICAL, env: { BRAIN_ROOT: "/ithaca" } }, {}],
  ["missing file", undefined, {}],
  ["unreadable JSON", "{ Ithaca", {}],
  ["disabled project server", CANONICAL, { settings: { disabledMcpjsonServers: ["brain"] } }],
  ["different brain version", CANONICAL, { version: "0.30.0" }],
  ["missing brain package", CANONICAL, { version: null }],
  // #4894 round 7 F4: the read-only forwarder cannot create the index; the
  // project's stdio entry, which can, keeps brain_read available.
  ["missing index", CANONICAL, { settings: { enableAllProjectMcpServers: true }, index: false }],
  // #4894 round 8 F2: a restored WAL database without its sidecars cannot be
  // opened read-only; the stdio entry can recreate them.
  [
    "restored WAL index without sidecars",
    CANONICAL,
    { settings: { enableAllProjectMcpServers: true }, index: "wal-restored" },
  ],
] as const)
  test(`a project with a ${name} is never inventoried for the bridge`, () => {
    const root = brain(mcp, options);
    try {
      const result = run(root);
      expect(result.exitCode, "NON_CANONICAL_ENTRY_EXITS_NOT_CANONICAL").toBe(NOT_CANONICAL);
      expect(existsSync(join(root, "listed")), "NON_CANONICAL_ENTRY_RUNS_NO_CONFIGURATION").toBe(
        false,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

for (const index of ["rollback", "wal-live"] as const)
  test(`a canonical entry of the host's brain version with a ${index} index passes the module inventory through unchanged`, () => {
    const root = brain(CANONICAL, { settings: { enableAllProjectMcpServers: true }, index });
    try {
      const result = run(root);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(JSON.parse(result.stdout.toString())).toEqual({
        enabled: [{ key: "voyage", name: "voyage", tools: [] }],
        available: [],
      });
      expect(Bun.file(join(root, "listed")).size).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

test("a brain beside another project server reports it, and is listed with tool search off (#4415)", () => {
  const root = brain(
    JSON.stringify({ mcpServers: { brain: CANONICAL, harbor: { command: "harbor" } } }),
  );
  try {
    const env = { ...process.env, ENABLE_TOOL_SEARCH: "true" };
    const result = Bun.spawnSync([process.execPath, ENTRY, VERSION], {
      cwd: root,
      env,
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString()), "OTHER_SERVER_REPORTED").toEqual({
      enabled: [{ key: "voyage", name: "voyage", tools: [] }],
      available: [],
      otherServers: true,
    });
    expect(readFileSync(join(root, "search"), "utf8"), "LISTED_UNDER_THE_RETAINED_SETTING").toBe(
      "false",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #4381: the bridge lists these rows in place of the project server's own.
function moduleBrain(broken = false) {
  const root = brain(CANONICAL);
  rmSync(join(root, ".brain-index"), { recursive: true });
  installIthacaModuleTool(root, { broken });
  const cli = JSON.stringify(resolve("packages/core/src/cli/brain.ts"));
  writeFileSync(join(root, "node_modules/.bin/brain"), `import ${cli};`);
  const indexed = Bun.spawnSync([process.execPath, "node_modules/.bin/brain", "index"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(indexed.exitCode, indexed.stderr.toString()).toBe(0);
  return root;
}

test("module definitions are byte for byte the rows the project's own server lists", async () => {
  const root = moduleBrain();
  const project = new Client({ name: "odysseus-project-entry", version: "1" });
  try {
    await project.connect(
      new StdioClientTransport({ command: process.execPath, args: CANONICAL.args, cwd: root }),
    );
    const { tools } = await project.request(
      { method: "tools/list" },
      z.object({ tools: z.array(z.any()) }),
    );
    const result = run(root);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const { definitions } = JSON.parse(result.stdout.toString());
    expect(definitions?.length, result.stderr.toString()).toBe(2);
    expect(JSON.stringify(definitions), "INVENTORY_IS_THE_SERVERS_LIST").toBe(
      JSON.stringify(tools.filter((tool) => tool.name.startsWith("ithaca_"))),
    );
  } finally {
    await project.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a module whose tools the server cannot list leaves no definitions and says why", () => {
  const root = moduleBrain(true);
  try {
    const result = run(root);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const listed = JSON.parse(result.stdout.toString());
    expect(listed.enabled[0].tools).toEqual(["ithaca_route", "ithaca_passage"]);
    expect(listed.definitions, "NO_PARTIAL_INVENTORY").toBeUndefined();
    expect(result.stderr.toString()).toContain("brain mcp lists 0 of 2 module tools");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the project's server is asked under the session's own environment", () => {
  const root = moduleBrain();
  try {
    const bin = join(root, "node_modules/.bin/brain");
    writeFileSync(
      bin,
      `if (process.argv[2] === "mcp") require("node:fs").writeFileSync("asked", String(process.env.ENABLE_TOOL_SEARCH));
${readFileSync(bin, "utf8")}`,
    );
    const env = { ...process.env, ENABLE_TOOL_SEARCH: "true" };
    const result = Bun.spawnSync([process.execPath, ENTRY, VERSION], {
      cwd: root,
      env,
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(readFileSync(join(root, "asked"), "utf8"), "SERVER_SEES_THE_SESSIONS_SETTING").toBe(
      "true",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
