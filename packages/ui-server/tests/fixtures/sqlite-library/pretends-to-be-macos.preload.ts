/**
 * Stands in for Bun on macOS, for the tests of the proof itself. Bun ignores
 * `setCustomSQLite` on Linux, so here a "library" is a JSON file with a
 * version, and the version, the source id and the missing `octet_length` are
 * answered in its name. Everything else is the real server on the real SQLite.
 * What it shows is that the proof tells right from wrong, not that macOS is right.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

type Library = { version: string; sourceId: string };
const SYSTEM = JSON.parse(process.env.SQLITE_START_SYSTEM!) as Library;
let asked: Library | undefined, loaded: Library | undefined;

Database.setCustomSQLite = (path) => {
  if (loaded) throw new Error("SQLite already loaded");
  asked = JSON.parse(readFileSync(path, "utf8")) as Library;
  return true;
};
const real = Database.prototype.query;
Database.prototype.query = function (this: Database, sql: string) {
  const library = (loaded ??= asked ?? SYSTEM);
  const [major, minor] = library.version.split(".").map(Number);
  if (sql.includes("octet_length(") && major === 3 && minor! < 43)
    throw new Error("no such function: octet_length");
  return Reflect.apply(
    real,
    this,
    sql.includes("sqlite_version()")
      ? [
          sql
            .replace("sqlite_version()", `'${library.version}'`)
            .replace("sqlite_source_id()", `'${library.sourceId}'`),
        ]
      : [sql],
  );
} as typeof real;
