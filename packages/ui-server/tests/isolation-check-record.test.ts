/** Which isolation checks leave a durable, correctly dated cause for the owner (#4495). */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createActivityRuntime } from "../src/activity/runtime.js";
import { createUiDb } from "../src/db/client.js";
import { createPrincipal } from "../src/db/principals.js";
import { getSetting } from "../src/db/settings.js";
import { createSettingsWrites } from "../src/db/settings-writes.js";
import { runSession } from "../src/ws/run-session.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createFixtureApp } from "./helpers/native-app-fixture.js";
import { testAuthorization } from "./helpers/principal.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { testServerConfig } from "./helpers/test-config.js";

const log = { emit() {}, enabled: () => false } as never;
const KEY = "operationalState.lastFailure";
const unverified = (detail = "I/O error on Ogygia") => ({
  reason: "private_state_unverified",
  detail: `OperationalStateAliasVerificationUnavailable: ${detail}`,
});

/** An Activity runtime whose durable writes a test counts, or refuses. */
function recorder(db: ReturnType<typeof createUiDb>, options: { fail?: () => boolean } = {}) {
  const settings = createSettingsWrites(db);
  const writes: number[] = [];
  const activity = createActivityRuntime(db, {
    log,
    settingsWrites: {
      ...settings,
      setSetting: (key: string, value: unknown) => {
        if (key === KEY) writes.push((value as { at: number }).at);
        return options.fail?.()
          ? Promise.reject(new Error("disk full on Ogygia"))
          : settings.setSetting(key, value as never);
      },
    } as never,
  });
  return {
    writes,
    check: activity.runtime.recordIsolationCheck,
    at: () => activity.runtime.snapshot().operationalStateLastFailure?.at,
    close: () => activity.close(),
  };
}

test("a failure that returns after a recovery or a restart is dated again; one that persists is written once", async () => {
  const db = createUiDb(":memory:");
  const first = recorder(db);
  try {
    first.check(unverified("/proc/self/fd/7/log changed"), 1_000);
    first.check(unverified("/proc/self/fd/9/log changed"), 2_000);
    expect(first.at(), "A_PERSISTING_FAILURE_KEEPS_ITS_START").toBe(1_000);
    first.check(undefined, 3_000);
    expect(first.at(), "RECOVERY_KEEPS_THE_LAST_FAILURE").toBe(1_000);
    first.check(unverified("/proc/self/fd/7/log changed"), 4_000);
    expect(first.at(), "A_RECURRENCE_IS_DATED_AGAIN").toBe(4_000);
    // A confirmed exposure is a completed check too.
    first.check({ reason: "private_state_in_brain", detail: "alias" }, 5_000);
    first.check(unverified("/proc/self/fd/7/log changed"), 6_000);
    first.check(unverified("another cause"), 7_000);
  } finally {
    await first.close();
  }
  expect(first.writes, "ONE_WRITE_PER_FAILURE_NOT_PER_CHECK").toEqual([1_000, 4_000, 6_000, 7_000]);
  const second = recorder(db);
  try {
    expect(second.at(), "THE_RECORD_SURVIVES_A_RESTART").toBe(7_000);
    second.check(undefined, 8_000);
    second.check(unverified("another cause"), 9_000);
    expect(second.at(), "A_RECURRENCE_AFTER_A_RESTART_IS_DATED_AGAIN").toBe(9_000);
  } finally {
    await second.close();
    db.close();
  }
});

test("a refused diagnostic write is retried by the next check", async () => {
  const db = createUiDb(":memory:");
  let fail = true;
  const runtime = recorder(db, { fail: () => fail });
  try {
    expect(() => runtime.check(unverified(), 1_000), "A_FAILED_WRITE_NEVER_THROWS").not.toThrow();
    // The refusal settles in microtasks; the timer queue runs after all of them.
    await new Promise((settled) => setImmediate(settled));
    fail = false;
    runtime.check(unverified(), 2_000);
  } finally {
    await runtime.close();
  }
  expect(runtime.writes, "THE_NEXT_CHECK_RETRIES").toEqual([1_000, 2_000]);
  expect(getSetting<{ at: number } | null>(db, KEY, null)?.at).toBe(2_000);
  db.close();
});

test("a turn refused at admission leaves its cause in the status, whether or not the write succeeds", async () => {
  const root = mkdtempSync("/var/tmp/odysseus-isolation-record-"),
    brain = join(root, "brain"),
    token = join(root, "poke-token");
  let app: Awaited<ReturnType<typeof createFixtureApp>> | undefined;
  try {
    await createFixtureBrain(resolve(import.meta.dir, "../../.."), brain);
    const config = testServerConfig({ brain, db: join(root, "ui.db") });
    let calls = 0;
    const backend = makeFakeBackend({
      id: "offline",
      startTurn: async ({ bridge }) => {
        calls++;
        bridge.emit({ type: "session_info", sessionId: "sess-ithaca", isNew: true });
        bridge.emit({
          type: "result",
          sessionId: "sess-ithaca",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
      },
    });
    app = await createFixtureApp({
      config: { ...config, inbox: { ...config.inbox, pokeTokenFile: token } } as typeof config,
      registry: createStaticBackendRegistry([backend], backend.id),
    });
    const server = app;
    const principal = seedServingDb(server.db, (seeding) =>
      createPrincipal(seeding, { authMethod: "password", label: "Odysseus", ttlSeconds: 60 }),
    );
    const frames: { type: string; message?: string }[] = [];
    server.wsHost.clients.add(
      { send: (text: string) => frames.push(JSON.parse(String(text))) } as never,
      principal.id,
    );
    const turn = async () => {
      frames.length = 0;
      await runSession(server.wsHost, {
        authorization: testAuthorization(principal.id),
        text: "Inspect Ithaca",
        attachments: [],
      });
      return frames.find((frame) => frame.type === "error")?.message;
    };
    // Read without a status request, which would run a check of its own.
    const recorded = () => getSetting<{ at: number; detail: string } | null>(server.db, KEY, null);
    // No number of attempts resolves a link to itself.
    const breakState = () => {
      rmSync(token, { force: true });
      symlinkSync(token, token);
    };

    expect(await turn(), "A_VERIFIED_HOST_ADMITS").toBeUndefined();
    expect(recorded(), "NOTHING_FAILED_YET").toBeNull();
    breakState();
    expect(await turn(), "ADMISSION_REFUSES_BY_NAME").toContain("private_state_unverified");
    const status = (await (
      await server.fetch(new Request("http://localhost/api/status"))
    ).json()) as {
      runtime?: { operationalStateLastFailure?: { at: number; detail: string } };
    };
    const first = recorded();
    expect(first?.detail ?? "nothing recorded", "THE_ADMISSION_FAILURE_IS_DURABLE").toContain(
      "OperationalStateAliasVerificationUnavailable",
    );
    expect(
      status.runtime?.operationalStateLastFailure,
      "THE_STATUS_SHOWS_THE_ADMISSION_FAILURE",
    ).toMatchObject(first!);

    rmSync(token);
    expect(await turn(), "THE_NEXT_TURN_IS_ADMITTED").toBeUndefined();
    // The same failure again, on a host that can no longer write its diagnostic.
    seedServingDb(server.db, (seeding) =>
      seeding.exec(
        `CREATE TRIGGER ogygia BEFORE UPDATE ON settings WHEN NEW.key='${KEY}' BEGIN SELECT RAISE(ABORT,'disk full on Ogygia'); END`,
      ),
    );
    breakState();
    const refused = await turn();
    expect(refused, "THE_TURN_KEEPS_ITS_OWN_CAUSE").toContain("private_state_unverified");
    expect(refused, "THE_WRITE_ERROR_STAYS_OUT").not.toContain("Ogygia");
    expect(recorded(), "THE_REFUSED_WRITE_CHANGED_NOTHING").toEqual(first);
    expect(calls, "ONLY_ADMITTED_TURNS_RAN").toBe(2);
  } finally {
    await app?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
