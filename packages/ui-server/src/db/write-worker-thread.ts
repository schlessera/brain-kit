/**
 * The write worker's thread (#2814): one write connection, opened at
 * `synchronous=FULL`, running registered procedures one at a time in the
 * order their calls arrived. Nothing here decides what is written.
 *
 * On clean close — zero unfinalized `db.prepare()` statements, no open
 * transaction, no dirty/error state, and `db.close(true)` succeeding — the
 * thread reports `{ reusable: true }` so the parent may keep it in a small
 * bounded idle pool with its module graph already loaded. Any leaked statement,
 * open transaction, close failure or unexpected error reports `{ reusable: false }`
 * and the parent immediately terminates the thread and waits for exit (#4369).
 */
import { Database, type Statement } from "bun:sqlite";

import { encodeError, type WriteModule, type WriteProcedures } from "./write-worker.js";
import { installFullSyncGuard, type FullSyncGuard } from "./write-worker-guard.js";

declare const self: Worker;

let db: Database | undefined;
let guard: FullSyncGuard | undefined;
let dirty = false;
let trackStatements = false;
const preparedStatements = new Set<WeakRef<Statement>>();
const channels = new Map<number, WriteProcedures | { failed: unknown }>();

function isStatementFinalized(statement: Statement): boolean {
  return (statement as Statement & { isFinalized?: boolean }).isFinalized === true;
}

function hasUnfinalizedStatements(): boolean {
  for (const ref of preparedStatements) {
    const statement = ref.deref();
    if (!statement || isStatementFinalized(statement)) {
      preparedStatements.delete(ref);
      continue;
    }
    return true;
  }
  return false;
}

function open(
  path: string,
  attach: { schema: string; path: string }[],
  poolable: boolean,
): Database {
  if (dirty || db) throw new Error("The SQLite write worker is not clean for reuse.");
  trackStatements = poolable;
  preparedStatements.clear();
  channels.clear();
  const connection = new Database(path, { readwrite: true, create: false });
  try {
    connection.exec("PRAGMA busy_timeout = 5000");
    for (const database of attach) {
      if (!/^[a-z_][a-z0-9_]*$/.test(database.schema) || ["main", "temp"].includes(database.schema))
        throw new Error("Invalid attached schema name.");
      connection.query(`ATTACH DATABASE ? AS "${database.schema}"`).run(database.path);
    }
    const schemas = ["main", ...attach.map((database) => database.schema)];
    for (const schema of schemas) {
      connection.exec(`PRAGMA "${schema}".journal_mode = WAL`);
      connection.exec(`PRAGMA "${schema}".synchronous = FULL`);
    }
    connection.exec("PRAGMA foreign_keys = ON");
    guard = installFullSyncGuard(connection, schemas);
    // Only test-pooled workers (`withSqliteWriterPoolForTest`) need statement
    // lifetime tracking so any leaked unfinalized statement forces termination
    // instead of reuse (#4369). Production writers always terminate on close()
    // and never accumulate per-call prepare WeakRefs.
    if (trackStatements) {
      const guardedPrepare = connection.prepare.bind(connection);
      connection.prepare = ((...args: Parameters<Database["prepare"]>) => {
        const statement = Reflect.apply(guardedPrepare, connection, args);
        const ref = new WeakRef(statement);
        preparedStatements.add(ref);
        const rawFinalize = statement.finalize;
        if (typeof rawFinalize === "function") {
          statement.finalize = function (this: Statement, ...finalizeArgs: unknown[]) {
            preparedStatements.delete(ref);
            return Reflect.apply(rawFinalize, this, finalizeArgs);
          } as Statement["finalize"];
        }
        return statement;
      }) as Database["prepare"];
    }
  } catch (error) {
    dirty = true;
    guard = undefined;
    try {
      connection.close();
    } catch {
      /* Parent terminates the thread on dirty close. */
    }
    throw error;
  }
  return connection;
}

type PrefetchedModule = Promise<
  { ok: true; value: Record<string, unknown> } | { ok: false; error: unknown }
>;

async function handle(
  message: {
    id: number;
    kind: string;
    [key: string]: unknown;
  },
  prefetched?: PrefetchedModule,
): Promise<unknown> {
  switch (message.kind) {
    case "open":
      db = open(
        message.path as string,
        (message.attach as { schema: string; path: string }[] | undefined) ?? [],
        message.poolable === true,
      );
      return undefined;
    case "register": {
      try {
        if (!db) throw new Error("The SQLite write worker has no open database.");
        let loaded: Record<string, unknown>;
        if (prefetched) {
          const outcome = await prefetched;
          if (!outcome.ok) throw outcome.error;
          loaded = outcome.value;
        } else {
          loaded = (await import(message.module as string)) as Record<string, unknown>;
        }
        const module = loaded as {
          default?: WriteModule<unknown>;
        } & Partial<WriteModule<unknown>>;
        const setup = module.setup ?? module.default?.setup;
        if (typeof setup !== "function")
          throw new Error("A write procedure module must export setup().");
        const connection = db;
        channels.set(message.channel as number, setup(connection, message.options));
      } catch (error) {
        dirty = true;
        channels.set(message.channel as number, { failed: error });
        throw error;
      }
      return undefined;
    }
    case "call": {
      const procedures = channels.get(message.channel as number);
      if (!procedures) throw new Error("Unknown write channel.");
      if ("failed" in procedures) throw procedures.failed;
      const name = message.name as string,
        procedure = (procedures as WriteProcedures)[name];
      if (typeof procedure !== "function" || name === "close")
        throw new Error(`Unknown write procedure ${name}.`);
      let value: unknown, failure: { error: unknown } | undefined;
      try {
        value = (procedure as (...args: unknown[]) => unknown)(...(message.args as unknown[]));
      } catch (error) {
        failure = { error };
      }
      // An autocommit statement has no transaction wrapper to check; a
      // procedure that lowered the level fails and the next call is FULL again.
      try {
        guard?.assertFull();
      } catch (error) {
        dirty = true;
        if (!db!.inTransaction) guard?.restoreFull();
        throw error;
      }
      if (failure) {
        if (db!.inTransaction) dirty = true;
        throw failure.error;
      }
      if (value instanceof Promise) {
        dirty = true;
        throw new Error(`Write procedure ${name} must complete synchronously.`);
      }
      if (db!.inTransaction) {
        dirty = true;
        throw new Error(`Write procedure ${name} left a transaction open.`);
      }
      return value;
    }
    case "release": {
      const procedures = channels.get(message.channel as number);
      channels.delete(message.channel as number);
      if (procedures && !("failed" in procedures)) {
        try {
          procedures.close?.();
        } catch (error) {
          dirty = true;
          throw error;
        }
      }
      return undefined;
    }
    case "idle":
      return undefined;
    case "close": {
      let closeError = false;
      for (const procedures of channels.values())
        if (!("failed" in procedures)) {
          try {
            procedures.close?.();
          } catch {
            closeError = true;
          }
        }
      channels.clear();
      const connection = db;
      const clean =
        trackStatements &&
        Boolean(connection) &&
        !dirty &&
        !closeError &&
        !connection!.inTransaction &&
        !hasUnfinalizedStatements();
      let reusable = false;
      if (clean && connection) {
        try {
          connection.close(true);
          reusable = true;
        } catch {
          reusable = false;
        }
      } else if (connection) {
        try {
          connection.close();
        } catch {
          /* Parent terminates the thread to release any surviving handle (#4369). */
        }
      }
      db = undefined;
      guard = undefined;
      trackStatements = false;
      preparedStatements.clear();
      if (!reusable) dirty = true;
      return { reusable };
    }
    default:
      dirty = true;
      throw new Error(`Unknown write worker message ${message.kind}.`);
  }
}

// One message at a time, in arrival order; a registration's module load may
// overlap with earlier registrations while its `setup()` and every later call
// still execute strictly in arrival order.
let queue: Promise<void> = Promise.resolve();
self.onmessage = (event: MessageEvent<{ id: number; kind: string; module?: unknown }>) => {
  const message = event.data;
  const prefetched: PrefetchedModule | undefined =
    message.kind === "register" && typeof message.module === "string"
      ? import(message.module).then(
          (value) => ({ ok: true as const, value: value as Record<string, unknown> }),
          (error) => ({ ok: false as const, error }),
        )
      : undefined;
  queue = queue.then(async () => {
    try {
      postMessage({ id: message.id, ok: true, value: await handle(message, prefetched) });
    } catch (error) {
      postMessage({ id: message.id, ok: false, error: encodeError(error) });
    }
  });
};
