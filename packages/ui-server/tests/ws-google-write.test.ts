import {
  createIthacaMcp,
  seedGoogleToken,
  GOOGLE_TEST_KEY,
  GOOGLE_WRITE_GRANT,
  googleTokenFetch,
  DRAFT,
  HALL,
  HALL_REPLY,
  SWINE,
  ithacaMail,
} from "./fixtures/google-host-fixture.js";
import { existsSync } from "node:fs";
import { generateSignedCookie } from "hono/cookie";
import { runCli } from "../../core/tests/cli-harness.js";
import { googleBrainId, openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { createHash } from "node:crypto";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { testPasswordHash } from "../../../tests/helpers/test-password";
/** Both first-party simulated backends through the real WebSocket bridge. No
 * executable Google transport, credentials, network or ambient Google homes. */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
import { withCachedOrdinaryHostProbe } from "./helpers/boot-probe-cache.js";
import { seedTestUiDb } from "./helpers/seed-ui-db.js";
import { requireTurnFreeSpace } from "./helpers/turn-free-space.js";
import { withSqliteWriterPoolForTest } from "../src/db/write-worker.js";
installFixtureNativeStartupViews();
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { handleGoogleTool, type BackendBridge } from "@schlessera/brain-ui-sdk/server";
import {
  googleTrainingRecipientKey,
  type GoogleToolCall,
  type GoogleToolResult,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { createApp } from "../src/app.js";
import { createUiDb } from "../src/db/client.js";
import { testServerConfig } from "./helpers/test-config.js";
import * as home from "../src/google/home.js";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { handleChatMessage } from "../src/ws/run-session.js";
import { createWsHandlers } from "../src/ws/connection.js";
import type { WSContext } from "../src/ws/clients.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createPrincipal } from "../src/db/principals.js";
import { queryGovernanceEvents } from "../src/governance/events.js";
import { createGoogleStateWrites } from "../src/google/state-writes.js";
import {
  GOOGLE_CARD,
  GOOGLE_MODIFY,
  googleModifyPrepared,
} from "./helpers/google-write-fixture.js";
import { prompt, type Step } from "../../common/tests/support/google-mcp.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import * as writeWorker from "../src/db/write-worker.js";
import { occurrence } from "../src/governance/occurrence.js";
import * as probe from "./fixtures/pending-safety-writer.js";

const SESSION = "sess-ithaca-google-write";
/**
 * The model provider each fake backend names for its turns, which the owner has confirmed does not train on
 * Google data (#5127's training gate, #5550's relay recipient), so a read here reaches the turn as before.
 */
const RECIPIENTS = {
  claude: {
    kind: "model",
    backend: "claude",
    origin: "https://api.anthropic.com",
    billing: "subscription",
    vendor: "anthropic",
  },
  pi: {
    kind: "model",
    backend: "pi",
    origin: "https://api.openai.com",
    billing: "api",
    vendor: "openai",
  },
} satisfies Record<"pi" | "claude", GoogleTrainingModelRecipient>;
const cleanups: Array<() => void | Promise<void>> = [];
/**
 * Runs every cleanup, newest first, even when one throws, then throws what failed (#5604 item 61): a spy registered
 * before a fixture is still restored when that fixture's cleanup fails, and never leaks into a later test.
 */
async function closeAll(steps: Array<() => void | Promise<void>>) {
  const errors: unknown[] = [];
  for (const close of steps.splice(0).reverse())
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  if (errors.length) throw new AggregateError(errors, "Test cleanup failed");
}
afterEach(() => closeAll(cleanups));

test("test cleanup restores a spy registered before a fixture whose cleanup fails, and still reports the failure (#5604 item 61)", async () => {
  const close = Database.prototype.close;
  const spy = spyOn(Database.prototype, "close");
  // Restored after this test whatever the runner below does.
  cleanups.push(() => spy.mockRestore());
  const failure = new Error("The app's temporary directory could not be removed.");
  const outcome = await closeAll([
    () => spy.mockRestore(),
    () => {
      throw failure;
    },
  ]).then(
    () => null,
    (error: unknown) => error,
  );
  expect(Database.prototype.close, "CLEANUP_RESTORES_SPY_PAST_A_FAILED_CLEANUP").toBe(close);
  expect(
    outcome instanceof AggregateError ? outcome.errors : outcome,
    "CLEANUP_REPORTS_THE_FAILED_CLEANUP",
  ).toEqual([failure]);
});
/**
 * Closes a fixture's app, then its native broker, then the native fixture, each even when an earlier one throws, and
 * rethrows the first failure (#5604 item 70): an app that fails to close never leaves the broker's socket behind.
 */
async function closeHost(host: {
  app: { close(): Promise<void> };
  broker: { close(): void };
  native: { close(): Promise<void> };
}) {
  let first: { error: unknown } | undefined;
  for (const close of [
    () => host.app.close(),
    () => host.broker.close(),
    () => host.native.close(),
  ])
    try {
      await close();
    } catch (error) {
      first ??= { error };
    }
  if (first) throw first.error;
}

test("a fixture's compound cleanup closes the broker and the native fixture after its app fails to close, and rethrows that failure (#5604 item 70)", async () => {
  const closed: string[] = [];
  const failure = new Error("The app at Ithaca did not close.");
  const outcome = await closeHost({
    app: {
      close: async () => {
        closed.push("app");
        throw failure;
      },
    },
    broker: {
      close: () => {
        closed.push("broker");
        throw new Error("The broker's socket did not close.");
      },
    },
    native: {
      close: async () => {
        closed.push("native");
      },
    },
  }).then(
    () => null,
    (error: unknown) => error,
  );
  expect([closed, outcome], "COMPOUND_CLEANUP_RUNS_EVERY_STEP_RETHROWS_THE_FIRST").toEqual([
    ["app", "broker", "native"],
    failure,
  ]);
});
type App = Awaited<ReturnType<typeof createApp>>;
interface Options {
  concrete?: boolean;
  googlePolicy?: string;
  answer?: "allow" | "edit" | "decline" | "stop" | "always" | "voice-grant";
  principal?: "agent";
  voice?: boolean;
  prepare?: (app: App) => void;
  seed?: (db: Database) => Promise<void>;
  script?: (bridge: BackendBridge) => Promise<GoogleToolResult>;
  startupFailure?: boolean;
  linkedBrain?: boolean;
  explicitLedger?: boolean;
  reversible?: "ask" | "allow";
  irreversible?: "ask" | "deny";
  /** Connect without the Gmail write scope, as `brain google connect` without `--write` does (#5518). */
  readOnly?: boolean;
  /** Fake MCP answers by `<tool>` or `<tool> <id>`, and an observer of each call as it arrives. */
  mcp?: Record<string, Step | Step[]>;
  onMcp?: (app: App, name: string) => void;
  /** No training confirmation for the backend's provider and the account (#5127, #5756): the first Google call warns. */
  untrained?: boolean;
  /** Runs as each card is about to be answered, before its answer is sent (#6027). */
  beforeAnswer?: (app: App, frame: Record<string, unknown>) => void | Promise<void>;
}
async function hosted(backendId: "pi" | "claude", options: Options = {}) {
  // In the checkout: the host refuses a Google home inside a temp area (`home_overlaps_temp`).
  await mkdir(resolve("tmp"), { recursive: true });
  const root = await mkdtemp(resolve("tmp/google-ws-")),
    brain = resolve(root, "brain");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createFixtureBrain(resolve(import.meta.dir, "../../.."), brain);
  // Below the scope monitor's floor the turn is cancelled, which reads as a missing card (#6835).
  requireTurnFreeSpace(brain, undefined, "checkout");
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await writeFile(
    resolve(brain, "context/policies/governance.md"),
    `---\nschema_version: 1\ngoogle:\n  enabled: true\n  account: odysseus@example.com\n  services: [gmail]\n  modes: { reversible: ${options.reversible ?? "ask"}, irreversible: ${options.irreversible ?? "ask"} }\n${options.googlePolicy ?? ""}---\nIthaca's mail rules.\n`,
  );
  let app!: App;
  const fake = createIthacaMcp(options.mcp, (name) => options.onMcp?.(app, name));
  const googleHome = resolve(root, "google-home");
  await mkdir(googleHome, { mode: 0o700 });
  await seedGoogleToken(googleHome, options.readOnly ? undefined : GOOGLE_WRITE_GRANT);
  cleanups.push(() => fake.stop());
  // The fake resolves identity; no real credential is ever opened.
  const layout = spyOn(home, "googleHostLayout").mockImplementation((input) => ({
    brainPath: input.brainPath,
    dbPath: input.dbPath,
    workerMounts: [],
    transportReads: [],
  }));
  cleanups.push(() => layout.mockRestore());
  const previous = process.env.BRAIN_UI_GOOGLE_HOME;
  process.env.BRAIN_UI_GOOGLE_HOME = googleHome;
  const password = process.env.BRAIN_UI_GOOGLE_TOKEN_KEY;
  process.env.BRAIN_UI_GOOGLE_TOKEN_KEY = GOOGLE_TEST_KEY;
  cleanups.push(() => {
    if (password === undefined) delete process.env.BRAIN_UI_GOOGLE_TOKEN_KEY;
    else process.env.BRAIN_UI_GOOGLE_TOKEN_KEY = password;
  });
  cleanups.push(() => {
    if (previous === undefined) delete process.env.BRAIN_UI_GOOGLE_HOME;
    else process.env.BRAIN_UI_GOOGLE_HOME = previous;
  });
  await mkdir(resolve(root, "data"), { mode: 0o755 });
  const dbPath = resolve(root, "data/ui.db");
  seedTestUiDb(dbPath);
  const savedLedger = process.env.BRAIN_GOOGLE_LEDGER;
  const ledgerPath = options.explicitLedger
    ? resolve(root, "shared-ledger.sqlite")
    : dbPath + ".google-ledger.sqlite";
  if (options.explicitLedger) process.env.BRAIN_GOOGLE_LEDGER = ledgerPath;
  else delete process.env.BRAIN_GOOGLE_LEDGER;
  cleanups.push(() => {
    if (savedLedger === undefined) delete process.env.BRAIN_GOOGLE_LEDGER;
    else process.env.BRAIN_GOOGLE_LEDGER = savedLedger;
  });
  if (options.linkedBrain) await symlink(brain, resolve(root, "brain-link"));
  const brainPath = options.linkedBrain ? resolve(root, "brain-link") + "/" : brain;
  if (options.seed || options.startupFailure) {
    const db = createUiDb(dbPath);
    try {
      await options.seed?.(db);
      if (options.startupFailure)
        db.exec(
          "CREATE TRIGGER google_startup_failure BEFORE DELETE ON google_send_locks BEGIN SELECT RAISE(ABORT,'google startup injected'); END",
        );
    } finally {
      db.close();
    }
  }
  let result: GoogleToolResult | undefined,
    scriptError: unknown,
    finished = false,
    dispatches = 0,
    prepares = 0;
  const backend = makeFakeBackend({
    id: backendId,
    startTurn: async ({ bridge, inferenceRelayOrigin }) => {
      await bridge.inputSafety!.ready(backendId, 1);
      // As a first-party backend's relay does once it has started: the training gate's recipient origin and billing (#5550).
      inferenceRelayOrigin?.(RECIPIENTS[backendId].origin, RECIPIENTS[backendId].billing);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      try {
        if (options.script) result = await options.script(bridge);
        else {
          const safety = bridge.inputSafety!,
            tool = GOOGLE_MODIFY.tool,
            id = "toolu_google_modify";
          safety.admitting?.(id, tool);
          await safety.begin(id, tool, GOOGLE_MODIFY.input);
          await safety.allowed?.(id);
          const answer = await handleGoogleTool(tool, GOOGLE_MODIFY.input, bridge);
          result = JSON.parse(answer.text);
          await safety.result(id, tool, answer.text, true);
        }
      } catch (cause) {
        scriptError = cause;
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
  // The origin the backend names for its turns: the training gate's recipient (#5127).
  backend.inferenceOrigin = async () => RECIPIENTS[backendId].origin;
  const native = createNativeJournalFixture(brain, root),
    broker = native.serve();
  // The host's own logs, the brain log included.
  const observability = createRecordingObservability();
  const passwordHash = await testPasswordHash("Odysseus strings the bow");
  app = await withCachedOrdinaryHostProbe(() =>
    withSqliteWriterPoolForTest(() =>
      createApp({
        config: testServerConfig(
          { brain: brainPath, db: dbPath },
          {
            BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
            HOST: "127.0.0.1",
            AUTH_MODE: "password",
            NODE_ENV: "test",
            BRAIN_UI_PASSWORD_HASH: passwordHash,
            COOKIE_SECRET: "odysseus-google-write-cookie-secret",
            BRAIN_UI_MODEL_DISCOVERY: "0",
            BRAIN_UI_PRICING_DISCOVERY: "0",
          },
        ),
        googleMcpFetch: fake.fetch,
        googleOverrides: { fetch: googleTokenFetch },
        registry: createStaticBackendRegistry([backend], backend.id),
        observability,
        googlePreparedWrites: options.concrete
          ? undefined
          : {
              "gmail.modify": async (_, call) => {
                prepares++;
                return googleModifyPrepared(call, () => {
                  // T5: inspect committed storage at the actual transport boundary.
                  expect(
                    app.db
                      .query("SELECT state FROM google_inverses WHERE session_id=?")
                      .get(SESSION),
                    "GOOGLE_WS_INVERSE_BEFORE_DISPATCH",
                  ).toEqual({ state: "prepared" });
                  expect(
                    queryGovernanceEvents(app.db, {
                      kinds: ["google_reversible_action"],
                      limit: 10,
                    }).some((e) => e.sessionId === SESSION && e.payload.decision === "approved"),
                    "GOOGLE_WS_DECISION_BEFORE_DISPATCH",
                  ).toBe(true);
                  dispatches++;
                });
              },
            },
      }),
    ),
  );
  cleanups.push(() => closeHost({ app, broker, native }));
  options.prepare?.(app);
  const owner = seedServingDb(app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Odysseus",
      ttlSeconds: 60,
    }),
  );
  // The owner's confirmation that this provider does not train on their data (#5127), as a first read's warning records it.
  if (!options.untrained)
    seedServingDb(app.db, (seeding) =>
      seeding
        .query(
          `INSERT INTO google_training_confirmations (id,brain_id,recipient_key,recipient_json,account,principal_id,confirmed_at)
    VALUES (?,?,?,?,?,?,?)`,
        )
        .run(
          "training-ithaca",
          googleBrainId(brain),
          googleTrainingRecipientKey(RECIPIENTS[backendId]),
          JSON.stringify(RECIPIENTS[backendId]),
          "odysseus@example.com",
          owner.id,
          Date.now(),
        ),
    );
  const principal =
    options.principal === "agent"
      ? seedServingDb(app.db, (seeding) =>
          createPrincipal(seeding, {
            authMethod: "delegated",
            label: "Eurylochus",
            ttlSeconds: 60,
            createdBy: owner.id,
          }),
        )
      : owner;
  const sent: Array<Record<string, unknown>> = [],
    cards: Array<Record<string, unknown>> = [],
    answered = new Set<unknown>();
  const handlers = createWsHandlers(app.wsHost, principal),
    ws = {
      send: (text: string) => sent.push(JSON.parse(text)),
      close() {},
      readyState: 1,
    } as unknown as WSContext;
  await handlers.onOpen(undefined as never, ws);
  const send = (frame: Record<string, unknown>) =>
    handlers.onMessage({ data: JSON.stringify(frame) } as MessageEvent, ws);
  if (options.voice) {
    const authorization = app.wsHost.coordinator.openAuthorization({
      principalId: principal.id,
      expiresAt: principal.expiresAt,
      valid: app.wsHost.isPrincipalValid(principal),
    });
    void handleChatMessage(app.wsHost, ws, {
      authorization,
      text: "Archive the message about the hall",
      attachments: [],
      requestId: "voice-google",
      work: { posture: "voice", started() {}, observe() {}, settle() {} },
    }).finally(() => {
      authorization.release();
      finished = true;
    });
  } else
    send({
      type: "chat_message",
      text: "Archive the message about the hall",
      requestId: "google-write",
    });
  const until = Date.now() + watchdogMs(45_000);
  while (!finished || app.isTurnActive()) {
    if (Date.now() > until) throw new Error(`google write turn timed out: ${JSON.stringify(sent)}`);
    for (const frame of sent) {
      if (frame.type !== "tool_approval_request" || answered.has(frame.toolUseId)) continue;
      answered.add(frame.toolUseId);
      cards.push(frame);
      await options.beforeAnswer?.(app, frame);
      const ending = options.answer ?? "allow";
      if (ending === "voice-grant") {
        send({
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "voice",
          always: true,
        });
        await Bun.sleep(20);
        expect(dispatches, "GOOGLE_VOICE_CANNOT_GRANT").toBe(0);
        expect(
          app.wsHost.coordinator.pendingApprovals.has(String(frame.toolUseId)),
          "GOOGLE_VOICE_LEAVES_CARD_PENDING",
        ).toBe(true);
        send({
          type: "tool_denial",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
          message: "Keep the message",
        });
      } else if (ending === "stop") send({ type: "cancel", sessionId: SESSION });
      else
        send({
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
          type: ending === "decline" ? "tool_denial" : "tool_approval",
          ...(ending === "always" ? { always: true } : {}),
          ...(ending === "decline" ? { message: "Keep it in the inbox" } : {}),
          // A Google read card (#4207) is answered by its choice: Allow once.
          ...(ending === "allow" && (frame.input as { request?: unknown }).request === "read"
            ? { updatedInput: { choice: "ALLOW_ONCE" } }
            : {}),
          ...(ending === "edit"
            ? {
                updatedInput: {
                  ...(frame.input as object),
                  payload: { ...GOOGLE_CARD.payload, message_ids: ["19a0c3d2e4f50602"] },
                },
              }
            : {}),
        });
    }
    await Bun.sleep(10);
  }
  if (options.answer === "stop" && cards[0]) {
    send({
      type: "tool_approval",
      toolUseId: cards[0].toolUseId,
      turnId: cards[0].turnId,
      channel: "card",
    });
    await Bun.sleep(20);
    expect(dispatches, "GOOGLE_LATE_APPROVAL_AFTER_STOP_CANNOT_DISPATCH").toBe(0);
  }
  if (scriptError) throw scriptError;
  return {
    app,
    result,
    cards,
    dispatches,
    prepares,
    sent,
    brain,
    brainPath,
    dbPath,
    ledgerPath,
    owner,
    fake,
    observability,
  };
}
for (const backend of ["claude", "pi"] as const) {
  test(`google ${backend} WebSocket exact card commits decision and inverse before one invocation`, async () => {
    const f = await hosted(backend, {
      prepare: (app) => {
        const state = app.wsHost.googleState!,
          original = state.commitGoogleDecision;
        state.commitGoogleDecision = async (...args) => {
          await Bun.sleep(50);
          return original(...args);
        };
      },
    });
    expect(f.result, "GOOGLE_WS_SUCCESS").toMatchObject({
      ok: true,
      operation: "gmail.modify",
      admission: "card",
      result: GOOGLE_CARD.payload,
    });
    expect(f.cards, "GOOGLE_WS_ONE_CARD").toHaveLength(1);
    expect(f.cards[0]).toMatchObject({
      kind: "google",
      input: { ...GOOGLE_CARD, offers: { allow_always: true, allow_for_session: false } },
    });
    expect(f.dispatches, "GOOGLE_WS_SINGLE_DISPATCH").toBe(1);
  }, 60_000);
  test(`google ${backend} WebSocket voice shows no needed card and dispatches nothing`, async () => {
    const f = await hosted(backend, { voice: true });
    if (backend === "pi")
      expect(
        f.sent.some(
          (frame) =>
            frame.type === "error" && String(frame.message).includes("no voice tool posture"),
        ),
        "GOOGLE_PI_VOICE_ADMISSION_REFUSAL",
      ).toBe(true);
    else
      expect(f.result, "GOOGLE_WS_VOICE_REFUSAL").toMatchObject({
        ok: false,
        error: { reason: "voice_posture" },
      });
    expect(f.cards, "GOOGLE_WS_VOICE_NO_CARD").toHaveLength(0);
    expect(f.dispatches).toBe(0);
  }, 60_000);
  for (const answer of ["edit", "decline", "stop"] as const)
    test(`google ${backend} WebSocket ${answer} refuses without dispatch`, async () => {
      const f = await hosted(backend, { answer });
      expect(f.result, "GOOGLE_WS_DECLINED").toMatchObject({ ok: false });
      expect(f.dispatches, "GOOGLE_WS_DECLINED_NO_DISPATCH").toBe(0);
      expect(f.cards).toHaveLength(1);
    }, 60_000);
  for (const table of ["governance_events", "google_inverses"])
    test(`google ${backend} WebSocket failing ${table} commit refuses dispatch`, async () => {
      const f = await hosted(backend, {
        prepare: (app) =>
          seedServingDb(app.db, (seeding) =>
            seeding.exec(`CREATE TRIGGER fail_google BEFORE INSERT ON ${table}
      ${table === "governance_events" ? "WHEN NEW.kind='google_reversible_action'" : ""} BEGIN SELECT RAISE(ABORT,'google record injected'); END`),
          ),
      });
      expect(f.result, "GOOGLE_WS_RECORD_FAILURE").toMatchObject({
        ok: false,
        error: { reason: "recording_unavailable" },
      });
      expect(f.dispatches).toBe(0);
    }, 60_000);
  test(`google ${backend} WebSocket non-owner refuses before preparation and card`, async () => {
    const f = await hosted(backend, { principal: "agent" });
    expect(f.result).toMatchObject({ ok: false, error: { reason: "not_owner" } });
    expect(f.prepares).toBe(0);
    expect(f.cards).toHaveLength(0);
    expect(f.dispatches).toBe(0);
  }, 60_000);
}
const seedLock = async (db: Database) => {
  db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('old-google',1,1)").run();
  const at = Date.now();
  await createGoogleStateWrites(db).acquireSendLock({
    sessionId: "old-google",
    turnId: "old-turn",
    principalId: "odysseus",
    brainId: "brain",
    account: "ithaca",
    draftId: "r123",
    cardId: "old-card",
    hostEpoch: "old-host",
    createdAt: at,
    expiresAt: at + 60_000,
  });
};
test("google real app startup clears abandoned send locks before admitting a write", async () => {
  const f = await hosted("pi", {
    seed: seedLock,
    prepare: (app) => {
      expect(
        app.db.query("SELECT COUNT(*) n FROM google_send_locks").get(),
        "GOOGLE_APP_STARTUP_CLEARS_LOCKS",
      ).toEqual({ n: 0 });
    },
  });
  expect(f.result).toMatchObject({ ok: true });
}, 60_000);
test("google real app startup failure contains writes, leaves reads usable, and retries cleanup", async () => {
  const f = await hosted("pi", {
    seed: seedLock,
    startupFailure: true,
    script: async (bridge) => {
      expect(
        await bridge.google!({
          tool: "brain_google_gmail_read",
          input: { target: "labels", view: "structured" },
        }),
        "GOOGLE_STARTUP_FAILURE_READS_WORK",
      ).toMatchObject({ ok: true });
      return bridge.google!(GOOGLE_MODIFY);
    },
  });
  expect(f.result).toMatchObject({ ok: false, error: { reason: "state_unavailable" } });
  expect(f.cards).toHaveLength(0);
  expect(f.dispatches).toBe(0);
  seedServingDb(f.app.db, (seeding) => seeding.exec("DROP TRIGGER google_startup_failure"));
  const until = Date.now() + watchdogMs(5_000);
  while (
    (f.app.db.query("SELECT COUNT(*) n FROM google_send_locks").get() as { n: number }).n > 0
  ) {
    if (Date.now() > until) throw new Error("Google startup did not recover");
    await Bun.sleep(20);
  }
}, 60_000);

for (const backend of ["pi", "claude"] as const)
  test(`google ${backend} voice-attributed standing choice never grants`, async () => {
    const f = await hosted(backend, { answer: "voice-grant" });
    expect(f.result).toMatchObject({ ok: false, error: { reason: "declined" } });
  });

test("google symlinked host grant is listed and revoked by the CLI", async () => {
  const f = await hosted("pi", { answer: "always", linkedBrain: true, explicitLedger: true });
  expect(f.result).toMatchObject({ ok: true, admission: "card" });
  expect(existsSync(f.ledgerPath), "GOOGLE_CONFIGURED_LEDGER_USED").toBe(true);
  const env = { HOME: process.env.HOME!, BRAIN_GOOGLE_LEDGER: f.ledgerPath };
  const listed = await runCli(f.brain, ["google", "approvals", "--json"], env);
  expect(listed.code, listed.stderr).toBe(0);
  const approvals = JSON.parse(listed.stdout).data.approvals;
  expect(approvals, "GOOGLE_HOST_CLI_CANONICAL_ID").toHaveLength(1);
  expect(approvals[0].brain_id).toBe(googleBrainId(f.brain));
  const revoked = await runCli(f.brain, ["google", "revoke", approvals[0].id, "--json"], env);
  expect(revoked.code, revoked.stderr).toBe(0);
  expect(JSON.parse(revoked.stdout).data.revoked, "GOOGLE_HOST_CLI_REVOKE").toBe(true);
  const cookie = (
    await generateSignedCookie(
      "brain_ui_session",
      f.owner.id,
      "odysseus-google-write-cookie-secret",
    )
  ).split(";")[0]!;
  const response = await f.app.fetch(
    new Request("http://localhost/api/google/approvals", { headers: { cookie } }),
  );
  expect(await response.json()).toEqual({ approvals: [] });
});
test("google real app HTTP ownership refuses agents and other session owners", async () => {
  const f = await hosted("pi");
  const other = seedServingDb(f.app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "password",
      label: "Penelope",
      ttlSeconds: 60,
    }),
  );
  const agent = seedServingDb(f.app.db, (seeding) =>
    createPrincipal(seeding, {
      authMethod: "delegated",
      label: "Eurylochus",
      ttlSeconds: 60,
      createdBy: f.owner.id,
    }),
  );
  seedServingDb(f.app.db, (seeding) => {
    seeding
      .query("INSERT INTO sessions(id,created_at,last_active_at) VALUES('aeaea-agent',1,1)")
      .run();
    seeding
      .query(
        "INSERT INTO chat_session_owners(session_id,principal_id,created_at) VALUES('aeaea-agent',?,1)",
      )
      .run(agent.id);
  });
  const get = async (id: string, path: string) => {
    const cookie = (
      await generateSignedCookie("brain_ui_session", id, "odysseus-google-write-cookie-secret")
    ).split(";")[0]!;
    return f.app.fetch(new Request("http://localhost" + path, { headers: { cookie } }));
  };
  expect((await get(agent.id, "/api/google/approvals")).status, "GOOGLE_REAL_HTTP_NON_OWNER").toBe(
    403,
  );
  expect(
    (await get(other.id, "/api/sessions/aeaea-agent/google/allowances")).status,
    "GOOGLE_REAL_HTTP_OTHER_SESSION",
  ).toBe(404);
  expect((await get(f.owner.id, `/api/sessions/${SESSION}/google/allowances`)).status).toBe(200);
});

test("google default ledger keeps Allow always beside a 0755 database directory", async () => {
  const f = await hosted("pi", { answer: "always" });
  expect(f.result, "GOOGLE_DEFAULT_LEDGER_0755").toMatchObject({ ok: true, admission: "card" });
  expect(f.result, "GOOGLE_DEFAULT_LEDGER_0755").not.toHaveProperty("standingChoice");
  const listed = await runCli(f.brain, ["google", "approvals", "--json"], {
    HOME: process.env.HOME!,
    BRAIN_GOOGLE_LEDGER: f.ledgerPath,
  });
  expect(listed.code, listed.stderr).toBe(0);
  expect(JSON.parse(listed.stdout).data.approvals, "GOOGLE_DEFAULT_LEDGER_0755").toHaveLength(1);
});

test("google real app: a ledger that fails to close after its operation is told to the host's brain log with the failure's class, and the operation's own outcome stands (#5604 item 46)", async () => {
  class LedgerCloseRefused extends Error {
    override name = "LedgerCloseRefused";
  }
  // Closing the host's ledger fails once Allow always is remembered in it: after the grant committed.
  const close = Database.prototype.close;
  let failed = 0;
  const spy = spyOn(Database.prototype, "close").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["close"]>
  ) {
    let remembered = false;
    if (this.filename.endsWith(".google-ledger.sqlite"))
      try {
        remembered = !!this.query("SELECT 1 FROM remembered_approvals").get();
      } catch {
        /* Not the approvals' store. */
      }
    close.apply(this, args);
    if (!remembered || failed > 0) return;
    failed++;
    throw new LedgerCloseRefused("The ledger could not be closed.");
  });
  cleanups.push(() => spy.mockRestore());
  const f = await hosted("pi", { answer: "always" });
  spy.mockRestore();
  expect([f.result, failed], "HOST_LEDGER_CLOSE_FAILED_OUTCOME_STANDS").toMatchObject([
    { ok: true, admission: "card" },
    1,
  ]);
  const ledger = new Database(f.ledgerPath, { readonly: true });
  try {
    expect(
      ledger.query("SELECT COUNT(*) AS n FROM remembered_approvals").get(),
      "HOST_LEDGER_CLOSE_FAILED_GRANT_KEPT",
    ).toEqual({ n: 1 });
  } finally {
    ledger.close();
  }
  expect(
    f.observability.logs
      .find({ scope: "brain", body: "The Google ledger could not be closed" })
      .map((record) => [record.severity, record.body]),
    "HOST_LEDGER_CLOSE_FAILURE_IN_BRAIN_LOG",
  ).toEqual([
    [
      "WARN",
      "The Google ledger could not be closed after its operation (LedgerCloseRefused); the operation's own outcome stands.",
    ],
  ]);
});

test("google real app removes old allowances before its first turn", async () => {
  await hosted("pi", {
    seed: async (db) => {
      db.run("INSERT INTO sessions(id,created_at,last_active_at) VALUES('aeaea-old',1,1)");
      db.run(
        "INSERT INTO google_session_allowances VALUES('aeaea-old','odysseus','brain','odysseus@example.com','gmail.modify','archive','old-epoch','policy','card',1,86400001,100)",
      );
    },
    prepare: (app) => {
      expect(
        app.db.query("SELECT COUNT(*) n FROM google_session_allowances").get(),
        "GOOGLE_APP_STARTUP_OLD_ALLOWANCES",
      ).toEqual({ n: 0 });
    },
  });
});

// ------------------------------------------------------------------ #4214: send and trash over the MCP write tools

/** The draft Odysseus sends: his own, replying in the hall's conversation, which also lists the draft's message. */
const SEND_DRAFT_MESSAGE = "19a0c3d2e4f50a01",
  SENT_MESSAGE = "19a0c3d2e4f50b01";
const SEND_TO = '  gmail:\n    send_to: ["*@example.com"]\n';
const SENT_INPUT = {
  to: ["penelope@example.com"],
  subject: "Re: Suitors at the hall",
  body: "Keep them at the hall.\nO.",
  replyThreadId: HALL,
  includeSignature: false,
};
function sendMail(extra: Record<string, Step | Step[]> = {}): Record<string, Step | Step[]> {
  const fields = {
    threadId: HALL,
    labelIds: ["DRAFT"],
    sender: "odysseus@example.com",
    toRecipients: ["penelope@example.com"],
    subject: "Re: Suitors at the hall",
    plaintextBody: "Keep them at the hall.\r\nO.",
  };
  const hall = ithacaMail()[`get_thread ${HALL}`]!.data as { messages: Record<string, unknown>[] };
  const message = { id: SEND_DRAFT_MESSAGE, ...fields };
  return {
    [`get_draft ${DRAFT}`]: { data: { id: DRAFT, messageId: SEND_DRAFT_MESSAGE, ...fields } },
    [`get_message ${SEND_DRAFT_MESSAGE}`]: { data: message },
    [`get_thread ${HALL}`]: {
      data: { ...hall, messages: [...hall.messages, message], messageCount: 3 },
    },
    send_message: { data: { id: SENT_MESSAGE, threadId: HALL } },
    ...extra,
  };
}
/** The test's own canonical form of a sent input: keys sorted at every level. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
const SEND: GoogleToolCall = { tool: "brain_google_gmail_send", input: { draft_id: DRAFT } };

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket send: one card with exactly the send_message fields, then one send, never a draftId`, async () => {
    // This host's allowance under the policy as its earlier turn saw it, before this turn's policy differs (#5604
    // item 73): the turn's own collection voids it as it begins, before any Google call reconciles allowances.
    let served!: App, atTurnStart: unknown;
    const f = await hosted(backend, {
      concrete: true,
      googlePolicy: SEND_TO,
      mcp: sendMail(),
      prepare: (app) => {
        served = app;
        const earlier = "f".repeat(64);
        seedServingDb(app.db, (seeding) => {
          const { host_epoch: epoch } = seeding
            .query("SELECT host_epoch FROM google_host_leases")
            .get() as { host_epoch: string };
          seeding.run(
            "INSERT INTO sessions(id,created_at,last_active_at) VALUES('aeaea-voyage',1,1)",
          );
          // The earlier turn's collection records its policy as a turn does, so the trigger keeps it as this
          // host's last observation (migration 120).
          seeding
            .query(
              "INSERT INTO safety_collections(id,turn_id,session_id,backend_id,started_at,start_revision,host_epoch) VALUES ('ithaca-earlier','ithaca-earlier',NULL,'claude',1,'1',?)",
            )
            .run(epoch);
          seeding
            .query("UPDATE safety_collections SET policy_hash=? WHERE id='ithaca-earlier'")
            .run(earlier);
          seeding
            .query(
              "INSERT INTO google_session_allowances VALUES('aeaea-voyage','odysseus','brain','odysseus@example.com','gmail.modify','archive',?,?,'card',?,?,100)",
            )
            .run(epoch, earlier, Date.now(), Date.now() + 3_600_000);
        });
      },
      script: async (bridge) => {
        atTurnStart = served.db.query("SELECT entity FROM google_session_allowances").all();
        return bridge.google!(SEND);
      },
    });
    expect(atTurnStart, "WS_TURN_COLLECTION_VOIDS_THIS_HOSTS_EARLIER_POLICY_ALLOWANCE").toEqual([]);
    expect(f.result, "WS_SEND_ONE_SEND").toEqual({
      ok: true,
      tool: "brain_google_gmail_send",
      operation: "gmail.draft.send",
      effect: "irreversible",
      admission: "card",
      result: { draft_id: DRAFT, message_id: SENT_MESSAGE, thread_id: HALL },
    });
    const sends = f.fake.callsOf("send_message");
    expect(
      sends.map((request) => request.params.arguments),
      "WS_SEND_EXACT_NO_DRAFT_ID",
    ).toEqual([SENT_INPUT]);
    const digest = createHash("sha256")
      .update(sortedJson(sends[0]!.params.arguments))
      .digest("hex");
    expect(f.cards, "WS_SEND_ONE_CARD").toHaveLength(1);
    expect(f.cards[0], "WS_SEND_CARD_IS_THE_INPUT").toMatchObject({
      kind: "google",
      input: {
        operation: "gmail.draft.send",
        effect: "irreversible",
        offers: { allow_always: false, allow_for_session: false },
        payload: {
          draft_id: DRAFT,
          thread_id: HALL,
          include_signature: false,
          message: {
            digest,
            from: { address: "odysseus@example.com", display_name: null },
            to: [{ address: "penelope@example.com", display_name: null }],
            cc: [],
            bcc: [],
            reply_to: [],
            subject: "Re: Suitors at the hall",
            body_text: "Keep them at the hall.\nO.",
          },
        },
      },
    });
    const ledger = openGoogleLedger(f.ledgerPath);
    try {
      expect(ledger.sentDigest("odysseus@example.com", digest), "WS_SEND_DIGEST_RECORDED").toBe(
        "sent",
      );
    } finally {
      ledger.close();
    }
    expect(
      queryGovernanceEvents(f.app.db, { kinds: ["outward_action"], limit: 10 })
        .filter((event) => event.sessionId === SESSION)
        .map((event) => event.payload),
      "WS_SEND_OUTWARD_RECORD",
    ).toEqual([
      expect.objectContaining({
        action: "google_write",
        decision: "approved",
        target: DRAFT,
        google: expect.objectContaining({ operation: "gmail.draft.send", effect: "irreversible" }),
      }),
    ]);
    expect(
      f.app.db.query("SELECT COUNT(*) n FROM google_send_locks").get(),
      "WS_SEND_LOCK_RELEASED",
    ).toEqual({ n: 0 });
    // The turn's safety collection names this host, as its lease does (#5604 item 65).
    const leases = f.app.db.query("SELECT host_epoch FROM google_host_leases").all();
    expect(leases, "WS_HOST_HOLDS_ITS_LEASE").toEqual([{ host_epoch: expect.any(String) }]);
    expect(
      f.app.db
        .query("SELECT DISTINCT host_epoch FROM safety_collections WHERE session_id=?")
        .all(SESSION),
      "WS_TURN_COLLECTION_NAMES_THIS_HOST",
    ).toEqual(leases);
  }, 60_000);

test("google WebSocket send: the same draft sent twice in one turn goes once, and its edited approval sends nothing", async () => {
  const answers: GoogleToolResult[] = [];
  const f = await hosted("pi", {
    concrete: true,
    googlePolicy: SEND_TO,
    mcp: sendMail(),
    script: async (bridge) => {
      answers.push(await bridge.google!(SEND));
      return bridge.google!(SEND);
    },
  });
  expect(answers[0], "WS_SEND_FIRST").toMatchObject({ ok: true });
  expect(f.result, "WS_SEND_SECOND_REFUSED").toMatchObject({
    ok: false,
    error: { code: "already_sent", reason: "digest_recorded" },
  });
  expect([f.cards.length, f.fake.callsOf("send_message").length], "WS_SEND_SECOND_NO_CARD").toEqual(
    [1, 1],
  );
  const edited = await hosted("pi", {
    concrete: true,
    answer: "edit",
    googlePolicy: SEND_TO,
    mcp: sendMail(),
    script: async (bridge) => bridge.google!(SEND),
  });
  expect(edited.result, "WS_SEND_EDITED_REFUSED").toMatchObject({
    ok: false,
    error: { code: "approval_declined", reason: "edited" },
  });
  expect(edited.fake.callsOf("send_message"), "WS_SEND_EDITED_NO_SEND").toEqual([]);
}, 120_000);

test("google WebSocket draft save through the app refuses while another running host's send card holds the draft (#5604 items 31 and 49)", async () => {
  const f = await hosted("pi", {
    concrete: true,
    // Another host on the same database, its lease live, has the draft's send card open.
    seed: async (db) => {
      const now = Date.now();
      db.query("INSERT INTO sessions(id,created_at,last_active_at) VALUES ('sess-troy',1,1)").run();
      db.query(
        "INSERT INTO google_host_leases (host_epoch,started_at,heartbeat_at,expires_at) VALUES ('troy-epoch',?,?,?)",
      ).run(now, now, now + 10 * 60_000);
      db.query(`INSERT INTO google_send_locks (session_id,card_id,turn_id,principal_id,brain_id,account,draft_id,host_epoch,
        created_at,expires_at) VALUES ('sess-troy','card-troy','turn-troy','odysseus',?,'odysseus@example.com',?,'troy-epoch',?,?)`).run(
        googleBrainId(resolve(db.filename, "../../brain")),
        DRAFT,
        now,
        now + 60 * 60_000,
      );
    },
    script: async (bridge) =>
      bridge.google!({
        tool: "brain_google_gmail_draft",
        input: { action: "update", draft_id: DRAFT, body: "The bow is strung at dawn." },
      }),
  });
  expect(f.result, "WS_DRAFT_SAVE_REFUSED_BY_LIVE_HOSTS_SEND_LOCK").toMatchObject({
    ok: false,
    error: { code: "draft_locked", reason: "draft_locked" },
  });
  expect(
    [f.cards.length, f.fake.callsOf("get_draft").length, f.fake.callsOf("update_draft").length],
    "WS_DRAFT_SAVE_NO_CARD_NO_REQUEST",
  ).toEqual([0, 0, 0]);
}, 60_000);

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket trash under gmail.trash: allow: no card, one trash_message call per message, and its inverse recorded (#6003)`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      googlePolicy: "  operations: { gmail.trash: allow }\n",
      mcp: TRASH_MAIL(),
      script: TRASH_BOTH,
    });
    expect(f.result, "WS_TRASH_RESULT").toEqual({
      ok: true,
      tool: "brain_google_gmail_trash",
      operation: "gmail.trash",
      effect: "reversible",
      admission: "policy",
      result: { message_ids: [HALL, SWINE] },
    });
    expect(f.cards, "WS_TRASH_NO_CARD").toEqual([]);
    expect(
      f.fake.callsOf("trash_message").map((request) => request.params.arguments),
      "WS_TRASH_ONE_CALL_PER_MESSAGE",
    ).toEqual([{ messageId: HALL }, { messageId: SWINE }]);
    expect(
      f.app.db.query("SELECT operation, state FROM google_inverses").all(),
      "WS_TRASH_INVERSE",
    ).toEqual([{ operation: "gmail.trash", state: "confirmed" }]);
  }, 60_000);

const TRASH_MAIL = () =>
  archiveMail({
    [`trash_message ${HALL}`]: { data: {} },
    [`trash_message ${SWINE}`]: { data: {} },
  });
const TRASH_BOTH = async (bridge: BackendBridge) =>
  bridge.google!({ tool: "brain_google_gmail_trash", input: { message_ids: [HALL, SWINE] } });

for (const [backend, answer] of [
  ["claude", "allow"],
  ["pi", "allow"],
  ["claude", "decline"],
] as const)
  test(`google ${backend} WebSocket trash under modes.reversible: allow alone still waits for its card, ${answer === "allow" ? "approved" : "declined"} (#6003)`, async () => {
    const waiting: number[] = [];
    let trashes = 0;
    const f = await hosted(backend, {
      concrete: true,
      reversible: "allow",
      answer,
      mcp: TRASH_MAIL(),
      beforeAnswer: () => {
        waiting.push(trashes);
      },
      onMcp: (_app, name) => {
        if (name === "trash_message") trashes++;
      },
      script: TRASH_BOTH,
    });
    expect([f.cards.length, waiting], "WS_TRASH_WAITS_FOR_CARD").toEqual([1, [0]]);
    expect(f.result, "WS_TRASH_CARD_RESULT").toMatchObject(
      answer === "allow"
        ? { ok: true, effect: "reversible", admission: "card" }
        : { ok: false, error: { code: "approval_declined" } },
    );
    expect(
      f.fake.callsOf("trash_message").map((request) => request.params.arguments),
      "WS_TRASH_CARD_WRITES",
    ).toEqual(answer === "allow" ? [{ messageId: HALL }, { messageId: SWINE }] : []);
    expect(
      f.app.db.query("SELECT operation, state FROM google_inverses").all(),
      "WS_TRASH_CARD_INVERSE",
    ).toEqual(answer === "allow" ? [{ operation: "gmail.trash", state: "confirmed" }] : []);
  }, 60_000);

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket trash under modes.irreversible: deny is refused with nothing sent to Google, though reversible changes are allowed (#6003)`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      reversible: "allow",
      irreversible: "deny",
      mcp: TRASH_MAIL(),
      script: TRASH_BOTH,
    });
    expect(f.result, "WS_TRASH_DENIED").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "class_denied" },
    });
    expect(
      [f.cards, f.fake.callsOf("get_message"), f.fake.callsOf("trash_message")],
      "WS_TRASH_DENIED_SENDS_NOTHING",
    ).toEqual([[], [], []]);
  }, 60_000);

// ------------------------------------------------------------------ #4213 over the MCP write tools

/** The hall message and the swine message, each pre-read and archived through the fake MCP server. */
function archiveMail(extra: Record<string, Step | Step[]> = {}): Record<string, Step | Step[]> {
  const hall = (ithacaMail()[`get_thread ${HALL}`]!.data as { messages: Record<string, unknown>[] })
    .messages[0]!;
  const swine = (
    ithacaMail()[`get_thread ${SWINE}`]!.data as { messages: Record<string, unknown>[] }
  ).messages[0]!;
  return {
    [`get_message ${HALL}`]: { data: hall },
    [`get_message ${SWINE}`]: { data: swine },
    [`update_message_labels ${HALL}`]: {
      data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] },
    },
    [`update_message_labels ${SWINE}`]: { data: { messageId: SWINE, labelIds: ["STARRED"] } },
    ...extra,
  };
}
const ARCHIVE_HALL: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [HALL], remove_label_ids: ["INBOX"] },
};
const ARCHIVE_SWINE: GoogleToolCall = {
  tool: "brain_google_gmail_modify",
  input: { message_ids: [SWINE], remove_label_ids: ["INBOX"] },
};
const ARCHIVED = { message_ids: [HALL], add_label_ids: [], remove_label_ids: ["INBOX"] };
const writesOf = (f: { fake: ReturnType<typeof createIthacaMcp> }) =>
  f.fake.callsOf("update_message_labels");
const googleCalls = (app: App) =>
  queryGovernanceEvents(app.db, { kinds: ["google_call"], limit: 50 }).filter(
    (event) => event.sessionId === SESSION,
  );

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket structured search then a card-less archive under allow records the inverse before the write`, async () => {
    let search: GoogleToolResult | undefined, atWrite: unknown;
    const f = await hosted(backend, {
      concrete: true,
      reversible: "allow",
      mcp: archiveMail(),
      onMcp: (app, name) => {
        if (name === "update_message_labels")
          atWrite = {
            inverse: app.db
              .query("SELECT state,inverse_json FROM google_inverses WHERE session_id=?")
              .get(SESSION),
            decision: queryGovernanceEvents(app.db, {
              kinds: ["google_reversible_action"],
              limit: 10,
            }).find((event) => event.sessionId === SESSION)?.payload,
          };
      },
      script: async (bridge) => {
        search = await bridge.google!({
          tool: "brain_google_gmail_search",
          input: { query: "from:penelope", view: "structured" },
        });
        return bridge.google!(ARCHIVE_HALL);
      },
    });
    expect(search, "MCP_ARCHIVE_STRUCTURED_SEARCH").toMatchObject({
      ok: true,
      result: { view: "structured" },
    });
    expect(f.result, "MCP_ARCHIVE_CARD_LESS").toEqual({
      ok: true,
      tool: "brain_google_gmail_modify",
      operation: "gmail.modify",
      effect: "reversible",
      admission: "policy",
      result: ARCHIVED,
    });
    expect(f.cards, "MCP_ARCHIVE_NO_CARD").toEqual([]);
    expect(atWrite, "MCP_ARCHIVE_INVERSE_BEFORE_WRITE").toMatchObject({
      inverse: { state: "prepared" },
      decision: { decision: "allowed", admission: "policy", operation: "gmail.modify" },
    });
    expect(
      JSON.parse((atWrite as { inverse: { inverse_json: string } }).inverse.inverse_json),
    ).toEqual({
      kind: "gmail.modify",
      changes: [{ message_id: HALL, add_label_ids: ["INBOX"], remove_label_ids: [] }],
    });
    expect(
      writesOf(f).map((request) => request.params.arguments),
      "MCP_ARCHIVE_ONE_CALL",
    ).toEqual([{ messageId: HALL, removeLabelIds: ["INBOX"] }]);
    expect(
      f.app.db.query("SELECT state FROM google_inverses WHERE session_id=?").get(SESSION),
    ).toEqual({ state: "confirmed" });
  }, 60_000);

test("google WebSocket archive asks after a content read tainted the session", async () => {
  let read: GoogleToolResult | undefined;
  const f = await hosted("pi", {
    concrete: true,
    reversible: "allow",
    mcp: archiveMail(),
    script: async (bridge) => {
      read = await bridge.google!({
        tool: "brain_google_gmail_read",
        input: { target: "message", id: HALL_REPLY, view: "content" },
      });
      return bridge.google!(ARCHIVE_HALL);
    },
  });
  expect(read, "MCP_ARCHIVE_CONTENT_READ").toMatchObject({ ok: true, result: { view: "content" } });
  expect(f.cards, "MCP_ARCHIVE_TAINTED_ASKS").toHaveLength(1);
  expect(f.cards[0]).toMatchObject({
    kind: "google",
    input: {
      operation: "gmail.modify",
      tainted: true,
      payload: ARCHIVED,
      offers: { allow_always: false, allow_for_session: true },
    },
  });
  expect(f.result).toMatchObject({ ok: true, admission: "card", result: ARCHIVED });
  expect(writesOf(f)).toHaveLength(1);
}, 60_000);

test("google WebSocket archive of a message in a hidden-label thread reads as a miss and writes nothing", async () => {
  const f = await hosted("pi", {
    concrete: true,
    reversible: "allow",
    googlePolicy: "  gmail:\n    hidden_labels: [Label_12]\n",
    mcp: archiveMail(),
    script: async (bridge) => bridge.google!(ARCHIVE_HALL),
  });
  expect(f.result, "MCP_ARCHIVE_HIDDEN_TARGET").toMatchObject({
    ok: false,
    error: { code: "not_found", reason: null },
  });
  expect([f.cards.length, writesOf(f).length]).toEqual([0, 0]);
}, 60_000);

test("google WebSocket archive enforces items_per_call and reversible_per_turn", async () => {
  const answers: GoogleToolResult[] = [];
  const f = await hosted("pi", {
    concrete: true,
    reversible: "allow",
    googlePolicy: "  limits: { items_per_call: 1, reversible_per_turn: 1 }\n",
    mcp: archiveMail(),
    script: async (bridge) => {
      answers.push(
        await bridge.google!({
          tool: "brain_google_gmail_modify",
          input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
        }),
      );
      answers.push(await bridge.google!(ARCHIVE_HALL));
      return bridge.google!(ARCHIVE_SWINE);
    },
  });
  expect(answers[0], "MCP_ARCHIVE_ITEMS_PER_CALL").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "items_per_call" },
  });
  expect(answers[1], "MCP_ARCHIVE_WITHIN_TURN").toMatchObject({ ok: true, admission: "policy" });
  expect(f.result, "MCP_ARCHIVE_TURN_LIMIT_ASKS").toMatchObject({ ok: true, admission: "card" });
  expect(f.cards).toHaveLength(1);
  expect(writesOf(f).map((request) => request.params.arguments?.messageId)).toEqual([HALL, SWINE]);
}, 60_000);

// G2: journal is kept from google, and an earlier turn of this conversation showed it (#5519).
const ROUTED_AWAY = "providers: [{ paths: [journal/**], allow: [anthropic] }]\n";
const showedJournal = (app: App) => {
  seedServingDb(app.db, (seeding) =>
    seeding
      .query(
        "INSERT INTO session_provider_exposure (turn_id, session_id, recipient, visible, hidden, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("turn-earlier", SESSION, "anthropic", '["journal"]', "[]", Date.now()),
  );
};

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket archive in a conversation routed away from Google sends Google nothing, its pre-read included (#5519)`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      googlePolicy: ROUTED_AWAY,
      prepare: showedJournal,
      mcp: archiveMail(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_ROUTED_AWAY_REFUSED").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "recipient_restricted" },
    });
    expect(f.fake.requests, "MCP_ROUTED_AWAY_NOTHING_SENT").toEqual([]);
    expect(f.cards, "MCP_ROUTED_AWAY_NO_CARD").toEqual([]);
  }, 60_000);

test("google WebSocket archive the policy denies sends Google nothing, its pre-read included (#5519)", async () => {
  const f = await hosted("pi", {
    concrete: true,
    googlePolicy: "  operations: { gmail.modify: deny }\n",
    mcp: archiveMail(),
    script: async (bridge) => bridge.google!(ARCHIVE_HALL),
  });
  expect(f.result, "MCP_DENIED_REFUSED").toMatchObject({
    ok: false,
    error: { code: "policy_denied", reason: "operation_denied" },
  });
  expect(f.fake.requests, "MCP_DENIED_NOTHING_SENT").toEqual([]);
  expect(f.cards, "MCP_DENIED_NO_CARD").toEqual([]);
}, 60_000);

/** Google asks to confirm the label update (#4211 scope 6), with dialog text the model must never see. */
const CONFIRMING = (extra: Record<string, Step | Step[]> = {}) =>
  archiveMail({
    [`update_message_labels ${HALL}`]: [
      { result: prompt() },
      { data: { messageId: HALL, labelIds: ["CATEGORY_PERSONAL"] } },
    ],
    ...extra,
  });

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket denies Google's confirmation of a card-less write`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      reversible: "allow",
      mcp: CONFIRMING(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_CONFIRM_CARD_LESS_DENIED").toMatchObject({
      ok: false,
      error: { code: "approval_denied", reason: "confirmation_not_shown" },
    });
    expect(
      writesOf(f).map((request) => request.params.inputResponses ?? null),
      "MCP_CONFIRM_CARD_LESS_NO_ANSWER",
    ).toEqual([null]);
    expect(JSON.stringify(f.result), "MCP_CONFIRM_MODEL_NEVER_SEES").not.toMatch(
      /Penelope waits|Loom/,
    );
    expect(JSON.stringify(f.sent), "MCP_CONFIRM_NO_FRAME_CARRIES_GOOGLE_TEXT").not.toContain(
      "Penelope waits at the loom",
    );
    expect(f.cards).toEqual([]);
    expect(
      f.app.db.query("SELECT COUNT(*) n FROM google_inverses").get(),
      "MCP_CONFIRM_DENIED_WITHDRAWS_INVERSE",
    ).toEqual({ n: 0 });
    expect(
      googleCalls(f.app).map((event) => event.payload.confirmations),
      "MCP_CONFIRM_AUDIT_METADATA",
    ).toEqual([
      [
        {
          tool: "update_message_labels",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "none",
          choice: null,
          reason: "card_less",
        },
      ],
    ]);
  }, 60_000);

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket answers Google's confirmation Allow once after the call's own approved card`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      mcp: CONFIRMING(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_CONFIRM_CARD_ALLOWED").toMatchObject({
      ok: true,
      admission: "card",
      result: ARCHIVED,
    });
    expect(
      writesOf(f).map((request) => request.params.inputResponses ?? null),
      "MCP_CONFIRM_ALLOW_ONCE",
    ).toEqual([
      null,
      { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
    ]);
    expect(f.cards).toHaveLength(1);
    expect(JSON.stringify(f.result)).not.toContain("Penelope waits at the loom");
    expect(googleCalls(f.app).map((event) => event.payload.confirmations)).toEqual([
      [
        {
          tool: "update_message_labels",
          choices: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
          answeredBy: "card",
          choice: "ALLOW_ONCE",
          reason: null,
        },
      ],
    ]);
  }, 60_000);

for (const answer of ["edit", "decline"] as const)
  test(`google WebSocket ${answer} sends Google neither the write nor a confirmation`, async () => {
    const f = await hosted("pi", {
      concrete: true,
      answer,
      mcp: CONFIRMING(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "MCP_CONFIRM_NOT_APPROVED").toMatchObject({
      ok: false,
      error: { code: "approval_declined" },
    });
    expect(writesOf(f), "MCP_CONFIRM_NOT_APPROVED_NO_WRITE").toEqual([]);
  }, 60_000);

// ------------------------------------------------------------------ #5518 the Gmail write scope

for (const backend of ["claude", "pi"] as const)
  test(`google ${backend} WebSocket write on a read-only connection refuses write_scope_missing before any pre-read, card or Google request`, async () => {
    const f = await hosted(backend, {
      concrete: true,
      readOnly: true,
      mcp: archiveMail(),
      script: async (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(f.result, "WS_READ_ONLY_WRITE_REFUSED").toEqual({
      ok: false,
      tool: "brain_google_gmail_modify",
      error: {
        code: "unavailable",
        reason: "write_scope_missing",
        message: expect.stringContaining("brain google connect --write"),
      },
    });
    expect(
      [f.cards.length, f.fake.requests.length, f.dispatches],
      "WS_READ_ONLY_NO_CARD_NO_REQUEST",
    ).toEqual([0, 0, 0]);
    expect(
      googleCalls(f.app).map((event) => event.payload),
      "WS_READ_ONLY_REFUSAL_AUDITED",
    ).toEqual([expect.objectContaining({ outcome: "refused", reason: "write_scope_missing" })]);
  }, 60_000);

// #5756: a Gmail write passes the training gate before anything reaches Google, its pre-reads included. Through
// createApp, the real WebSocket handlers and the toolkit handler both backends call, with the production write
// factories over the fake MCP server: with no confirmation for the turn's provider and account, each write tool shows
// Brain's warning first, and Don't send sends Google nothing.
const UNTRAINED_WRITES: GoogleToolCall[] = [
  ARCHIVE_HALL,
  { tool: "brain_google_gmail_trash", input: { message_ids: [HALL] } },
  {
    tool: "brain_google_gmail_draft",
    input: {
      action: "create",
      to: ["penelope@example.com"],
      subject: "Ithaca",
      body: "The ship is ready.",
    },
  },
  SEND,
];
for (const backend of ["claude", "pi"] as const)
  for (const call of UNTRAINED_WRITES)
    test(`google ${backend} WebSocket ${call.tool} with no training confirmation warns first, and Don't send sends Google nothing (#5756)`, async () => {
      const f = await hosted(backend, {
        concrete: true,
        untrained: true,
        answer: "decline",
        googlePolicy: SEND_TO,
        mcp: archiveMail(sendMail()),
        script: async (bridge) => bridge.google!(call),
      });
      expect(
        f.cards.map((card) => card.input),
        `WS_WRITE_TRAINING_WARNING ${call.tool}`,
      ).toEqual([
        { request: "training", recipient: RECIPIENTS[backend], account: "odysseus@example.com" },
      ]);
      expect(f.result, `WS_WRITE_TRAINING_DECLINED ${call.tool}`).toMatchObject({
        ok: false,
        error: { code: "approval_declined", reason: "training_declined" },
      });
      expect(f.fake.requests, `WS_WRITE_NOTHING_REACHES_GOOGLE ${call.tool}`).toEqual([]);
    }, 60_000);

describe("the real app names allowance voids in its brain log (#5604 item 72)", () => {
  test("a turn under another policy than the one its host saw last voids the allowances granted under that one, and the brain log says so", async () => {
    const OLD_POLICY = "e".repeat(64);
    const f = await hosted("pi", {
      // Once the host holds its lease: it saw another policy last, and an allowance was granted under that one.
      prepare: (app) => {
        const { host_epoch: epoch } = app.db
          .query("SELECT host_epoch FROM google_host_leases")
          .get() as { host_epoch: string };
        seedServingDb(app.db, (seeding) => {
          seeding.run("INSERT INTO sessions(id,created_at,last_active_at) VALUES('aeaea-old',1,1)");
          seeding
            .query("INSERT INTO google_policy_observations(host_epoch,policy_hash) VALUES (?,?)")
            .run(epoch, OLD_POLICY);
          seeding
            .query(
              `INSERT INTO google_session_allowances VALUES('aeaea-old','odysseus','ithaca-brain','odysseus@example.com',
                'gmail.modify','archive',?,?,'card-old',1,86400001,100)`,
            )
            .run(epoch, OLD_POLICY);
        });
      },
    });
    expect(
      f.app.db.query("SELECT COUNT(*) AS n FROM google_session_allowances").get(),
      "APP_TURN_VOIDED_THE_OLD_POLICYS_ALLOWANCE",
    ).toEqual({ n: 0 });
    expect(
      f.observability.logs
        .find({ scope: "brain", body: "Google session allowances voided" })
        .map((record) => [record.severity, record.body]),
      "APP_ALLOWANCE_VOID_IN_BRAIN_LOG",
    ).toEqual([
      [
        "WARN",
        "Google session allowances voided: a policy change was seen for brain ithaca-brain; 1 allowance granted under another policy no longer serves.",
      ],
    ]);
  });
});

// #6027: a transient hold met after the owner answered a Gmail write card. Each hold begins as the card's allowing
// answer settles, before the engine's next check, and clears HOLD_MS later. A journal observation or a scope pause is
// waited out and the approved write goes once it clears; a sibling's evidence write moves the safety the card was
// approved under, so it needs a fresh card; lost authority says so. Only a turn that really ended says it ended.
describe("a hold met after a Gmail write card's answer (#6027)", () => {
  /** How long the test keeps a hold before clearing it; not a product timing. */
  const HOLD_MS = 300;
  type Writer = ReturnType<typeof writeWorker.openSqliteWriter>;
  type Arm = "journal" | "scope" | "evidence" | "revoked" | "ended";
  /** The app's writers as it opens them: a sibling's evidence write is held pending on its main one. */
  const captureWriters = () => {
    const writers: Writer[] = [];
    const open = writeWorker.openSqliteWriter;
    const spy = spyOn(writeWorker, "openSqliteWriter").mockImplementation((...args) => {
      const writer = open(...args);
      writers.push(writer);
      return writer;
    });
    cleanups.push(() => spy.mockRestore());
    return writers;
  };
  /** Begins `arm` as a Google card's allowing answer settles, before the engine resumes; a hold clears HOLD_MS later. */
  function atAnswer(arm: Arm, writers: Writer[] = []) {
    const state = { started: 0, cleared: 0, reasons: [] as string[] };
    let active = false,
      release!: () => void;
    const clearedHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let channel: ReturnType<Writer["channel"]> | undefined;
    const spies: Array<{ mockRestore(): void }> = [];
    cleanups.push(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });
    const clear = (after?: () => void) =>
      setTimeout(() => {
        active = false;
        state.cleared = performance.now();
        after?.();
        release();
      }, HOLD_MS);
    const prepare = (app: App) => {
      const host = app.wsHost;
      if (arm === "scope") {
        const scope = host.scope!,
          paused = scope.isPaused.bind(scope);
        spies.push(spyOn(scope, "isPaused").mockImplementation((id) => active || paused(id)));
      }
      if (arm === "journal") {
        const journal = host.journal!,
          isHeld = journal.isHeld.bind(journal),
          idle = journal.idle.bind(journal);
        spies.push(spyOn(journal, "isHeld").mockImplementation(() => active || isHeld()));
        spies.push(
          spyOn(journal, "idle").mockImplementation(() =>
            active ? clearedHold.then(() => idle()) : idle(),
          ),
        );
      }
      if (arm === "revoked") {
        const authorized = host.isPrincipalAuthorized.bind(host);
        spies.push(
          spyOn(host, "isPrincipalAuthorized").mockImplementation(
            (id) => !active && authorized(id),
          ),
        );
      }
      if (arm === "evidence") channel = writers[0]!.channel(probe, undefined);
      const start = (turnId: string) => {
        state.started = performance.now();
        if (arm === "ended") return void app.cancelActiveTurns();
        active = true;
        if (arm === "revoked") return;
        if (arm !== "evidence") return void clear();
        // A sibling connection's evidence write in this turn's scope, reserved now and held on the app's writer.
        const writes = host.activity!.governanceWrites!,
          db = host.activity!.governanceDb!;
        const own = db.query("SELECT id FROM safety_collections WHERE turn_id=?").get(turnId) as {
          id: string;
        };
        const entered = new Int32Array(new SharedArrayBuffer(4)),
          unblock = new Int32Array(new SharedArrayBuffer(4));
        const held = channel!.call("hold", entered, unblock, watchdogMs(15_000));
        const evidence = writes.firstTaint({
          kind: "taint",
          turnId,
          sessionId: SESSION,
          actor: "interactive",
          model: null,
          profile: "governed",
          payload: {
            source: "egress_connection",
            tool: null,
            detail: null,
            occurrence: occurrence(own.id, "proxy_input", "ithaca-connection", "open"),
          },
        });
        state.reasons = writes.safety(turnId, SESSION).reasons;
        cleanups.push(() => Promise.all([held, evidence]).then(() => {}));
        clear(() => {
          Atomics.store(unblock, 0, 1);
          Atomics.notify(unblock, 0);
        });
      };
      const settle = host.coordinator.settleApproval.bind(host.coordinator);
      spies.push(
        spyOn(host.coordinator, "settleApproval").mockImplementation(
          (toolUseId, claimed, decision, response) => {
            const settled = settle(toolUseId, claimed, decision, response);
            if (settled && decision.behavior === "allow" && toolUseId.startsWith("google-"))
              if (!state.started) start(claimed.turnId);
            return settled;
          },
        ),
      );
    };
    return {
      state,
      prepare,
      /** The evidence arm's probe channel is ready before the turn begins. */
      ready: async () => {
        await channel?.ready;
      },
    };
  }
  const archive = async (arm: Arm, writers?: Writer[]) => {
    const at = atAnswer(arm, writers);
    let writtenAt = 0;
    const f = await hosted("pi", {
      concrete: true,
      mcp: archiveMail(),
      prepare: at.prepare,
      onMcp: (_app, name) => {
        if (name === "update_message_labels") writtenAt = performance.now();
      },
      script: async (bridge) => {
        await at.ready();
        return bridge.google!(ARCHIVE_HALL);
      },
    });
    expect(at.state.started, `${arm.toUpperCase()}_BEGAN_AT_THE_ANSWER`).toBeGreaterThan(0);
    expect(f.cards, `${arm.toUpperCase()}_ONE_CARD`).toHaveLength(1);
    return { f, at, writtenAt };
  };

  for (const arm of ["journal", "scope"] as const)
    test(`a ${arm === "journal" ? "journal observation" : "scope pause"} met after the answer is waited out, and the approved archive goes once it clears`, async () => {
      const { f, at, writtenAt } = await archive(arm);
      expect(f.result, `HELD_${arm.toUpperCase()}_ANSWER_DISPATCHES`).toMatchObject({
        ok: true,
        admission: "card",
        result: ARCHIVED,
      });
      expect(writesOf(f), `HELD_${arm.toUpperCase()}_WRITE_ONCE`).toHaveLength(1);
      expect(writtenAt, `HELD_${arm.toUpperCase()}_NOTHING_SENT_WHILE_HELD`).toBeGreaterThanOrEqual(
        at.state.cleared,
      );
    }, 60_000);

  test("a sibling's evidence write pending at the answer is waited out, and the safety it moved needs a fresh card, never the turn's end", async () => {
    const { f, at } = await archive("evidence", captureWriters());
    expect(at.state.reasons, "EVIDENCE_PENDING_AT_THE_ANSWER").toContain("recording_pending");
    expect(f.result, "EVIDENCE_HELD_ANSWER_NEEDS_A_FRESH_CARD").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "safety_changed" },
    });
    expect(JSON.stringify(f.result), "EVIDENCE_NEVER_TURN_ENDED").not.toContain("turn ended");
    expect(writesOf(f), "EVIDENCE_NOTHING_SENT").toHaveLength(0);
  }, 60_000);

  test("authority lost after the answer refuses authority_lost, and says not to call again, never that the turn ended", async () => {
    const { f } = await archive("revoked");
    expect(f.result, "REVOKED_AFTER_ANSWER_AUTHORITY_LOST").toMatchObject({
      ok: false,
      error: {
        code: "policy_denied",
        reason: "authority_lost",
        message:
          "Your sign-in or authority changed before this change ran; nothing was changed. Do not call again until the owner signs in again.",
      },
    });
    expect(writesOf(f), "REVOKED_NOTHING_SENT").toHaveLength(0);
  }, 60_000);

  test("a turn that really ended after the answer still refuses cancelled, saying the turn ended", async () => {
    const { f } = await archive("ended");
    expect(f.result, "ENDED_AFTER_ANSWER_CANCELLED").toMatchObject({
      ok: false,
      error: {
        code: "policy_denied",
        reason: "cancelled",
        message:
          "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
      },
    });
    expect(writesOf(f), "ENDED_NOTHING_SENT").toHaveLength(0);
  }, 60_000);

  test("a hold that begins among the re-preparation's reads stops that preparation, is waited out, and the re-preparation runs again", async () => {
    let active = false,
      cleared = 0,
      writtenAt = 0,
      messageReads = 0,
      release!: () => void;
    const clearedHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const names: string[] = [];
    const f = await hosted("pi", {
      concrete: true,
      mcp: archiveMail(),
      prepare: (app) => {
        const journal = app.wsHost.journal!,
          isHeld = journal.isHeld.bind(journal),
          idle = journal.idle.bind(journal);
        const spies = [
          spyOn(journal, "isHeld").mockImplementation(() => active || isHeld()),
          spyOn(journal, "idle").mockImplementation(() =>
            active ? clearedHold.then(() => idle()) : idle(),
          ),
        ];
        cleanups.push(() => {
          for (const spy of spies) spy.mockRestore();
        });
      },
      // Two messages, so two reads in each preparation: the re-preparation's first read reaches Google, and a journal
      // observation begins before its second read's check (`admitGoogleWriteRead`), as the live session's log shows.
      onMcp: (_app, name) => {
        names.push(name);
        if (name === "update_message_labels") writtenAt = performance.now();
        if (name === "get_message" && ++messageReads === 3) {
          active = true;
          setTimeout(() => {
            active = false;
            cleared = performance.now();
            release();
          }, HOLD_MS);
        }
      },
      script: (bridge) =>
        bridge.google!({
          tool: "brain_google_gmail_modify",
          input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
        }),
    });
    // The live session's log line: the re-preparation's read check stopped it as the turn's end.
    expect(
      f.observability.logs
        .records()
        .filter((record) => record.body.includes("Google write failed"))
        .map((record) => record.body),
      "REPREPARATION_HOLD_NO_PREPARATION_FAILURE",
    ).toEqual([]);
    expect(f.result, "REPREPARATION_HOLD_WAITED_OUT").toMatchObject({
      ok: true,
      admission: "card",
      result: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
    });
    // Two reads first, one before the hold stopped the re-preparation, then the whole re-preparation again.
    expect(messageReads, "REPREPARATION_RUNS_AGAIN").toBe(5);
    expect(
      names.filter((name) => name === "update_message_labels").length,
      "REPREPARATION_WRITES",
    ).toBeGreaterThan(0);
    expect(writtenAt, "REPREPARATION_NOTHING_SENT_WHILE_HELD").toBeGreaterThanOrEqual(cleared);
  }, 60_000);

  test("the card's answer itself leaves no scope pause, journal hold or pending evidence at the engine's next checks", async () => {
    const seen = { paused: [] as boolean[], held: [] as boolean[], recorded: [] as boolean[] };
    let answered = false,
      sent = false;
    const f = await hosted("pi", {
      concrete: true,
      reversible: "allow",
      mcp: archiveMail(),
      // A tainted turn, as in the live session: a content read first, so the archive asks.
      script: async (bridge) => {
        await bridge.google!({
          tool: "brain_google_gmail_read",
          input: { target: "message", id: HALL_REPLY, view: "content" },
        });
        return bridge.google!(ARCHIVE_HALL);
      },
      onMcp: (_app, name) => {
        if (name === "update_message_labels") sent = true;
      },
      prepare: (app) => {
        const host = app.wsHost,
          scope = host.scope!,
          journal = host.journal!,
          writes = host.activity!.governanceWrites!;
        const paused = scope.isPaused.bind(scope),
          isHeld = journal.isHeld.bind(journal),
          available = writes.recordingAvailable.bind(writes),
          settle = host.coordinator.settleApproval.bind(host.coordinator);
        const watching = () => answered && !sent;
        const spies = [
          spyOn(scope, "isPaused").mockImplementation((id) => {
            const value = paused(id);
            if (watching()) seen.paused.push(value);
            return value;
          }),
          spyOn(journal, "isHeld").mockImplementation(() => {
            const value = isHeld();
            if (watching()) seen.held.push(value);
            return value;
          }),
          spyOn(writes, "recordingAvailable").mockImplementation((...args) => {
            const value = available(...args);
            if (watching()) seen.recorded.push(value);
            return value;
          }),
          spyOn(host.coordinator, "settleApproval").mockImplementation((...args) => {
            const settled = settle(...args);
            if (settled && args[0].startsWith("google-")) answered = true;
            return settled;
          }),
        ];
        cleanups.push(() => {
          for (const spy of spies) spy.mockRestore();
        });
      },
    });
    expect(f.cards[0], "ANSWER_TAINTED_CARD").toMatchObject({ input: { tainted: true } });
    expect(f.result, "ANSWER_DISPATCHES").toMatchObject({ ok: true, admission: "card" });
    expect(seen.paused.length, "ANSWER_CHECKS_RAN").toBeGreaterThan(0);
    expect(seen.paused.includes(true), "ANSWER_LEAVES_NO_SCOPE_PAUSE").toBe(false);
    expect(seen.held.includes(true), "ANSWER_LEAVES_NO_JOURNAL_HOLD").toBe(false);
    expect(seen.recorded.includes(false), "ANSWER_LEAVES_NO_PENDING_EVIDENCE").toBe(false);
  }, 60_000);

  test("a sibling refused for size leaves the other call's card answerable; its end holds the journal, and that is waited out", async () => {
    let app!: App,
      sibling: GoogleToolResult | undefined,
      heldBySiblingEnd: boolean | undefined,
      siblingEnded!: () => void;
    const ended = new Promise<void>((resolve) => {
      siblingEnded = resolve;
    });
    const f = await hosted("pi", {
      concrete: true,
      mcp: archiveMail(),
      googlePolicy: "  limits: { items_per_call: 1 }\n",
      prepare: (a) => {
        app = a;
      },
      // As in the live session's first turn: the card is answered once its sibling has been refused and has ended.
      beforeAnswer: () => ended,
      script: async (bridge) => {
        const archived = bridge.google!(ARCHIVE_HALL);
        sibling = await bridge.google!({
          tool: "brain_google_gmail_modify",
          input: { message_ids: [HALL, SWINE], remove_label_ids: ["INBOX"] },
        });
        // The backend reports the refused sibling's end with no execution evidence, as Claude or a pi worker with extensions
        // does, so it is unproven (`toolObservation`, #6042) and starts a journal observation, which holds every turn's host effects.
        bridge.emit({
          type: "tool_use_start",
          toolUseId: "toolu_sibling",
          toolName: "brain_google_gmail_modify",
        });
        bridge.emit({
          type: "tool_result",
          toolUseId: "toolu_sibling",
          output: JSON.stringify(sibling),
          isError: true,
        });
        heldBySiblingEnd = app.wsHost.journal!.isHeld();
        siblingEnded();
        return archived;
      },
    });
    expect(sibling, "SIBLING_REFUSED_FOR_SIZE").toMatchObject({
      ok: false,
      error: { code: "policy_denied", reason: "items_per_call" },
    });
    expect(heldBySiblingEnd, "SIBLING_END_HOLDS_THE_JOURNAL").toBe(true);
    expect(f.cards, "SIBLING_ONE_CARD").toHaveLength(1);
    expect(f.result, "SIBLING_REFUSAL_LEAVES_THE_CARD_ANSWERABLE").toMatchObject({
      ok: true,
      admission: "card",
      result: ARCHIVED,
    });
    expect(writesOf(f), "SIBLING_ARCHIVE_ONCE").toHaveLength(1);
  }, 60_000);
});

// #6027 review F1: a write's preparation reads `get_message`, and Google asks to approve that read (`input_required`).
// A hold that begins once the read's request reached Google, before the approval's first check, stops the read there:
// the approval declines it and stops the preparation as held, so the engine waits the hold out with the account lock
// released and prepares again. A turn that really ended, or whose principal lost authority, refuses as it does at the
// engine's own checks: neither is waited out.
describe("a hold met at a Gmail write preparation's read approval (#6027)", () => {
  /** How long the test keeps a hold before clearing it; not a product timing. */
  const HOLD_MS = 300;
  type Arm = "journal" | "ended" | "revoked";
  const hallMessage = (
    ithacaMail()[`get_thread ${HALL}`]!.data as { messages: Record<string, unknown>[] }
  ).messages[0]!;
  /**
   * Archives the hall message with Google asking approval of every `get_message`: the first preparation's on the
   * owner's read card, the re-preparation's answered by the write itself. `arm` begins as the `at`-th `get_message`
   * reaches Google, after its request passed the write's own read checks: 1, the first preparation's, before any card;
   * 3, the re-preparation's, after the write card's answer. A journal observation clears HOLD_MS later.
   */
  async function preparationRead(arm: Arm, at: 1 | 3) {
    const state = { started: 0, cleared: 0, writtenAt: 0, reads: 0, cardsWhileHeld: 0 };
    let active = false,
      release!: () => void;
    const clearedHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Google asks (`input_required`) on each read's first request and answers the one that carries the approval; a read
    // whose approval was declined sends no second request.
    const asked: Step = { result: prompt() },
      answered: Step = { data: hallMessage };
    const f = await hosted("pi", {
      concrete: true,
      mcp: archiveMail({
        [`get_message ${HALL}`]:
          at === 1
            ? [asked, asked, answered, asked, answered]
            : [asked, answered, asked, asked, answered],
      }),
      prepare: (app) => {
        const host = app.wsHost,
          spies: Array<{ mockRestore(): void }> = [];
        if (arm === "journal") {
          const journal = host.journal!,
            isHeld = journal.isHeld.bind(journal),
            idle = journal.idle.bind(journal);
          spies.push(spyOn(journal, "isHeld").mockImplementation(() => active || isHeld()));
          spies.push(
            spyOn(journal, "idle").mockImplementation(() =>
              active ? clearedHold.then(() => idle()) : idle(),
            ),
          );
        }
        if (arm === "revoked") {
          const authorized = host.isPrincipalAuthorized.bind(host);
          spies.push(
            spyOn(host, "isPrincipalAuthorized").mockImplementation(
              (id) => !active && authorized(id),
            ),
          );
        }
        cleanups.push(() => {
          for (const spy of spies) spy.mockRestore();
        });
      },
      beforeAnswer: () => {
        if (active) state.cardsWhileHeld++;
      },
      onMcp: (app, name) => {
        if (name === "update_message_labels") state.writtenAt = performance.now();
        if (name !== "get_message" || ++state.reads !== at) return;
        state.started = performance.now();
        if (arm === "ended") return void app.cancelActiveTurns();
        active = true;
        if (arm === "journal")
          setTimeout(() => {
            active = false;
            state.cleared = performance.now();
            release();
          }, HOLD_MS);
      },
      script: (bridge) => bridge.google!(ARCHIVE_HALL),
    });
    expect(state.started, `${arm.toUpperCase()}_${at}_BEGAN_AT_THE_READ`).toBeGreaterThan(0);
    // Which of the hall message's requests carried an approval's answer.
    const answers = f.fake
      .callsOf("get_message")
      .map((request) => request.params.inputResponses !== undefined);
    return { f, state, answers };
  }

  test("an approved archive whose re-preparation read Google asks to approve meets a journal observation there, waits it out, and goes once it clears", async () => {
    const { f, state, answers } = await preparationRead("journal", 3);
    expect(f.result, "HELD_READ_APPROVAL_AFTER_CARD_DISPATCHES").toMatchObject({
      ok: true,
      admission: "card",
      result: ARCHIVED,
    });
    // The first preparation's read, asked and answered on the owner's card; the re-preparation's, asked while held and
    // declined, so never answered; then the re-preparation again, its read asked and answered by the write.
    expect(answers, "HELD_READ_APPROVAL_AFTER_CARD_READS").toEqual([
      false,
      true,
      false,
      false,
      true,
    ]);
    expect(
      f.cards.map((card) => (card.input as { request?: string }).request ?? "write"),
      "HELD_READ_APPROVAL_AFTER_CARD_CARDS",
    ).toEqual(["read", "write"]);
    expect(writesOf(f), "HELD_READ_APPROVAL_AFTER_CARD_WRITE_ONCE").toHaveLength(1);
    expect(
      state.writtenAt,
      "HELD_READ_APPROVAL_AFTER_CARD_NOTHING_SENT_WHILE_HELD",
    ).toBeGreaterThanOrEqual(state.cleared);
    expect(
      f.observability.logs
        .records()
        .filter((record) => record.body.includes("Google write failed"))
        .map((record) => record.body),
      "HELD_READ_APPROVAL_AFTER_CARD_NO_PREPARATION_FAILURE",
    ).toEqual([]);
  }, 60_000);

  test("an archive whose first preparation read Google asks to approve meets a journal observation there, before any card, waits it out, and goes once it clears", async () => {
    const { f, state, answers } = await preparationRead("journal", 1);
    expect(f.result, "HELD_READ_APPROVAL_BEFORE_CARD_DISPATCHES").toMatchObject({
      ok: true,
      admission: "card",
      result: ARCHIVED,
    });
    // The first preparation's read, asked while held and declined with no card; the preparation again, its read asked
    // and answered on the owner's card; then the re-preparation's, answered by the write.
    expect(answers, "HELD_READ_APPROVAL_BEFORE_CARD_READS").toEqual([
      false,
      false,
      true,
      false,
      true,
    ]);
    expect(
      f.cards.map((card) => (card.input as { request?: string }).request ?? "write"),
      "HELD_READ_APPROVAL_BEFORE_CARD_CARDS",
    ).toEqual(["read", "write"]);
    expect(state.cardsWhileHeld, "HELD_READ_APPROVAL_BEFORE_CARD_NO_CARD_WHILE_HELD").toBe(0);
    expect(writesOf(f), "HELD_READ_APPROVAL_BEFORE_CARD_WRITE_ONCE").toHaveLength(1);
    expect(
      state.writtenAt,
      "HELD_READ_APPROVAL_BEFORE_CARD_NOTHING_SENT_WHILE_HELD",
    ).toBeGreaterThanOrEqual(state.cleared);
  }, 60_000);

  test("a turn that really ended at the re-preparation's read approval still refuses cancelled, saying the turn ended", async () => {
    const { f, answers } = await preparationRead("ended", 3);
    expect(f.result, "ENDED_AT_READ_APPROVAL_CANCELLED").toMatchObject({
      ok: false,
      error: {
        code: "policy_denied",
        reason: "cancelled",
        message:
          "The turn ended before dispatch; nothing was changed. Call again in a current turn.",
      },
    });
    expect(answers.slice(2), "ENDED_AT_READ_APPROVAL_NOT_ANSWERED").toEqual([false]);
    expect(writesOf(f), "ENDED_AT_READ_APPROVAL_NOTHING_SENT").toHaveLength(0);
  }, 60_000);

  test("authority lost at the re-preparation's read approval refuses authority_lost, never waited out and never that the turn ended", async () => {
    const { f, answers } = await preparationRead("revoked", 3);
    expect(f.result, "REVOKED_AT_READ_APPROVAL_AUTHORITY_LOST").toMatchObject({
      ok: false,
      error: {
        code: "policy_denied",
        reason: "authority_lost",
        message:
          "Your sign-in or authority changed before this change ran; nothing was changed. Do not call again until the owner signs in again.",
      },
    });
    expect(answers.slice(2), "REVOKED_AT_READ_APPROVAL_NOT_ANSWERED").toEqual([false]);
    expect(writesOf(f), "REVOKED_AT_READ_APPROVAL_NOTHING_SENT").toHaveLength(0);
  }, 60_000);
});
