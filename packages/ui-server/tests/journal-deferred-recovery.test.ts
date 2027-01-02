/** What storage refused at startup is settled while the host runs, and stays counted until then (#4437). */
import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createApp } from "../src/app.js";
import { JournalStorageUnavailable } from "../src/brain/journal-accounting.js";
import { JournalCapacityError } from "../src/brain/journal-objects.js";
import { SELF } from "../src/brain/writer-gate.js";
import { journalDatabasePath } from "../src/db/journal-database.js";
import { createSettingsWrites } from "../src/db/settings-writes.js";
import * as writeWorker from "../src/db/write-worker.js";
import { createRecordingObservability } from "../src/observability/index.js";
import {
  codeMetadata,
  inBrainCodeJournal,
  refusingWriter,
} from "./helpers/code-checkout-journal.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { createTestUiDb } from "./helpers/seed-ui-db.js";
import { testServerConfig } from "./helpers/test-config.js";

const GAUGE = "journal.recovery.deferred";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
/** Ends a turn, or settles a revert, that an ended process left. */
const settles = (statements: { sql: string }[]) =>
  statements.some((entry) => /SET state='(partial|unknown)'/.test(entry.sql));

/**
 * A closed journal with two turns and a revert of a process that is gone, and
 * one of each whose process runs. `refuse` decides what the next one's storage
 * turns away.
 */
async function interrupted(refuse: Parameters<typeof refusingWriter>[1]) {
  const f = inBrainCodeJournal();
  let journal = f.journal;
  for (const turn of ["aeaea", "ogygia", "scheria"]) {
    await journal.begin(turn, codeMetadata, () => {});
    await journal.finish(turn);
  }
  const interrupt = (turn: string, start: string) => ({
    sql: "UPDATE turn_journal_turns SET ended_at=NULL,state='recording',pid=?,pid_start=? WHERE turn_id=?",
    params: [SELF.pid, start, turn],
  });
  const revert = (id: string, start: string) => ({
    sql: "INSERT INTO turn_journal_code_reverts(id,principal_id,session_id,turn_id,checkout,state,pid,pid_start) VALUES (?,'odysseus','ithaca','scheria','workspaces/argo','applying',?,?)",
    params: [id, SELF.pid, start],
  });
  await journal.writeOperation([
    interrupt("aeaea", "retired-owner"),
    interrupt("ogygia", "retired-owner"),
    interrupt("scheria", SELF.start),
    revert("left", "retired-owner"),
    revert("running", SELF.start),
  ]);
  await journal.close();
  const { writer, opened, close } = refusingWriter(f, refuse);
  const observability = createRecordingObservability(),
    published: string[] = [];
  journal = f.open({
    writer,
    changed: (turn) => published.push(turn),
    log: observability.logger("journal"),
    meter: observability.meter("journal"),
  });
  cleanups.push(async () => {
    await journal.close();
    await close();
    f.maintenance.cleanup();
    await f.native.close();
    f.db.close();
    rmSync(f.root, { recursive: true, force: true });
  });
  return {
    ...f,
    journal,
    writer,
    opened,
    published,
    observability,
    lastFailure: () => journal.cleanupStatus().lastFailure as Record<string, unknown> | null,
    counts: () => ({
      turns: observability.metrics.value(GAUGE, { step: "interrupted_turn" }),
      reverts: observability.metrics.value(GAUGE, { step: "interrupted_code_revert" }),
    }),
    turn: (id: string) =>
      f.db
        .query("SELECT state,ended_at IS NOT NULL AS ended FROM turn_journal_turns WHERE turn_id=?")
        .get(id),
    reverts: () =>
      f.db.query("SELECT id,state FROM turn_journal_code_reverts ORDER BY id").all() as {
        id: string;
        state: string;
      }[],
  };
}
const RECORDING = { state: "recording", ended: 0 };
const ENDED = { state: "partial", ended: 1 };

for (const refusal of [
  new JournalCapacityError(),
  new JournalStorageUnavailable("Poseidon holds the harbour"),
])
  test(`records startup could not settle are settled while idle, without a restart: ${refusal.constructor.name}`, async () => {
    let refusing = true;
    const f = await interrupted((_name, statements) =>
      refusing && settles(statements) ? refusal : undefined,
    );
    await f.journal.ready;
    expect(f.counts(), "EVERY_UNSETTLED_RECORD_IS_COUNTED").toEqual({ turns: 2, reverts: 1 });
    expect(f.lastFailure(), "THE_FAULT_IS_DURABLE").toMatchObject({
      kind: "journal_recovery_deferred",
      errorClass: refusal.constructor.name,
      cause: refusal.message,
    });
    expect(
      f.opened.filter((url) => url.includes("settings-writes")),
      "ALL_DEFERRALS_SHARE_ONE_SETTINGS_CHANNEL",
    ).toHaveLength(1);

    const later = { kind: "checkpoint_release_retry", cause: "Aeolus let the winds out" };
    await createSettingsWrites(f.db, f.writer).setSetting("journal.cleanup.lastFailure", later);
    await f.journal.maintain();
    expect(f.counts(), "A_LATER_FAILURE_ERASES_NONE").toEqual({ turns: 2, reverts: 1 });
    expect(f.lastFailure(), "A_REPEATED_REFUSAL_REPLACES_NO_LATER_FAILURE").toEqual(later);

    refusing = false;
    await f.journal.maintain();
    for (const turn of ["aeaea", "ogygia"])
      expect(f.turn(turn), "THE_NEXT_IDLE_PASS_ENDS_THE_TURN").toEqual(ENDED);
    expect(f.reverts(), "ONLY_THE_LEFT_REVERT_IS_MARKED").toEqual([
      { id: "left", state: "unknown" },
      { id: "running", state: "applying" },
    ]);
    expect(f.turn("scheria"), "A_LIVE_PROCESS_KEEPS_ITS_TURN").toEqual(RECORDING);
    expect(f.published, "ITS_CLIENTS_HEAR_ABOUT_IT").toEqual(["aeaea", "ogygia"]);
    expect(f.counts(), "A_SETTLED_STEP_READS_ZERO").toEqual({ turns: 0, reverts: 0 });
    expect(f.lastFailure(), "RECOVERY_LEAVES_THE_HISTORICAL_FAILURE").toEqual(later);
  });

for (const newer of [false, true])
  test(`settings storage that refuses the notice stops neither boot nor recovery${newer ? ", and a newer failure stays the latest" : ""}`, async () => {
    let settingsRefuse = true,
      refusing = true;
    const f = await interrupted((_name, statements, module) =>
      module.includes("settings-writes") && settingsRefuse
        ? new Error("The lotus eaters kept the log")
        : refusing && settles(statements)
          ? new JournalCapacityError()
          : undefined,
    );
    await expect(f.journal.ready, "A_FAILED_NOTICE_NEVER_REFUSES_BOOT").resolves.toBeUndefined();
    expect(f.counts(), "THE_COUNT_NEEDS_NO_SETTINGS").toEqual({ turns: 2, reverts: 1 });
    expect(f.lastFailure(), "NOTHING_COULD_BE_RECORDED_YET").toBeNull();
    expect(
      f.observability.logs
        .records()
        .filter((log) => log.body?.toString().includes("notice could not be recorded")).length,
      "THE_LOG_NAMES_THE_FAILED_WRITE",
    ).toBe(3);

    settingsRefuse = false;
    const later = {
      kind: "checkpoint_release_retry",
      cause: "Aeolus let the winds out",
      at: Date.now() + 60_000,
    };
    if (newer)
      await createSettingsWrites(f.db, f.writer).setSetting("journal.cleanup.lastFailure", later);
    await f.journal.maintain();
    if (newer) expect(f.lastFailure(), "THE_NEWER_FAILURE_STAYS").toEqual(later);
    else
      expect(f.lastFailure(), "THE_NOTICE_IS_WRITTEN_ONCE_STORAGE_RETURNS").toMatchObject({
        kind: "journal_recovery_deferred",
        step: "interrupted_code_revert",
        callSite: "turn-journal.ready",
      });
    expect(f.counts()).toEqual({ turns: 2, reverts: 1 });

    // The settings storage fails again while the journal's own storage recovers.
    settingsRefuse = true;
    refusing = false;
    await f.journal.maintain();
    expect([f.turn("aeaea"), f.turn("ogygia")]).toEqual([ENDED, ENDED]);
    expect(f.counts(), "RECOVERY_NEEDS_NO_SETTINGS").toEqual({ turns: 0, reverts: 0 });
  });

test("a record a live process takes over after the refusal is left alone", async () => {
  let refusing = true;
  // Another process claims each row between the retry's read and its write.
  const f = await interrupted((_name, statements) => {
    if (!settles(statements)) return undefined;
    if (refusing) return new JournalCapacityError();
    const other = new Database(journalDatabasePath(f.dbPath));
    try {
      other.exec("PRAGMA busy_timeout=10000");
      // The journal's own accounting admits a write only while `writing` is set.
      other.transaction(() => {
        const writing = other.query("UPDATE turn_journal_allocation SET writing=? WHERE id=1");
        writing.run(1);
        other
          .query(
            statements.some((entry) => entry.sql.includes("turn_journal_code_reverts"))
              ? "UPDATE turn_journal_code_reverts SET pid_start=? WHERE id='left'"
              : "UPDATE turn_journal_turns SET pid_start=? WHERE turn_id='ogygia'",
          )
          .run(SELF.start);
        writing.run(0);
      })();
    } finally {
      other.close();
    }
    return undefined;
  });
  await f.journal.ready;
  refusing = false;
  await f.journal.maintain();
  expect(f.turn("aeaea"), "THE_PASS_REACHED_THE_ROWS").toEqual(ENDED);
  expect(f.turn("ogygia"), "THE_NEW_OWNER_KEEPS_ITS_TURN").toEqual(RECORDING);
  expect(
    f.reverts().map((row) => row.state),
    "THE_NEW_OWNER_KEEPS_ITS_REVERT",
  ).toEqual(["applying", "applying"]);
});

test("authenticated status counts what recovery left", async () => {
  const root = mkdtempSync(join(tmpdir(), "odysseus-deferred-status-")),
    brain = join(root, "brain"),
    dbPath = join(root, "ui.sqlite");
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(brain);
  const native = createNativeAppFixture(brain);
  cleanups.push(() => native.close());
  createTestUiDb(dbPath).close();
  const journalDb = new Database(journalDatabasePath(dbPath));
  journalDb
    .query(
      "INSERT INTO turn_journal_turns(turn_id,session_id,actor,profile,pid,pid_start,started_at,state) VALUES ('aeaea','ithaca','interactive','governed',?,'retired-owner',0,'recording')",
    )
    .run(SELF.pid);
  journalDb.close();
  const open = writeWorker.openSqliteWriter;
  const spy = spyOn(writeWorker, "openSqliteWriter").mockImplementation((...args) => {
    const writer = open(...args),
      channel = writer.channel.bind(writer);
    writer.channel = (module, options, revive) => {
      const real = channel(module, options, revive);
      return {
        ...real,
        call: (name, ...rest) =>
          String(name) === "statements" && settles(rest[0] as { sql: string }[])
            ? Promise.reject(new JournalCapacityError())
            : real.call(name, ...rest),
      };
    };
    return writer;
  });
  cleanups.push(() => spy.mockRestore());
  const app = await createApp({
    config: { ...testServerConfig({ brain, db: dbPath }), nativeBrain: native.nativeBrain },
    registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
    observability: createRecordingObservability(),
  });
  cleanups.push(() => app.close());
  const response = await app.fetch(new Request("http://localhost/api/status"));
  expect(response.status).toBe(200);
  const status = (await response.json()) as { metrics: { name: string }[]; journalCleanup: object };
  expect(
    status.metrics.filter((series) => series.name === GAUGE),
    "THE_OWNER_READS_THE_COUNT",
  ).toEqual([
    { name: GAUGE, kind: "gauge", value: 1, attributes: { step: "interrupted_turn" } },
  ] as never);
  expect(Object.keys(status.journalCleanup).sort(), "THE_CONTRACT_FIELDS_ARE_UNCHANGED").toEqual([
    "lastFailure",
    "retained",
  ]);
});
