/**
 * Which SQLite library the server loads, and what it says about it (#2776).
 * Bun ignores `setCustomSQLite` on Linux, so a preload stands in for macOS: it
 * replaces the static method before the server's modules load.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  sqliteRequestLine,
  sqliteStartupLine,
  sqliteStatus,
} from "../src/session-evidence/capability.js";

const SOURCE = "2022-12-28 14:03:47 df5c253c";
const BOOTSTRAP = resolve(import.meta.dir, "../src/db/sqlite-bootstrap.ts");
const LIBRARY = "/opt/ithaca/libsqlite3.dylib";
let directory: string;
beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "odysseus-sqlite-"));
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** Runs the bootstrap in a process of its own and returns what it recorded. */
function bootstrap(name: string, library: string | undefined, method: string) {
  const preload = join(directory, `${name}-preload.ts`);
  const entry = join(directory, `${name}.ts`);
  writeFileSync(
    preload,
    `import { Database } from "bun:sqlite";\nglobalThis.asked = [];\nDatabase.setCustomSQLite = (path) => { globalThis.asked.push(path); ${method} };\n`,
  );
  writeFileSync(
    entry,
    `import { sqliteLibraryRequest } from ${JSON.stringify(BOOTSTRAP)};\nconsole.log(JSON.stringify({ request: sqliteLibraryRequest, asked: globalThis.asked }));\n`,
  );
  const { BRAIN_SQLITE_LIBRARY: _, ...env } = process.env;
  const run = Bun.spawnSync([process.execPath, "--preload", preload, entry], {
    cwd: directory,
    env: library === undefined ? env : { ...env, BRAIN_SQLITE_LIBRARY: library },
  });
  expect({ code: run.exitCode, stderr: run.stderr.toString() }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(run.stdout.toString());
}

test("the bootstrap asks for the configured library, and for none without one", () => {
  expect(bootstrap("set", LIBRARY, "return true;")).toEqual({
    request: { path: LIBRARY, error: null },
    asked: [LIBRARY],
  });
  for (const [name, library] of [
    ["unset", undefined],
    ["empty", ""],
  ] as const)
    expect(bootstrap(name, library, "return true;")).toEqual({
      request: { path: null, error: null },
      asked: [],
    });
});

test("a library Bun refuses, as it does once a database is open, is recorded and does not stop startup", () => {
  const { request } = bootstrap("late", LIBRARY, 'throw new Error("SQLite already loaded");');
  expect(request).toEqual({ path: LIBRARY, error: "SQLite already loaded" });
  const line = sqliteRequestLine(request);
  expect(line).toContain("was not loaded (SQLite already loaded)");
  expect(line).toContain("@schlessera/brain-ui-server/sqlite-bootstrap");
  expect(sqliteRequestLine({ path: LIBRARY, error: null })).toBeNull();
});

test("status and the startup line report what the connection answered", () => {
  const old = {
    version: "3.40.1",
    sourceId: SOURCE,
    octetLength: "unsupported",
    reason: "sqlite-version",
    retry: false,
  } as const;
  expect(sqliteStatus(old, Date.UTC(2026, 6, 12, 9))).toEqual({
    version: "3.40.1",
    sourceId: SOURCE,
    octetLength: "unsupported",
    checkedAt: "2026-07-12T09:00:00.000Z",
  });
  expect(sqliteStartupLine(old)).toBe(
    `session export: SQLite 3.40.1 (${SOURCE}) — octet_length unsupported; session export will refuse.`,
  );
  expect(
    sqliteStartupLine({
      version: null,
      sourceId: null,
      octetLength: "unknown",
      reason: "probe-error",
      retry: true,
    }),
  ).toBe(
    "session export: SQLite version unknown — octet_length could not be checked; session export will refuse until it can.",
  );
});
