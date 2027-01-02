/**
 * How much work a statement does, not only how it is planned (#4897, #4665): a
 * SEARCH can still walk every entry behind its index.
 *
 * Bun's driver reports no statement counters, so a copy of the database is
 * opened with the platform's own SQLite, read-only unless the statements write,
 * and each statement read back with `sqlite3_stmt_status(SQLITE_STMTSTATUS_VM_STEP)`.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The SQLite VM instructions each statement takes over a copy of `db`, and the
 * rows it returns. With `writes`, the copy is opened for writing and each
 * statement is rolled back, so all of them meet the database as given.
 */
export function vmSteps(
  db: Database,
  statements: ReadonlyArray<{ sql: string; params: readonly unknown[] }>,
  { writes = false }: { writes?: boolean } = {},
): Array<{ steps: number; rows: number }> {
  const sqlite = dlopen(process.platform === "darwin" ? "libsqlite3.dylib" : "libsqlite3.so.0", {
    sqlite3_open_v2: {
      args: [FFIType.cstring, FFIType.ptr, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
    sqlite3_exec: {
      args: [FFIType.ptr, FFIType.cstring, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    sqlite3_prepare_v2: {
      args: [FFIType.ptr, FFIType.cstring, FFIType.i32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    sqlite3_bind_int64: { args: [FFIType.ptr, FFIType.i32, FFIType.i64], returns: FFIType.i32 },
    sqlite3_bind_text: {
      args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.ptr],
      returns: FFIType.i32,
    },
    sqlite3_step: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_stmt_status: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    sqlite3_finalize: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_close: { args: [FFIType.ptr], returns: FFIType.i32 },
  }).symbols;
  const dir = mkdtempSync(join(tmpdir(), "vm-steps-")),
    file = join(dir, "copy.db");
  const text = (value: string) => Buffer.from(`${value}\0`);
  const handle = new BigUint64Array(1),
    statement = new BigUint64Array(1);
  try {
    // A WAL image cannot be opened read-only without its log; mark the copy as a plain one.
    const image = db.serialize();
    image[18] = image[19] = 1;
    writeFileSync(file, image);
    expect(
      sqlite.sqlite3_open_v2(
        text(file),
        ptr(handle),
        writes ? 2 /* SQLITE_OPEN_READWRITE */ : 1 /* SQLITE_OPEN_READONLY */,
        null,
      ),
    ).toBe(0);
    const connection = Number(handle[0]) as never;
    const transaction = (sql: "BEGIN" | "ROLLBACK") => {
      if (writes) expect(sqlite.sqlite3_exec(connection, text(sql), null, null, null), sql).toBe(0);
    };
    try {
      return statements.map(({ sql, params }) => {
        transaction("BEGIN");
        expect(sqlite.sqlite3_prepare_v2(connection, text(sql), -1, ptr(statement), null)).toBe(0);
        const compiled = Number(statement[0]) as never;
        // Kept until the statement is finalized: SQLite reads the bytes in place.
        const bound: Buffer[] = [];
        try {
          params.forEach((value, at) => {
            // An unbound parameter is NULL.
            if (value === null || value === undefined) return;
            if (typeof value === "string") {
              const bytes = text(value);
              bound.push(bytes);
              expect(
                sqlite.sqlite3_bind_text(compiled, at + 1, ptr(bytes), bytes.length - 1, null),
              ).toBe(0);
            } else
              expect(
                sqlite.sqlite3_bind_int64(compiled, at + 1, BigInt(value as number | boolean)),
              ).toBe(0);
          });
          let rows = 0,
            code: number;
          while ((code = sqlite.sqlite3_step(compiled)) === 100 /* SQLITE_ROW */) rows++;
          expect(code).toBe(101 /* SQLITE_DONE */);
          return {
            steps: sqlite.sqlite3_stmt_status(compiled, 4 /* SQLITE_STMTSTATUS_VM_STEP */, 0),
            rows,
          };
        } finally {
          sqlite.sqlite3_finalize(compiled);
          bound.length = 0;
          transaction("ROLLBACK");
        }
      });
    } finally {
      sqlite.sqlite3_close(connection);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
