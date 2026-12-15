/**
 * Write-worker `synchronous=FULL` guard (#6206): inspects SQL entering the
 * worker's write connection so clean transactions skip redundant
 * `PRAGMA database_list` and `PRAGMA "<schema>".synchronous` round-trips while
 * any `PRAGMA`, `ATTACH`, or `DETACH` statement (including cached/prepared
 * statements) triggers immediate re-verification before commit and after call.
 */
import type { Database } from "bun:sqlite";

const FULL = 2;
const PRAGMA_RE = /\bpragma\b/i;
const ATTACH_RE = /\b(?:attach|detach)\b/i;

export interface FullSyncGuard {
  assertFull(force?: boolean): void;
  restoreFull(): void;
}

export function installFullSyncGuard(
  connection: Database,
  initialSchemas: readonly string[] = ["main"],
): FullSyncGuard {
  let schemas = [...initialSchemas];
  let schemasDirty = true;
  let syncDirty = true;
  const wrappedStmts = new WeakSet<object>();
  const cleanSql = new Set<string>();

  const rawExec = connection.exec.bind(connection);
  const rawRun = connection.run.bind(connection);
  const rawQuery = connection.query.bind(connection);
  const rawPrepare = connection.prepare.bind(connection);

  const markSql = (sql: string): { pragma: boolean; attach: boolean } => {
    const pragma = PRAGMA_RE.test(sql);
    const attach = ATTACH_RE.test(sql);
    if (pragma) syncDirty = true;
    if (attach) {
      schemasDirty = true;
      syncDirty = true;
    }
    return { pragma, attach };
  };

  const inspectSql = (sql: string) => {
    if (cleanSql.has(sql)) return { pragma: false, attach: false };
    const flags = markSql(sql);
    if (!flags.pragma && !flags.attach && cleanSql.size < 4096) cleanSql.add(sql);
    return flags;
  };

  const wrapSensitiveStatement = <T extends object>(
    stmt: T,
    pragma: boolean,
    attach: boolean,
  ): T => {
    if ((!pragma && !attach) || wrappedStmts.has(stmt)) return stmt;
    wrappedStmts.add(stmt);
    const markDirty = () => {
      if (pragma) syncDirty = true;
      if (attach) {
        schemasDirty = true;
        syncDirty = true;
      }
    };
    const wrapIterator = (iter: unknown) => {
      if (!iter || typeof iter !== "object") return iter;
      const source = iter as Iterator<unknown> & Partial<Iterable<unknown>>;
      return {
        next(...args: [] | [unknown]) {
          markDirty();
          return source.next(...args);
        },
        ...(typeof source.return === "function"
          ? {
              return(value?: unknown) {
                markDirty();
                return source.return!(value);
              },
            }
          : {}),
        ...(typeof source.throw === "function"
          ? {
              throw(error?: unknown) {
                markDirty();
                return source.throw!(error);
              },
            }
          : {}),
        [Symbol.iterator]() {
          return this;
        },
      };
    };
    const record = stmt as Record<PropertyKey, unknown>;
    for (const method of [
      "run",
      "get",
      "all",
      "values",
      "raw",
      "iterate",
      Symbol.iterator,
    ] as const) {
      const orig = record[method];
      if (typeof orig !== "function") continue;
      const lazy = method === "iterate" || method === Symbol.iterator;
      record[method] = function (this: unknown, ...args: unknown[]) {
        markDirty();
        const result = (orig as (...a: unknown[]) => unknown).apply(this, args);
        return lazy ? wrapIterator(result) : result;
      };
    }
    return stmt;
  };

  connection.exec = ((sql: string) => {
    inspectSql(sql);
    return rawExec(sql);
  }) as Database["exec"];

  connection.run = ((sql: string, ...params: unknown[]) => {
    inspectSql(sql);
    return (rawRun as (s: string, ...p: unknown[]) => unknown)(sql, ...params);
  }) as Database["run"];

  connection.query = ((sql: string) => {
    const flags = inspectSql(sql);
    const stmt = rawQuery(sql);
    return wrapSensitiveStatement(stmt, flags.pragma, flags.attach);
  }) as Database["query"];

  connection.prepare = ((sql: string, ...params: unknown[]) => {
    const flags = inspectSql(sql);
    const stmt = (rawPrepare as (s: string, ...p: unknown[]) => object)(sql, ...params);
    return wrapSensitiveStatement(stmt, flags.pragma, flags.attach);
  }) as Database["prepare"];

  const assertFull = (force = false) => {
    if (!force && !schemasDirty && !syncDirty) return;
    if (force || schemasDirty) {
      schemas = (rawQuery("PRAGMA database_list").all() as { name: string }[])
        .map((row) => row.name)
        .filter((name) => name !== "temp");
      schemasDirty = false;
    }
    for (const schema of schemas) {
      const level = (rawQuery(`PRAGMA "${schema}".synchronous`).get() as { synchronous: number })
        .synchronous;
      if (level !== FULL) {
        syncDirty = true;
        throw new Error(
          `SQLITE_WRITE_BELOW_FULL: a write-worker commit would run at synchronous=${level} in ${schema}.`,
        );
      }
    }
    syncDirty = false;
  };

  const restoreFull = () => {
    schemas = (rawQuery("PRAGMA database_list").all() as { name: string }[])
      .map((row) => row.name)
      .filter((name) => name !== "temp");
    schemasDirty = false;
    for (const schema of schemas) rawExec(`PRAGMA "${schema}".synchronous = FULL`);
    assertFull(true);
  };

  assertFull(true);
  const transaction = connection.transaction.bind(connection);
  connection.transaction = ((run: (...args: unknown[]) => unknown) =>
    transaction(function (this: unknown, ...args: unknown[]) {
      const value = run.apply(this, args);
      assertFull();
      return value;
    })) as Database["transaction"];

  return { assertFull, restoreFull };
}
