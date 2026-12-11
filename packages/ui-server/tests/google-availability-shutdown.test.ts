/**
 * The Google availability record through a hosted app's shutdown (#5612
 * items 80 and 83): the app stops while a change the database refused is
 * still queued and a retry of it is still with the writer. The record writes
 * through the app's own governance writer and write worker; the refusal comes
 * from the database below them. The disposal closes the record before the
 * writer and the database, so the write that settles during the shutdown is
 * kept, nothing is tried after the close, and the host log names what was
 * never kept.
 */
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApp } from "../src/app.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import * as availabilityRecord from "../src/google/availability-record.js";
import * as writeWorker from "../src/db/write-worker.js";
import type { GovernanceEventRow } from "../src/governance/events.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { until } from "../../../tests/helpers/until";

const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";
/** The database refuses every availability row while this trigger exists: a refusal below the app's writer. */
const BAR = "odysseus_suitors_bar_the_hall";

test("a hosted app stopped with a refused Google availability write still queued closes the record before its writer and database, keeps the write that settles meanwhile, tries nothing after, and WARNs what it never kept (#5612 items 80 and 83)", async () => {
  // Under the repository's own tmp directory, outside every temp area: the home check judges the home's mode alone.
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-availability-shutdown-")));
  const brain = join(root, "brain"),
    state = join(root, "state"),
    path = join(state, "ui.sqlite"),
    home = join(root, "google-home");
  const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  /** One statement on the app's database through a connection of the test's own. */
  const onDisk = (sql: string) => {
    const side = new Database(path);
    try {
      side.exec("PRAGMA busy_timeout = 5000");
      side.exec(sql);
    } finally {
      side.close();
    }
  };
  // What closes, in order: the record, the app's write worker and its database.
  const order: string[] = [];
  // Each availability row the governance writer hands its write worker, why the worker refused one, and one
  // retry held there on request.
  const handed: unknown[] = [];
  const refusals: string[] = [];
  const hold: { armed: boolean; release?: () => void } = { armed: false };
  let closedAfter: number | undefined;
  const observability = createRecordingObservability();
  const warnings = () =>
    observability.logs
      .find({ severity: "WARN" })
      .map((log) => String(log.body))
      .filter((line) => line.includes("Google availability"));
  const REFUSED = "Google availability (home_mode) could not be kept as a governance event (";
  // Taken inside the `try` whose `finally` gives them back, so a failure while taking one gives back the rest.
  let native: ReturnType<typeof createNativeAppFixture> | undefined;
  let writers: { mockRestore(): void } | undefined;
  let factory: { mockRestore(): void } | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    // The database's directory holds host state: the home is beside it, never in it.
    mkdirSync(brain);
    mkdirSync(state);
    mkdirSync(home, { mode: 0o700 });
    // A home a worker could read through: the check refuses it.
    chmodSync(home, 0o755);
    native = createNativeAppFixture(brain);
    process.env.BRAIN_UI_GOOGLE_HOME = home;
    process.env.BRAIN_UI_GOOGLE_TOKEN_KEY = KEY;
    const openWriter = writeWorker.openSqliteWriter;
    writers = spyOn(writeWorker, "openSqliteWriter").mockImplementation((db, options) => {
      const writer = openWriter(db, options);
      if (db.filename !== path) return writer;
      const close = writer.close.bind(writer),
        channel = writer.channel.bind(writer);
      writer.close = () => {
        order.push("writer");
        return close();
      };
      writer.channel = ((...args: Parameters<typeof channel>) => {
        const opened = channel(...args);
        const call = opened.call;
        opened.call = ((name: string, ...rest: unknown[]) => {
          const row = rest[0] as GovernanceEventRow | undefined;
          if (name !== "record" || row?.kind !== "google_availability")
            return (call as (name: string, ...rest: unknown[]) => Promise<unknown>)(name, ...rest);
          handed.push(JSON.parse(row.payload));
          const forward = () =>
            (call as (name: string, ...rest: unknown[]) => Promise<unknown>)(name, ...rest).catch(
              (error: unknown) => {
                refusals.push(error instanceof Error ? error.message : String(error));
                throw error;
              },
            );
          if (!hold.armed) return forward();
          hold.armed = false;
          return new Promise((resolve, reject) => {
            hold.release = () => {
              hold.release = undefined;
              forward().then(resolve, reject);
            };
          });
        }) as typeof call;
        return opened;
      }) as typeof writer.channel;
      return writer;
    });
    // The app's own record, its writer and database as the app wires them; only its retries are quick.
    const create = availabilityRecord.createGoogleAvailabilityRecord;
    factory = spyOn(availabilityRecord, "createGoogleAvailabilityRecord").mockImplementation(
      (options) => {
        const record = create({ ...options, retryMs: 5 });
        const closeDb = options.db.close.bind(options.db);
        options.db.close = (...args: Parameters<typeof closeDb>) => {
          order.push("db");
          return closeDb(...args);
        };
        return {
          observe: (change) => record.observe(change),
          close() {
            record.close();
            order.push("record");
            closedAfter = handed.length;
            // The held retry reaches the write worker only now, while the app is stopping.
            hold.release?.();
          },
        };
      },
    );
    app = await createApp({
      config: { ...testServerConfig({ brain, db: path }), nativeBrain: native.nativeBrain },
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
      observability,
    });
    onDisk(
      `CREATE TRIGGER ${BAR} BEFORE INSERT ON governance_events WHEN NEW.kind = 'google_availability' ` +
        "BEGIN SELECT RAISE(ABORT, 'the suitors bar the hall'); END",
    );
    const reason = async () => (await app!.wsHost.google!.status()).reason;
    expect(await reason(), "HOME_REFUSED_CONTROL").toBe("home_mode");
    await until(() => warnings().length > 0, "the database's refusal").catch(() => {});
    expect(
      { warnings: warnings(), refusals: [...new Set(refusals)] },
      "THE_DATABASE_REFUSES_THE_WRITE",
    ).toEqual({
      warnings: [expect.stringContaining(REFUSED)],
      refusals: ["the suitors bar the hall"],
    });
    // SQLite's refusal keeps its class across the write worker (#5612 item 89).
    expect(warnings()[0], "THE_REFUSAL_WARN_NAMES_THE_SQLITE_CLASS").toContain(
      `${REFUSED}SQLiteError); the host log above still records it`,
    );
    // The next retry stays with the writer; the database would take it now.
    hold.armed = true;
    await until(() => hold.release !== undefined, "a retry held at the writer").catch(() => {});
    expect(hold.release, "A_RETRY_HELD_AT_THE_WRITER_CONTROL").toBeFunction();
    onDisk(`DROP TRIGGER ${BAR}`);
    chmodSync(home, 0o700);
    // No token file: Google stays unavailable, for a reason the home check does not give.
    expect(await reason(), "HOME_REPAIRED_CONTROL").toBe("token_missing");
    await app.close();
    expect(order, "THE_RECORD_CLOSES_BEFORE_THE_WRITER_AND_THE_DATABASE").toEqual([
      "record",
      "writer",
      "db",
    ]);
    // Many retry periods later, nothing more was handed to the writer.
    await Bun.sleep(300);
    expect(handed.length, "NOTHING_TRIED_AFTER_THE_CLOSE").toBe(closedAfter!);
    expect(
      new Set(handed.map((payload) => JSON.stringify(payload))),
      "ONLY_THE_REFUSED_HEAD_TRIED",
    ).toEqual(
      new Set([JSON.stringify({ state: "unavailable", reason: "home_mode", previous: null })]),
    );
    const disk = new Database(path, { readonly: true });
    try {
      expect(
        disk
          .query(
            "SELECT payload FROM governance_events WHERE kind = 'google_availability' ORDER BY id",
          )
          .all()
          .map((row) => JSON.parse((row as { payload: string }).payload)),
        "THE_WRITE_SETTLING_IN_THE_SHUTDOWN_KEPT",
      ).toEqual([{ state: "unavailable", reason: "home_mode", previous: null }]);
    } finally {
      disk.close();
    }
    // The refusal once, then the stop naming both changes and the write that was still settling.
    expect(warnings(), "THE_STOP_WARNS_WHAT_IT_NEVER_KEPT").toEqual([
      expect.stringContaining(REFUSED),
      expect.stringContaining(
        "2 Google availability changes were not kept as governance events when the record stopped (home_mode, token_missing); " +
          "the first was being written and may still be kept",
      ),
    ]);
  } finally {
    // Nested, so a step that throws (a rejecting native close) never skips the ones after it.
    try {
      try {
        hold.release?.();
        factory?.mockRestore();
        writers?.mockRestore();
        await app?.close().catch(() => {});
      } finally {
        await native?.close();
      }
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
});
