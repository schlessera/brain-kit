/**
 * The capture card through the real app (#5703): a hosted turn calls
 * `request_secret`, the owner's browser answers the `secret_request` frame
 * over the capture route, and the value reaches the host store. It is then in
 * no frame, no file under the brain or the server's state (the UI database
 * with its WAL, Activity, the turn journal), and no log line; only the sealed
 * store holds it, and not in clear.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { expect, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { RequestSecretPayload } from "@schlessera/brain-ui-sdk/tool-contracts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { createApp } from "../src/app.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createPrincipal } from "../src/db/principals.js";
import { createRecordingObservability } from "../src/observability/index.js";
import type { WSContext } from "../src/ws/clients.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { testServerConfig } from "./helpers/test-config.js";

const ROOT = resolve(import.meta.dir, "../../..");
const SESSION = "sess-ithaca-secret";
const COOKIE_SECRET = "odysseus-secret-cookie-secret-0123456789";
const KEY = "odysseus-secrets-key-0123456789abcdefghij";
// Made at run time: the fixture brain links node_modules, which hold this file's own source.
const SENTINEL = `odysseus-sentinel-capture-app-${crypto.randomUUID()}`;

/** Every file under `dir` whose raw bytes hold `text`. */
function filesHolding(dir: string, text: string): string[] {
  const found: string[] = [];
  const needle = Buffer.from(text);
  const walk = (path: string) => {
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isDirectory()) {
      for (const name of readdirSync(path)) walk(join(path, name));
      return;
    }
    if (info.isFile() && readFileSync(path).includes(needle)) found.push(path);
  };
  walk(dir);
  return found;
}

test("a value entered on the capture card in a hosted turn is in no frame, file, transcript, Activity, journal or log", async () => {
  // Under the repository's own tmp directory, outside every temp area, so the store's home passes its checks.
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-secret-capture-app-")));
  const brain = join(root, "brain"),
    state = join(root, "state"),
    home = join(root, "secrets-home");
  mkdirSync(state);
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  await createFixtureBrain(ROOT, brain);
  const names = ["BRAIN_UI_SECRETS_HOME", "BRAIN_UI_SECRETS_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.BRAIN_UI_SECRETS_HOME = home;
  process.env.BRAIN_UI_SECRETS_KEY = KEY;
  let finished = false,
    result: RequestSecretPayload | undefined,
    scriptError: unknown;
  const backend = makeFakeBackend({
    id: "claude",
    startTurn: async ({ bridge }) => {
      await bridge.inputSafety!.ready("claude", 1);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      try {
        result = await bridge.requestSecret!({
          name: "ITHACA_HARBOUR",
          purpose: "The harbour-schedule skill reads tomorrow's berths.",
          origins: ["https://api.ithaca.invalid"],
          placement: "bearer",
        });
        // What the model would see, carried into the transcript as the turn's answer.
        bridge.emit({ type: "text_delta", text: JSON.stringify(result) } as never);
      } catch (error) {
        scriptError = error;
        throw error;
      } finally {
        bridge.emit({
          type: "result",
          sessionId: SESSION,
          outcome: "success",
          durationMs: 1,
          numTurns: 1,
          isError: false,
        });
        finished = true;
      }
    },
  });
  const native = createNativeJournalFixture(brain, state),
    broker = native.serve();
  const observability = createRecordingObservability();
  const app = await createApp({
    config: testServerConfig(
      { brain, db: join(state, "ui.db") },
      {
        BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: await Bun.password.hash("the bow only Odysseus can string"),
        COOKIE_SECRET,
      },
    ),
    registry: createStaticBackendRegistry([backend], backend.id),
    observability,
  });
  const sent: string[] = [];
  try {
    const principal = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Odysseus device",
        ttlSeconds: 60,
      }),
    );
    const cookie = (
      await generateSignedCookie("brain_ui_session", principal.id, COOKIE_SECRET)
    ).split(";")[0]!;
    const handlers = createWsHandlers(app.wsHost, principal),
      ws = {
        send: (text: string) => {
          sent.push(text);
        },
        close() {},
        readyState: 1,
      } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    handlers.onMessage(
      {
        data: JSON.stringify({
          type: "client_hello",
          protocolRev: 5,
          capabilities: { secretCapture: true },
        }),
      } as MessageEvent,
      ws,
    );
    handlers.onMessage(
      {
        data: JSON.stringify({
          type: "chat_message",
          text: "Wire the harbour-schedule skill",
          requestId: "secret-request",
        }),
      } as MessageEvent,
      ws,
    );
    const until = Date.now() + watchdogMs(45_000),
      answered = new Set<string>();
    while (!finished || app.isTurnActive()) {
      if (Date.now() > until) throw new Error(`turn did not finish: ${sent.join("\n")}`);
      // The owner's browser answers each card it is shown, over HTTP, as the client does.
      for (const frame of sent.map((text) => JSON.parse(text) as Record<string, unknown>)) {
        if (frame.type !== "secret_request" || answered.has(String(frame.requestId))) continue;
        answered.add(String(frame.requestId));
        const response = await app.fetch(
          new Request(`http://localhost/api${frame.submitPath}?turnId=${frame.turnId}`, {
            method: "POST",
            headers: {
              cookie,
              origin: "http://localhost",
              host: "localhost",
              "content-type": "application/json",
            },
            body: JSON.stringify({ value: SENTINEL }),
          }),
        );
        expect(response.status, await response.clone().text()).toBe(200);
      }
      await Bun.sleep(10);
    }
    if (scriptError) throw scriptError;
    // Controls: the card was shown and answered, the turn got its result, and the store holds the value.
    expect(answered.size, "CAPTURE_CARD_ANSWERED").toBe(1);
    expect(result).toEqual({ name: "ITHACA_HARBOUR", stored: true });
    expect(
      (await app.wsHost.secretRelay?.store.relaySecret("ITHACA_HARBOUR"))?.value,
      "CAPTURE_STORED_THE_VALUE",
    ).toBe(SENTINEL);
    // The turn left Activity rows in the database the sweep reads.
    const activity = app.db.query("SELECT COUNT(*) AS n FROM activity_turn_lifecycles").get() as {
      n: number;
    };
    expect(activity.n, "ACTIVITY_SCAN_CONTROL").toBeGreaterThan(0);
    // The sweep: every frame, every file under the brain, the state directory (UI database, WAL,
    // Activity, journal) and the sealed store's home, and every log line.
    expect(sent.join("\n"), "CAPTURE_SENTINEL_IN_NO_FRAME").not.toContain(SENTINEL);
    expect(filesHolding(root, SENTINEL), "CAPTURE_SENTINEL_IN_NO_FILE").toEqual([]);
    const logs = JSON.stringify(observability.logs.find({}));
    expect(logs.length, "LOG_SCAN_CONTROL").toBeGreaterThan(0);
    expect(logs, "CAPTURE_SENTINEL_IN_NO_LOG").not.toContain(SENTINEL);
  } finally {
    await app.close();
    broker.close();
    await native.close();
    for (const name of names)
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    rmSync(root, { recursive: true, force: true });
  }
});
