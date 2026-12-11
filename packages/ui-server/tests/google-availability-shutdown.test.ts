/**
 * The Google availability record through a hosted app's shutdown (#5612 item
 * 80): the app stops while a change the governance writer refused is still
 * queued. The disposal closes the record, nothing is tried after that, and
 * the host log names what was never kept.
 */
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createApp } from "../src/app.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import * as availabilityRecord from "../src/google/availability-record.js";
import { GovernanceEventError } from "../src/governance/events.js";
import { testServerConfig } from "./helpers/test-config.js";
import { createNativeAppFixture } from "./helpers/native-app-fixture.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { until } from "../../../tests/helpers/until";

const ROOT = resolve(import.meta.dir, "../../..");
const KEY = "penelope-weaves-by-day-unweaves-by-night-0123";

test("a hosted app stopped with a refused Google availability write still queued completes its disposal, tries nothing after it, and WARNs what it never kept (#5612 item 80)", async () => {
  // Under the repository's own tmp directory, outside every temp area: the home check judges the home's mode alone.
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-availability-shutdown-")));
  const brain = join(root, "brain"),
    state = join(root, "state"),
    path = join(state, "ui.sqlite"),
    home = join(root, "google-home");
  // The database's directory holds host state: the home is beside it, never in it.
  mkdirSync(brain);
  mkdirSync(state);
  mkdirSync(home, { mode: 0o700 });
  // A home a worker could read through: the check refuses it.
  chmodSync(home, 0o755);
  const native = createNativeAppFixture(brain);
  const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.BRAIN_UI_GOOGLE_HOME = home;
  process.env.BRAIN_UI_GOOGLE_TOKEN_KEY = KEY;
  // The app's record, its governance writer refusing every write, its retries quick.
  const attempts: unknown[] = [];
  let closedAfter: number | undefined;
  const create = availabilityRecord.createGoogleAvailabilityRecord;
  const factory = spyOn(availabilityRecord, "createGoogleAvailabilityRecord").mockImplementation(
    (options) => {
      const record = create({
        ...options,
        retryMs: 5,
        record: (event) => {
          attempts.push(event.payload);
          return Promise.reject(new GovernanceEventError("the writer refuses"));
        },
      });
      return {
        observe: (change) => record.observe(change),
        close() {
          record.close();
          closedAfter = attempts.length;
        },
      };
    },
  );
  const observability = createRecordingObservability();
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    app = await createApp({
      config: { ...testServerConfig({ brain, db: path }), nativeBrain: native.nativeBrain },
      registry: createStaticBackendRegistry([makeFakeBackend({ id: "fake" })]),
      observability,
    });
    const reason = async () => (await app!.wsHost.google!.status()).reason;
    expect(await reason(), "HOME_REFUSED_CONTROL").toBe("home_mode");
    chmodSync(home, 0o700);
    // No token file: Google stays unavailable, for a reason the home check does not give.
    expect(await reason(), "HOME_REPAIRED_CONTROL").toBe("token_missing");
    await until(() => attempts.length >= 2, "the refused change retried before the stop");
    await app.close();
    expect(closedAfter, "DISPOSAL_CLOSES_THE_RECORD").toBeNumber();
    // Many retry periods later, nothing more was handed to the writer.
    await Bun.sleep(300);
    expect(attempts.length, "NOTHING_TRIED_AFTER_THE_CLOSE").toBe(closedAfter!);
    expect(
      new Set(attempts.map((payload) => JSON.stringify(payload))),
      "ONLY_THE_REFUSED_HEAD_TRIED",
    ).toEqual(
      new Set([JSON.stringify({ state: "unavailable", reason: "home_mode", previous: null })]),
    );
    const disk = new Database(path, { readonly: true });
    try {
      expect(
        disk
          .query("SELECT COUNT(*) AS n FROM governance_events WHERE kind = 'google_availability'")
          .get(),
        "NOTHING_KEPT",
      ).toEqual({ n: 0 });
    } finally {
      disk.close();
    }
    const warnings = observability.logs.find({ severity: "WARN" }).map((log) => String(log.body));
    expect(
      warnings.filter((line) => line.includes("Google availability")),
      "THE_STOP_WARNS_WHAT_IT_NEVER_KEPT",
    ).toEqual([
      expect.stringContaining(
        "Google availability (home_mode) could not be kept as a governance event (GovernanceEventError)",
      ),
      expect.stringContaining(
        "2 Google availability changes were not kept as governance events when the record stopped (home_mode, token_missing)",
      ),
    ]);
  } finally {
    factory.mockRestore();
    await app?.close().catch(() => {});
    await native.close();
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
