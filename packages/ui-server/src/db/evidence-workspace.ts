import type { Database } from "bun:sqlite";
import { closeSync, constants, openSync } from "node:fs";
import { openSqlite } from "./open.js";

const PAGE = 4096;
const GRANT = 1024 * 1024;
/** Pages one short-key insert may add at the worst: a split at every level, with room to spare. */
const HEADROOM_PAGES = 64;
const CHECK_EVERY = 16;

/** The disk one job may use, granted from the store's reservation before it is written. */
export interface EvidenceWorkspace {
  readonly path: string;
  /** Charges `bytes` more to the job. False: the store has no room, and nothing was charged. */
  grant(bytes: number): boolean;
}

/** Raised when the workspace needs a page the store cannot grant. */
export class WorkspaceFull extends Error {
  constructor() {
    super("session evidence workspace is full");
    this.name = "WorkspaceFull";
  }
}

/**
 * Keeps one SQLite schema of a job's workspace file inside what was granted.
 * Growth is granted before the write that needs it, and `max_page_count` makes
 * SQLite itself refuse a page beyond the grant. With `journal_mode=OFF` a
 * statement that failed for space could not be undone, so none may start
 * without its room.
 */
class Growth {
  private granted = 0;
  constructor(
    private readonly db: Database,
    private readonly schema: "main" | "job",
    private readonly workspace: EvidenceWorkspace,
    grantedBefore = 0,
  ) {
    this.granted = grantedBefore;
    if (grantedBefore > 0) this.limit();
  }

  private limit(): void {
    this.db.query(`PRAGMA ${this.schema}.max_page_count = ${this.granted / PAGE}`).get();
  }

  get bytes(): number {
    return this.granted;
  }

  ensure(bytes: number): void {
    const { page_count: pages } = this.db.query(`PRAGMA ${this.schema}.page_count`).get() as {
      // The Activity connection returns integers as bigint.
      page_count: number | bigint;
    };
    const needed = (Number(pages) + HEADROOM_PAGES) * PAGE + bytes;
    if (needed <= this.granted) return;
    const more = Math.ceil((needed - this.granted) / GRANT) * GRANT;
    if (!this.workspace.grant(more)) throw new WorkspaceFull();
    this.granted += more;
    this.limit();
  }
}

/** What the lookup knows about one tool call. The order is the order of caution. */
const CALL_CLASS = { safe: 0, "config-path": 1, "unverifiable-call": 2 } as const;
type CallClass = keyof typeof CALL_CLASS;
const CLASS_NAMES = Object.keys(CALL_CLASS) as CallClass[];

/**
 * The per-job exclusion lookup (N7): a 128-bit digest of each tool call's id
 * and whether its result may be exported. It lives on disk, so it has no call
 * count of its own to run out of. A digest collision keeps the more cautious
 * class. The file is created at the first call and holds no source text.
 */
export class CallLookup {
  private db: Database | undefined;
  private growth: Growth | undefined;
  private writes = 0;
  keys = 0;

  constructor(private readonly workspace: EvidenceWorkspace) {}

  record(key: Uint8Array, value: CallClass): void {
    const db = this.open();
    if (this.writes++ % CHECK_EVERY === 0) this.growth!.ensure(0);
    this.keys++;
    db.query(
      "INSERT INTO calls VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET c = max(c, excluded.c)",
    ).run(key, CALL_CLASS[value]);
  }

  /** Undefined: no such call was recorded before this. */
  find(key: Uint8Array): CallClass | undefined {
    const row = this.db?.query("SELECT c FROM calls WHERE k = ?").get(key) as {
      c: number;
    } | null;
    return row ? CLASS_NAMES[row.c] : undefined;
  }

  get grantedBytes(): number {
    return this.growth?.bytes ?? 0;
  }

  /** Leaves a whole database behind: the paging cursor goes into the same file. */
  finish(): void {
    try {
      this.db?.exec("COMMIT");
    } finally {
      this.close();
    }
  }

  /**
   * Lets go of the file. A job that failed keeps nothing of it, and SQLite may
   * already have ended the transaction itself, as it does on a full disk.
   */
  close(): void {
    this.db?.close();
    this.db = undefined;
  }

  private open(): Database {
    if (this.db) return this.db;
    createFile(this.workspace.path);
    const db = openSqlite(this.workspace.path, { readwrite: true });
    this.db = db;
    configure(db, "main");
    db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA temp_store = MEMORY");
    this.growth = new Growth(db, "main", this.workspace);
    db.exec("BEGIN");
    this.growth.ensure(0);
    db.exec("CREATE TABLE calls(k BLOB PRIMARY KEY, c INTEGER NOT NULL) WITHOUT ROWID");
    return db;
  }
}

/** The file is private to the server before SQLite opens it, and never someone else's link. */
function createFile(path: string): void {
  closeSync(openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600));
}

function configure(db: Database, schema: "main" | "job"): void {
  db.exec(`PRAGMA ${schema}.page_size = ${PAGE}`);
  db.exec(`PRAGMA ${schema}.journal_mode = OFF`);
  db.exec(`PRAGMA ${schema}.synchronous = OFF`);
  db.exec(`PRAGMA ${schema}.cache_size = -2048`);
}

/** Attaches the workspace to the Activity connection as `job`, for the paging cursor. */
export function attachWorkspace(
  db: Database,
  workspace: EvidenceWorkspace,
  grantedBefore: number,
): { ensure(bytes: number): void; readonly bytes: number } {
  createFile(workspace.path);
  db.query("ATTACH DATABASE ? AS job").run(workspace.path);
  configure(db, "job");
  const growth = new Growth(db, "job", workspace, grantedBefore);
  growth.ensure(0);
  db.exec("CREATE TABLE job.cursor(k TEXT PRIMARY KEY, t, s) WITHOUT ROWID");
  return growth;
}
