import { spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../../../core/tests/git-fixture";
import { createFixtureMaintenanceHost } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { journalDatabasePath } from "../../src/db/journal-database.js";
import { createTurnJournal, type TurnJournalOptions } from "../../src/brain/turn-journal.js";
import { createNativeJournalFixture } from "./native-journal-fixture.js";
import { createTestUiDb as createUiDb, openTestSqliteWriter } from "./seed-ui-db.js";

/** A Git checkout outside any brain, with one commit. */
export function codeCheckout(format = "sha1") {
  const root = mkdtempSync("/var/tmp/odysseus-code-receipt-"),
    checkout = join(root, "checkout");
  mkdirSync(checkout);
  git(checkout, "init", "--object-format=" + format, "-q", "-b", "main");
  writeFileSync(join(checkout, "chart.md"), "Ithaca\n");
  writeFileSync(join(checkout, "lost.md"), "Troy\n");
  writeFileSync(join(checkout, ".gitignore"), "build/\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "Set sail");
  return { root, checkout, close: () => rmSync(root, { recursive: true, force: true }) };
}
/** A UI database whose journal file was created elsewhere, with `pageSize` bytes to a page. */
export function openUiDb(dbPath: string, pageSize?: number) {
  if (pageSize !== undefined) {
    const file = new Database(journalDatabasePath(dbPath));
    file.exec(
      `PRAGMA page_size=${pageSize}; PRAGMA auto_vacuum=INCREMENTAL; CREATE TABLE voyage(day); DROP TABLE voyage`,
    );
    file.close();
  }
  return createUiDb(dbPath);
}
/** A brain whose `workspaces/argo` is that checkout, with a journal and a fixture worker launch. */
export function inBrainCodeJournal(capBytes?: number, pageSize?: number) {
  const f = codeCheckout(),
    brain = join(f.root, "brain"),
    dbPath = join(f.root, "ui.db");
  mkdirSync(join(brain, "workspaces"), { recursive: true });
  const checkout = join(brain, "workspaces", "argo");
  renameSync(f.checkout, checkout);
  const native = createNativeJournalFixture(brain, f.root),
    maintenance = createFixtureMaintenanceHost(brain),
    db = openUiDb(dbPath, pageSize);
  db.query(
    "INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('ithaca','Voyage',0,0)",
  ).run();
  /** Opens the journal, as a host start does. Close the one before it first. */
  const open = (options: Partial<TurnJournalOptions> = {}) =>
    createTurnJournal(db, {
      nativeManager: native.manager,
      brainPath: brain,
      dbPath,
      objectsRoot: join(f.root, "objects"),
      codeChanges: { maintenance },
      ...options,
    });
  const journal = open(capBytes === undefined ? {} : { capBytes });
  return {
    ...f,
    brain,
    dbPath,
    checkout,
    native,
    maintenance,
    db,
    journal,
    open,
    async close() {
      await journal.close();
      maintenance.cleanup();
      await native.close();
      db.close();
      f.close();
    },
  };
}
/** A turn that may write in workspaces, so its checkouts are captured. */
export const codeMetadata = {
  sessionId: "ithaca",
  actor: "interactive" as const,
  profile: "governed" as const,
  model: null,
  policyHash: null,
  workspaceReadOnly: false,
  workspacesWritable: true,
};

/** A write worker whose calls `refuse` may turn away, and the modules it opened a channel for. */
export function refusingWriter(
  f: { db: Database; dbPath: string },
  refuse: (name: string, statements: { sql: string }[], module: string) => Error | undefined,
) {
  const writer = openTestSqliteWriter(f.db, {
    attach: [{ schema: "journal", path: journalDatabasePath(f.dbPath) }],
  });
  const channel = writer.channel.bind(writer),
    opened: string[] = [];
  const spy = spyOn(writer, "channel").mockImplementation((module, options, revive) => {
    opened.push(module.url);
    const real = channel(module, options, revive);
    return {
      ...real,
      call(name, ...args) {
        const refusal = refuse(
          String(name),
          name === "statements" ? (args[0] as { sql: string }[]) : [],
          module.url,
        );
        return refusal ? Promise.reject(refusal) : real.call(name, ...args);
      },
    };
  });
  return {
    writer,
    opened,
    async close() {
      spy.mockRestore();
      await writer.close();
    },
  };
}
