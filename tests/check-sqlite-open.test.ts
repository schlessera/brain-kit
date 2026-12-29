/**
 * The SQLite open gate (scripts/checks/check-sqlite-open.ts, #5262): ui-server names
 * `bun:sqlite`'s `Database` as a value only under packages/ui-server/src/db/,
 * so nothing else can construct, alias, subclass or call a factory of it.
 */

import { describe, expect, test } from "bun:test";
import { resolve } from "path";
import { check, scanTree } from "../scripts/checks/check-sqlite-open";

const ROOT = resolve(import.meta.dir, "..");
const FILE = "packages/ui-server/src/inbox/harbour.ts";
const run = (text: string, file = FILE) => check(new Map([[file, text]]));

describe("the refused shapes", () => {
  test("every way to bind the class as a value outside src/db/ is refused with its line", () => {
    for (const binding of [
      'import { Database } from "bun:sqlite";',
      'import { Database as Sqlite } from "bun:sqlite";',
      'import { default as Sqlite } from "bun:sqlite";',
      'import Database from "bun:sqlite";',
      'import Sqlite, { constants } from "bun:sqlite";',
      'import * as sqlite from "bun:sqlite";',
      'import sqlite = require("bun:sqlite");',
      'const { Database } = require("bun:sqlite");',
      'const { Database } = await import("bun:sqlite");',
      'export { Database } from "bun:sqlite";',
      'const { Database } = createRequire(import.meta.url)("bun:sqlite");',
      'const load = createRequire(import.meta.url); const { Database } = load("bun:sqlite");',
      'const { Database } = import.meta.require("bun:sqlite");',
      'const { Database } = process.getBuiltinModule("bun:sqlite");',
      'const { Database } = globalThis.require("bun:sqlite");',
    ]) {
      const text = `// The harbour's ledger.\n${binding}\nexport const open = (path: string) => path;\n`;
      expect({ binding, findings: run(text).map((f) => ({ file: f.file, line: f.line })) }).toEqual(
        { binding, findings: [{ file: FILE, line: 2 }] },
      );
    }
    expect(run('import { Database } from "bun:sqlite";\n')[0]!.message).toContain(
      "packages/ui-server/src/db/",
    );
  });
});

describe("what the gate leaves alone", () => {
  test("src/db/ itself, type-only bindings, other values of the module and other classes", () => {
    expect(
      run(
        'import { Database } from "bun:sqlite";\nexport const open = (path: string) => new Database(path);\n',
        "packages/ui-server/src/db/open.ts",
      ),
    ).toEqual([]);
    for (const text of [
      'import type { Database } from "bun:sqlite";\nexport type Handle = Database;\n',
      'import { type Database, constants } from "bun:sqlite";\nexport const flag = constants.SQLITE_OPEN_READONLY;\nexport type Handle = Database;\n',
      'import { constants as sqlite } from "bun:sqlite";\nexport const flag = sqlite.SQLITE_FCNTL_PERSIST_WAL;\n',
      'export type Handle = import("bun:sqlite").Database;\n',
      'export type { Database } from "bun:sqlite";\n',
      'import { Database } from "./ledger";\nexport const ledger = new Database();\n',
      '// new Database("bun:sqlite")\nexport const note = "import(\\"bun:sqlite\\")";\n',
    ])
      expect({ text, findings: run(text) }).toEqual({ text, findings: [] });
  });
});

describe("one module chooses the SQLite library (#2776)", () => {
  const BOOTSTRAP = "packages/ui-server/src/db/sqlite-bootstrap.ts";
  const CALL =
    'import { Database } from "bun:sqlite";\nDatabase.setCustomSQLite("/opt/lib.dylib");\n';

  test("naming setCustomSQLite is refused in every package but the bootstrap", () => {
    for (const file of [
      "packages/core/src/index/open.ts",
      "packages/ui-server/src/db/open.ts",
      "packages/ui-backend-pi/src/backend.ts",
    ])
      expect({ file, lines: run(CALL, file).map((f) => f.line) }).toEqual({ file, lines: [2] });
    expect(run('export const f = (d: Record<string, any>) => d["setCustomSQLite"];\n').length).toBe(
      1,
    );
    expect(run(CALL, BOOTSTRAP)).toEqual([]);
    expect(run("// Database.setCustomSQLite\nexport const a = 1;\n")).toEqual([]);
  });

  test("app.ts must import the bootstrap before anything that could open a database", () => {
    const app = "packages/ui-server/src/app.ts";
    const first = 'import { sqliteLibraryRequest } from "./db/sqlite-bootstrap.js";\n';
    const opens = 'import { createUiDb } from "./db/client.js";\n';
    expect(run(first + opens, app)).toEqual([]);
    expect(run(opens + first, app).map((f) => [f.line, f.message])).toEqual([
      [2, expect.stringContaining("before anything else")],
    ]);
    expect(
      run(opens, app).map((f) => f.line),
      "an app without it",
    ).toEqual([1]);
  });

  test("so must every other file that loads the bootstrap, by any of its names", () => {
    const opens = 'import { ledger } from "./ledger.js";\n';
    for (const load of [
      'import "@schlessera/brain-ui-server/sqlite-bootstrap";\n',
      'import "../../../src/db/sqlite-bootstrap.js";\n',
      'import { sqliteLibraryRequest } from "./sqlite-bootstrap.ts";\n',
      'export { sqliteLibraryRequest } from "./sqlite-bootstrap";\n',
    ]) {
      expect({ load, lines: run(load + opens).map((f) => f.line) }).toEqual({ load, lines: [] });
      expect({ load, lines: run(opens + load).map((f) => f.line) }).toEqual({ load, lines: [2] });
    }
    for (const harmless of [
      'import type { SqliteLibraryRequest } from "./sqlite-bootstrap.js";\n',
      'export const note = "./sqlite-bootstrap.js";\n',
      'import "./not-sqlite-bootstrap-at-all.js";\n',
    ])
      expect({ harmless, found: run(opens + harmless) }).toEqual({ harmless, found: [] });
  });
});

test("the tree passes: every ui-server connection opens under src/db/", () => {
  expect(scanTree(ROOT)).toEqual([]);
});
