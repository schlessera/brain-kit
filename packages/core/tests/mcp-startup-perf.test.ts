/**
 * Regression guards for MCP startup latency and warm schema opens (#6199):
 * - `openDatabase()` skips DDL/BEGIN IMMEDIATE when `schema_version >= SCHEMA_VERSION`.
 * - Importing `mcp-server.ts` does not eagerly load heavy tool implementation modules
 *   or `sqlite-vec`; `sqlite-vec` loads lazily on the first vector/context call.
 * - `registerModuleTools()` overlaps independent active module tool loaders while
 *   preserving deterministic config and declaration order.
 */
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { watchdogMs } from "../../../scripts/test-deadlines";
import { openDatabase, SCHEMA_VERSION } from "../src/lib/db";
import { registerModuleTools } from "../src/lib/module-mcp-tools";
import type { LoadedModule } from "../src/lib/module-types";
import { buildTaxonomy } from "../src/lib/taxonomy";
import { cleanup, keylessEnv, makeTempBrain } from "./cli-harness";

const temps: string[] = [];
afterEach(() => {
  while (temps.length) {
    const dir = temps.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "odysseus-mcp-startup-"));
  temps.push(dir);
  return dir;
}

test("openDatabase skips write-lock migration on an already-current schema (#6199)", () => {
  const dbPath = join(tempDir(), "brain.db");
  const initial = openDatabase(dbPath);
  const version = (
    initial.prepare("SELECT value FROM index_metadata WHERE key = 'schema_version'").get() as {
      value: string;
    }
  ).value;
  expect(Number(version)).toBe(SCHEMA_VERSION);
  initial.close();

  // Hold a SQLite write lock on connection 1. A warm openDatabase() that runs
  // DDL or BEGIN IMMEDIATE blocks for busy_timeout and fails with SQLITE_BUSY;
  // the schema-version fast path reads from the WAL snapshot and returns cleanly.
  const locker = new Database(dbPath);
  locker.run("BEGIN IMMEDIATE");
  let second: Database | undefined;
  try {
    second = openDatabase(dbPath);
    const seen = (
      second.prepare("SELECT value FROM index_metadata WHERE key = 'schema_version'").get() as {
        value: string;
      }
    ).value;
    expect(Number(seen)).toBe(SCHEMA_VERSION);
  } finally {
    second?.close();
    locker.run("ROLLBACK");
    locker.close();
  }
});

test("importing mcp-server avoids heavy deferred runtime modules and sqlite-vec (#6199)", () => {
  const root = makeTempBrain();
  try {
    const entry = resolve(import.meta.dir, "../src/mcp-server.ts");
    const probe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `await import(${JSON.stringify(entry)});
         console.log(JSON.stringify(Object.keys(require.cache)));`,
      ],
      { cwd: root, env: keylessEnv(root), stdout: "pipe", stderr: "pipe" },
    );
    expect(probe.exitCode, probe.stderr.toString()).toBe(0);
    const loaded: string[] = JSON.parse(probe.stdout.toString().trim());
    const deferred = [
      "/lib/apify/standalone.ts",
      "/lib/ops/read.ts",
      "/lib/ops/read-many.ts",
      "/lib/ops/write.ts",
      "/lib/ops/compute.ts",
      "/lib/context-assembler.ts",
      "/lib/link-walk.ts",
      "/lib/indexer/run.ts",
      "/sqlite-vec/",
    ];
    expect(
      loaded.filter((path) => deferred.some((suffix) => path.includes(suffix))),
      "MCP_SERVER_DEFERRED_IMPORTS",
    ).toEqual([]);
  } finally {
    cleanup(root);
  }
});

test("startMcpServer does not eagerly load sqlite-vec before a vector/context call (#6199)", () => {
  const root = makeTempBrain();
  try {
    const entry = resolve(import.meta.dir, "../src/mcp-server.ts");
    const contextMod = resolve(import.meta.dir, "../src/lib/context.ts");
    const probe = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { initContext } from ${JSON.stringify(contextMod)};
         import { startMcpServer } from ${JSON.stringify(entry)};
         const brain = await initContext({ root: ${JSON.stringify(root)} });
         const server = await startMcpServer(brain);
         const hasSqliteVec = Object.keys(require.cache).some((p) => p.includes("/sqlite-vec/"));
         await server.close();
         console.log(JSON.stringify({ hasSqliteVec }));
         process.exit(0);`,
      ],
      { cwd: root, env: keylessEnv(root), stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    expect(probe.exitCode, probe.stderr.toString()).toBe(0);
    const lines = probe.stdout.toString().trim().split("\n");
    expect(JSON.parse(lines.at(-1)!)).toEqual({ hasSqliteVec: false });
  } finally {
    cleanup(root);
  }
});

test("registerModuleTools loads independent modules concurrently in deterministic order (#6199)", async () => {
  const server = new McpServer({ name: "odysseus-test", version: "0.0.0" });
  const registered: string[] = [];
  const origRegister = server.registerTool.bind(server);
  server.registerTool = ((name: string, ...rest: unknown[]) => {
    registered.push(name);
    return (origRegister as (...args: unknown[]) => unknown)(name, ...rest);
  }) as typeof server.registerTool;

  let secondStarted!: () => void;
  const secondGate = new Promise<void>((resolveGate) => {
    secondStarted = resolveGate;
  });

  const makeTool = () => ({
    description: "Odysseus test tool",
    inputSchema: z.strictObject({}),
    outputSchema: z.strictObject({ ok: z.boolean() }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: async () => ({ ok: true }),
  });

  const modules: LoadedModule[] = [
    {
      key: "./modules/ithaca",
      dir: "/tmp/ithaca",
      config: {},
      configInput: {},
      state: "active",
      declaration: { name: "ithaca", setup: () => ({}) },
      manifest: {
        name: "ithaca",
        tools: {
          first: async () => {
            // Serial loading cannot start the second loader while this one waits.
            let watchdog: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                secondGate,
                new Promise<never>((_, reject) => {
                  watchdog = setTimeout(
                    () => reject(new Error("serial module load detected")),
                    watchdogMs(5_000),
                  );
                }),
              ]);
            } finally {
              clearTimeout(watchdog);
            }
            return makeTool();
          },
        },
      },
    },
    {
      key: "./modules/ogygia",
      dir: "/tmp/ogygia",
      config: {},
      configInput: {},
      state: "active",
      declaration: { name: "ogygia", setup: () => ({}) },
      manifest: {
        name: "ogygia",
        tools: {
          second: async () => {
            secondStarted();
            return makeTool();
          },
        },
      },
    },
  ];

  const owners = new Map<string, string | null>();
  const warnings = await registerModuleTools(server, modules, "/tmp", buildTaxonomy({}), owners);
  expect(warnings).toEqual([]);
  expect(registered).toEqual(["ithaca_first", "ogygia_second"]);
});
