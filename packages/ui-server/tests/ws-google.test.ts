import { prompt, type Step } from "../../common/tests/support/google-mcp.js";
import type { ClientMessage, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { ithacaMail } from "./fixtures/google-host-fixture.js";
/**
 * The server's own Gmail tools wiring (#4207; plan docs/plans/google-workspace.md
 * §6, §11 "End to end"): createApp builds the host Gmail tools over the host's
 * Google credential, and a first-party backend's turn reaches them through
 * the bridge with the shared toolkit handler, over the real WebSocket
 * handlers. A structured search taints nothing and the session's safety
 * projection stays normal with the call's collector obligation discharged; a
 * content read records `google_result` before its text returns, and a failed
 * record withholds it; a routing refusal sends MCP nothing; a principal other
 * than the owner is refused; a hidden-label thread is absent from search and
 * `not_found` on a read.
 *
 * Keyless and offline: the fake MCP server from packages/common/tests/support only,
 * handed to createApp's internal test seam; the credential home is a fresh
 * directory outside every temp area; the token key is a sentinel.
 */
import { installFixtureNativeStartupViews } from "./helpers/fixture-native-startup.js";
installFixtureNativeStartupViews();
import { createNativeJournalFixture } from "./helpers/native-journal-fixture.js";
import { afterEach, expect, spyOn, test } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import {
  googleTrainingRecipientKey,
  GOOGLE_CALENDAR_APPROVAL_SCHEMA,
  type GoogleReadAnswered,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { googleBrainId, openGoogleLedger } from "@schlessera/brain-common/internal/google-ledger";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import * as sdk from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.js";
import * as hostModule from "../src/google/host.js";
import * as writeEngine from "../src/google/write-engine.js";
import { createApp } from "../src/app.js";
import { testServerConfig } from "./helpers/test-config";
import { until } from "../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import {
  createRecordingObservability,
  type RecordingObservability,
} from "../src/observability/index.js";
import { createWsHandlers } from "../src/ws/connection.js";
import { resendPendingInteractive } from "../src/ws/resend.js";
import type { WSContext } from "../src/ws/clients.js";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createPrincipal } from "../src/db/principals.js";
import {
  GOVERNANCE_EVENT_SCHEMAS,
  queryGovernanceEvents,
  recordGovernanceEvent,
} from "../src/governance/events.js";
import { safetyProjection } from "../src/governance/safety-store.js";
import {
  calendarCatalog,
  HALL,
  HALL_TEXT,
  SWINE,
  createIthacaMcp,
  GOOGLE_TEST_KEY,
  googleTokenFetch,
  seedGoogleToken,
  ithacaPolicy,
} from "./fixtures/google-host-fixture.js";
import { governancePolicyReaderFor } from "../src/brain/governance-policy.js";
import { createGoogleAllowances, setup as setupAllowances } from "../src/google/allowances.js";
import { seedServingDb } from "./helpers/serving-seed.js";

const ROOT = resolve(import.meta.dir, "../../..");
const SESSION = "sess-ithaca-gmail";
const COOKIE_SECRET = "odysseus-gmail-cookie-secret-0123456789";
type Result = {
  ok: boolean;
  tool: string;
  result?: Record<string, unknown>;
  error?: { code: string; reason: string | null; message: string };
};
type Call = (tool: string, input: unknown) => Promise<Result>;
/**
 * The model provider each fake backend names for its turns (#5127): the exact origin its relay would forward
 * to. Its billing is unknown, as a backend with no billing classification reads.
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
// The toolkit handler both backends call, read from the namespace so its absence fails an assertion, not the module load.
const handleGoogleTool = (sdk as Record<string, unknown>).handleGoogleTool as
  | ((
      name: string,
      input: unknown,
      bridge: Pick<BackendBridge, "google">,
      sourceToolUseId?: string,
    ) => Promise<{ text: string; isError: boolean }>)
  | undefined;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Google home outside every temp area (the repository's own tmp directory), mode 0700. */
function googleHome(): string {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-gmail-home-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  return home;
}

/**
 * The turn script replaces the remote model. Calendar calls must still go
 * through each backend's actual registration, argument handling and reply.
 */
async function registeredCalendarCalls(
  backend: "pi" | "claude",
  brainPath: string,
  bridge: BackendBridge,
) {
  const sources = new Map<string, string>();
  const forwarding: BackendBridge = {
    ...bridge,
    google: async (call, source) => {
      if (source) sources.set(source, call.tool);
      return bridge.google!(call, source);
    },
  };
  type Invoke = (
    name: string,
    input: unknown,
    id: string,
  ) => Promise<{ text: string; isError: boolean }>;
  let invoke: Invoke;
  if (backend === "pi") {
    const { createPiBridgeTools } = await import("../../ui-backend-pi/src/bridge-tools.js");
    const { createTurnContext } = await import("../../ui-backend-pi/src/turn-context.js");
    const turn = createTurnContext();
    turn.bridge = forwarding;
    const tools = createPiBridgeTools({
      brainPath,
      turn,
      capabilities: { google: true, calendarTools: true },
    });
    invoke = async (name, input, id) => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`Missing registered Pi tool ${name}`);
      try {
        const answer = await tool.execute(
          id,
          input as Record<string, unknown>,
          new AbortController().signal,
          undefined,
          undefined as never,
        );
        const first = answer.content[0];
        if (first?.type !== "text") throw new Error("Missing Pi tool result");
        return { text: first.text, isError: false };
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return { text: error.message, isError: true };
      }
    };
  } else {
    const { createBrainUiMcpServer } = await import("../../ui-backend-claude/src/ask-user-tool.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = createBrainUiMcpServer({
      google: forwarding,
      calendarTools: true,
      stableRoster: true,
      brainPath,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "ithaca-calendar", version: "1" });
    cleanups.push(() => client.close());
    await (server.instance as { connect(t: unknown): Promise<void> }).connect(serverSide);
    await client.connect(clientSide);
    invoke = async (name, input, id) => {
      const answer = (await client.callTool({
        name,
        arguments: input as Record<string, unknown>,
        _meta: { "claudecode/toolUseId": id },
      })) as { content: { text: string }[]; isError?: boolean };
      return { text: answer.content[0]!.text, isError: !!answer.isError };
    };
  }
  return async (name: string, input: unknown, id: string) => {
    const answer = await invoke(name, input, id);
    expect(sources.get(id), `CALENDAR_REGISTERED_FORWARD_${backend}`).toBe(name);
    expect(answer.isError).toBe(!JSON.parse(answer.text).ok);
    return answer;
  };
}

async function hostedTurn(
  backendId: "pi" | "claude",
  script: (
    call: Call,
    bridge: BackendBridge,
    app: Awaited<ReturnType<typeof createApp>>,
    brain: string,
  ) => Promise<void>,
  options: {
    scenario?: Record<string, Step | Step[]>;
    calendarScopes?: string[];
    connectedEmail?: string;
    answer?: (frame: ServerMessage, resend: () => void) => ClientMessage | undefined;
    policy?: string;
    principal?: "owner" | "agent";
    exposure?: { visible: string; hidden: string };
    /** Whether the owner already confirmed the turn's provider for the account (#5127); default yes. */
    trained?: boolean;
    inspect?: (
      app: Awaited<ReturnType<typeof createApp>>,
      reload: () => Promise<void>,
      frames: string[],
      principal: ReturnType<typeof createPrincipal>,
    ) => void | Promise<void>;
    prepare?: (
      app: Awaited<ReturnType<typeof createApp>>,
      fake: ReturnType<typeof createIthacaMcp>,
    ) => void;
    /** The owner's socket declares host outcomes in its hello before the turn, so it is sent `tool_resolution`. */
    hello?: boolean;
    /**
     * After `inspect`, the host restarts: the app closes and a new one opens over the same database (#5604 item 67).
     * `connect` opens a socket on it for the same principal, which says hello with host outcomes.
     */
    restarted?: (
      app: Awaited<ReturnType<typeof createApp>>,
      connect: () => Promise<{
        sent: ServerMessage[];
        send: (message: ClientMessage) => Promise<void>;
      }>,
    ) => void | Promise<void>;
  } = {},
) {
  const root = await mkdtemp(),
    brain = resolve(root, "brain");
  await createFixtureBrain(ROOT, brain);
  await mkdir(resolve(brain, "context/policies"), { recursive: true });
  await writeFile(
    resolve(brain, "context/policies/governance.md"),
    `---\nschema_version: 1\n${options.policy ?? ithacaPolicy()}\n---\nIthaca's Gmail rules.\n`,
  );
  const fake = createIthacaMcp(
    options.scenario,
    undefined,
    options.calendarScopes ? calendarCatalog() : undefined,
  );
  cleanups.push(() => fake.stop());
  const names = [
    "BRAIN_UI_GOOGLE_HOME",
    "BRAIN_UI_GOOGLE_TOKEN_KEY",
    "BRAIN_GOOGLE_LEDGER",
  ] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  Object.assign(process.env, {
    BRAIN_UI_GOOGLE_HOME: googleHome(),
    BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
  });
  await seedGoogleToken(
    process.env.BRAIN_UI_GOOGLE_HOME!,
    options.calendarScopes,
    options.connectedEmail,
  );
  let finished = false,
    scriptError: unknown,
    sequence = 0;
  const backend = makeFakeBackend({
    id: backendId,
    startTurn: async ({ bridge, inferenceRelayOrigin }) => {
      await bridge.inputSafety!.ready(backendId, 1);
      // As a first-party backend's relay does once it has started: the training gate's recipient origin and billing (#5550).
      inferenceRelayOrigin?.(RECIPIENTS[backendId].origin, RECIPIENTS[backendId].billing);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      try {
        const calendar = options.calendarScopes
          ? await registeredCalendarCalls(backendId, brain, bridge)
          : null;
        // As a backend runs a tool: admitted and owed before it runs, its result recorded after.
        const call: Call = async (tool, input) => {
          const id = `toolu_ithaca_${sequence++}`,
            visible = backendId === "claude" ? `mcp__brain-ui__${tool}` : tool;
          const safety = bridge.inputSafety!;
          safety.admitting?.(id, visible);
          await safety.begin(id, visible, input as Readonly<Record<string, unknown>>);
          await safety.allowed?.(id);
          const answer = calendar
            ? await calendar(tool, input, id)
            : handleGoogleTool
              ? await handleGoogleTool(tool, input, bridge, id)
              : {
                  isError: true,
                  text: JSON.stringify({
                    ok: false,
                    tool,
                    error: { code: "unavailable", reason: "no_toolkit_handler", message: "" },
                  }),
                };
          await safety.result(id, visible, answer.text, true);
          return JSON.parse(answer.text) as Result;
        };
        await script(call, bridge, app, brain);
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
  // The origin the backend names for its turns: the training gate's recipient (#5127).
  backend.inferenceOrigin = async () => RECIPIENTS[backendId].origin;
  const native = createNativeJournalFixture(brain, root),
    broker = native.serve();
  const passwordHash = await Bun.password.hash("the bow only Odysseus can string");
  const open = () =>
    createApp({
      config: testServerConfig(
        { brain, db: resolve(root, "ui.db") },
        {
          BRAIN_UI_NATIVE_BRAIN_SOCKET: broker.socketPath,
          AUTH_MODE: "password",
          NODE_ENV: "test",
          BRAIN_UI_PASSWORD_HASH: passwordHash,
          COOKIE_SECRET,
          BRAIN_UI_MODEL_DISCOVERY: "0",
          BRAIN_UI_PRICING_DISCOVERY: "0",
        },
      ),
      registry: createStaticBackendRegistry([backend], backend.id),
      observability: createRecordingObservability(),
      googleOverrides: { fetch: googleTokenFetch },
      googleMcpFetch: fake.fetch,
    } as Parameters<typeof createApp>[0]);
  let app = await open();
  const sent: string[] = [];
  try {
    const exposure = options.exposure;
    if (exposure)
      seedServingDb(app.db, (seeding) =>
        seeding
          .query(
            "INSERT INTO session_provider_exposure (turn_id, session_id, recipient, visible, hidden, recorded_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run("turn-earlier", SESSION, "anthropic", exposure.visible, exposure.hidden, Date.now()),
      );
    options.prepare?.(app, fake);
    const owner = seedServingDb(app.db, (seeding) =>
      createPrincipal(seeding, {
        authMethod: "password",
        label: "Odysseus Gmail",
        ttlSeconds: 60,
      }),
    );
    if (options.trained !== false)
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
            options.connectedEmail ?? "odysseus@example.com",
            owner.id,
            Date.now(),
          ),
      );
    const principal =
      options.principal === "agent"
        ? seedServingDb(app.db, (seeding) =>
            createPrincipal(seeding, {
              authMethod: "delegated",
              label: "Eurylochus agent",
              ttlSeconds: 60,
              createdBy: owner.id,
            }),
          )
        : owner;
    const handlers = createWsHandlers(app.wsHost, principal),
      ws = {
        send: (text: string) => {
          sent.push(text);
          const answer = options.answer?.(JSON.parse(text) as ServerMessage, () =>
            resendPendingInteractive(app.wsHost, ws, principal.id),
          );
          if (answer)
            queueMicrotask(() => {
              void handlers.onMessage({ data: JSON.stringify(answer) } as MessageEvent, ws);
            });
        },
        close() {},
        readyState: 1,
      } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    if (options.hello)
      handlers.onMessage(
        {
          data: JSON.stringify({
            type: "client_hello",
            protocolRev: 5,
            capabilities: { toolResolution: true },
          }),
        } as MessageEvent,
        ws,
      );
    handlers.onMessage(
      {
        data: JSON.stringify({
          type: "chat_message",
          text: "Find what Penelope wrote about the suitors",
          requestId: "gmail-request",
        }),
      } as MessageEvent,
      ws,
    );
    await until(
      () => finished && !app.isTurnActive(),
      () => sent,
      45_000,
    );
    if (scriptError) throw scriptError;
    await options.inspect?.(
      app,
      async () => {
        const before = sent.length;
        await handlers.onMessage(
          { data: JSON.stringify({ type: "session_resume", sessionId: SESSION }) } as MessageEvent,
          ws,
        );
        await until(
          () =>
            sent.slice(before).some((text) => {
              const frame = JSON.parse(text);
              return (
                frame.type === "error" ||
                (frame.type === "status" && frame.detail === "Session loaded")
              );
            }),
          () => sent.slice(before),
        );
      },
      sent,
      principal,
    );
    const taint = queryGovernanceEvents(app.db, { kinds: ["taint"], limit: 20 }).sort(
      (a, b) => a.id - b.id,
    );
    const audit = queryGovernanceEvents(app.db, { kinds: ["google_call"], limit: 20 }).sort(
      (a, b) => a.id - b.id,
    );
    const training = app.db
      .query(
        "SELECT recipient_key, account, principal_id FROM google_training_confirmations ORDER BY rowid",
      )
      .all();
    if (options.restarted) {
      await app.close();
      app = await open();
      const restartedApp = app;
      await options.restarted(restartedApp, async () => {
        const frames: ServerMessage[] = [];
        const socket = {
          send: (text: string) => frames.push(JSON.parse(text) as ServerMessage),
          close() {},
          readyState: 1,
        } as WSContext;
        const opened = createWsHandlers(restartedApp.wsHost, principal);
        await opened.onOpen(undefined as never, socket);
        const send = async (message: ClientMessage) => {
          const before = frames.length;
          await opened.onMessage({ data: JSON.stringify(message) } as MessageEvent, socket);
          // Dispatch starts on a microtask; a resume answers once its history has loaded.
          if (message.type === "session_resume")
            await until(
              () =>
                frames
                  .slice(before)
                  .some(
                    (frame) =>
                      frame.type === "error" ||
                      (frame.type === "status" && frame.detail === "Session loaded"),
                  ),
              () => frames.slice(before),
            );
          else await new Promise((resolve) => setTimeout(resolve, 0));
        };
        await send({
          type: "client_hello",
          protocolRev: 5,
          capabilities: { toolResolution: true },
        });
        return { sent: frames, send };
      });
    }
    return { fake, sent, taint, audit, mcp: () => fake.calls, training };
  } finally {
    await app.close();
    broker.close();
    await native.close();
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    rmSync(root, { recursive: true, force: true });
  }
}

async function mkdtemp(): Promise<string> {
  return realpathSync(mkdtempSync(join(tmpdir(), "odysseus-host-gmail-")));
}

const googleTaints = (db: Awaited<ReturnType<typeof createApp>>["db"]) =>
  queryGovernanceEvents(db, { kinds: ["taint"], limit: 20 }).filter(
    (event) => event.payload.source === "google_result",
  );

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} structured search taints nothing, keeps the session normal and discharges its obligation`, async () => {
    const results: Result[] = [];
    let owed = -1,
      projection: ReturnType<typeof safetyProjection> | undefined;
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "in:inbox", view: "structured" }),
        );
        results.push(
          await call("brain_google_gmail_read", {
            target: "thread",
            id: SWINE,
            view: "structured",
          }),
        );
      },
      {
        inspect: (app) => {
          owed = (app.db.query("SELECT COUNT(*) n FROM safety_obligations").get() as { n: number })
            .n;
          projection = safetyProjection(app.db, null, SESSION);
        },
      },
    );
    expect(
      results.map((result) =>
        result.ok ? `${result.result!.kind}:${result.result!.view}` : result.error!.reason,
      ),
      "GMAIL_APP_STRUCTURED_RESULTS",
    ).toEqual(["search:structured", "thread:structured"]);
    for (const word of HALL_TEXT)
      expect(JSON.stringify(results), `GMAIL_APP_STRUCTURED_NO_TEXT ${word}`).not.toContain(word);
    expect(outcome.taint, "GMAIL_APP_STRUCTURED_TAINTS_NOTHING").toEqual([]);
    expect(owed, "GMAIL_APP_OBLIGATION_DISCHARGED").toBe(0);
    expect(projection, "GMAIL_APP_PROJECTION_NORMAL").toMatchObject({
      restriction: "normal",
      unresolvedCount: 0,
      coverage: { state: "complete" },
    });
    expect(outcome.mcp(), "GMAIL_APP_REACHED_MCP").toContain("search_threads");
    expect(
      outcome.audit.map(
        (event) =>
          ({
            session: event.sessionId,
            actor: event.actor,
            ...(event.payload as Record<string, unknown>),
          }) as Record<string, unknown>,
      ),
      "GMAIL_APP_AUDIT_LINES",
    ).toEqual([
      {
        session: SESSION,
        actor: "interactive",
        tool: "brain_google_gmail_search",
        operation: "gmail.search",
        view: "structured",
        outcome: "returned",
        code: null,
        reason: null,
        callId: expect.any(String),
      },
      {
        session: SESSION,
        actor: "interactive",
        tool: "brain_google_gmail_read",
        operation: "gmail.thread.get",
        view: "structured",
        outcome: "returned",
        code: null,
        reason: null,
        callId: expect.any(String),
      },
    ]);
    // Each call's line carries that call's own id (#5573).
    expect(
      new Set(outcome.audit.map((event) => (event.payload as { callId?: unknown }).callId)).size,
      "GMAIL_APP_AUDIT_CALL_IDS",
    ).toBe(2);
    expect(outcome.sent.join("\n"), "GMAIL_APP_GOOGLE_TEST_KEY_NEVER_TO_CLIENT").not.toContain(
      GOOGLE_TEST_KEY,
    );
  }, 60_000);

// #5127: through createApp, the real WebSocket handlers and the toolkit handler both backends call. With
// no confirmation for the turn's provider and account, the first read shows Brain's warning before Google
// is asked anything; the owner's Proceed is recorded and the read runs; the next read asks nothing. Don't
// send sends Google nothing and records nothing.
for (const backendId of ["pi", "claude"] as const)
  for (const choice of ["proceed", "decline"] as const)
    test(`a ${backendId} Gmail read waits for the training warning, and ${choice} decides it (#5127)`, async () => {
      const results: Result[] = [];
      const warnings: Extract<ServerMessage, { type: "tool_approval_request" }>[] = [];
      let reachedGoogle = -1;
      let fake: ReturnType<typeof createIthacaMcp> | undefined;
      const outcome = await hostedTurn(
        backendId,
        async (call) => {
          results.push(
            await call("brain_google_gmail_search", { query: "in:inbox", view: "structured" }),
          );
          results.push(
            await call("brain_google_gmail_read", {
              target: "thread",
              id: SWINE,
              view: "structured",
            }),
          );
        },
        {
          trained: false,
          prepare: (_app, server) => {
            fake = server;
          },
          answer: (frame) => {
            if (frame.type !== "tool_approval_request" || frame.kind !== "google") return undefined;
            warnings.push(frame);
            reachedGoogle = fake!.calls.length;
            return choice === "proceed"
              ? {
                  type: "tool_approval",
                  toolUseId: frame.toolUseId,
                  turnId: frame.turnId,
                  updatedInput: { choice: "PROCEED" },
                  channel: "card",
                }
              : {
                  type: "tool_denial",
                  toolUseId: frame.toolUseId,
                  turnId: frame.turnId,
                  message: "Keep the loom's mail at home",
                  channel: "card",
                };
          },
        },
      );
      expect(
        warnings.map((frame) => frame.input),
        "GMAIL_APP_TRAINING_WARNING",
      ).toEqual(
        choice === "proceed"
          ? [
              {
                request: "training",
                recipient: RECIPIENTS[backendId],
                account: "odysseus@example.com",
              },
            ]
          : [
              {
                request: "training",
                recipient: RECIPIENTS[backendId],
                account: "odysseus@example.com",
              },
              {
                request: "training",
                recipient: RECIPIENTS[backendId],
                account: "odysseus@example.com",
              },
            ],
      );
      expect(reachedGoogle, "GMAIL_APP_WARNING_BEFORE_GOOGLE").toBe(0);
      if (choice === "proceed") {
        expect(
          results.map((result) => result.ok),
          "GMAIL_APP_PROCEED_RUNS",
        ).toEqual([true, true]);
        expect(outcome.training, "GMAIL_APP_PROCEED_RECORDED").toEqual([
          {
            recipient_key: googleTrainingRecipientKey(RECIPIENTS[backendId]),
            account: "odysseus@example.com",
            principal_id: expect.any(String),
          },
        ]);
        expect(outcome.mcp(), "GMAIL_APP_READ_AFTER_PROCEED").toContain("search_threads");
      } else {
        expect(
          results.map((result) => result.error?.reason),
          "GMAIL_APP_DECLINE_REFUSES",
        ).toEqual(["training_declined", "training_declined"]);
        expect(outcome.mcp(), "GMAIL_APP_DECLINE_SENDS_GOOGLE_NOTHING").toEqual([]);
        expect(outcome.training, "GMAIL_APP_DECLINE_RECORDS_NOTHING").toEqual([]);
        for (const word of HALL_TEXT) expect(JSON.stringify(results)).not.toContain(word);
      }
    }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} content read records google_result before its text returns`, async () => {
    const results: Result[] = [];
    const recordedFirst: boolean[] = [];
    let db: Awaited<ReturnType<typeof createApp>>["db"] | undefined;
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
        // Read as the text arrives: the record is already there.
        recordedFirst.push(googleTaints(db!).length === 1);
      },
      {
        prepare: (app) => {
          db = app.db;
          // A slow record: a host that returned before it settled would be seen here.
          const writes = app.wsHost.activity!.governanceWrites!,
            original = writes.firstTaint.bind(writes);
          const spy = spyOn(writes, "firstTaint").mockImplementation(
            async (...args: Parameters<typeof original>) => {
              await Bun.sleep(150);
              return original(...args);
            },
          );
          cleanups.push(() => spy.mockRestore());
        },
      },
    );
    expect(results[0], "GMAIL_APP_CONTENT_READ").toMatchObject({
      ok: true,
      result: { kind: "thread", view: "content", thread_id: HALL },
    });
    expect(JSON.stringify(results[0]), "GMAIL_APP_CONTENT_TEXT").toContain(HALL_TEXT[0]);
    expect(recordedFirst, "GMAIL_APP_TAINT_BEFORE_TEXT").toEqual([true]);
    const google = outcome.taint.filter((event) => event.payload.source === "google_result");
    expect(
      google.map((event) => ({ session: event.sessionId, tool: event.payload.tool })),
      "GMAIL_APP_CONTENT_TAINTS_SESSION",
    ).toEqual([{ session: SESSION, tool: "brain_google_gmail_read" }]);
    for (const event of google)
      expect(GOVERNANCE_EVENT_SCHEMAS.taint.payload.parse(event.payload).occurrence).toMatchObject({
        exposure: "finalized",
        admission: { trusted: false },
      });
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  for (const failure of ["rejects", "resolves unrecorded"] as const)
    test(`a ${backendId} content read whose taint record ${failure} withholds its text`, async () => {
      const results: Result[] = [];
      await hostedTurn(
        backendId,
        async (call) => {
          results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
        },
        {
          prepare: (app) => {
            const writes = app.wsHost.activity!.governanceWrites!,
              original = writes.firstTaint.bind(writes);
            const spy = spyOn(writes, "firstTaint").mockImplementation(
              async (...args: Parameters<typeof original>) => {
                if ((args[0] as { payload: { source: string } }).payload.source !== "google_result")
                  return original(...args);
                // The store's answer for a restricted turn whose record was lost: nothing kept, nothing thrown.
                if (failure === "resolves unrecorded") return false;
                throw new Error("safety store refused the Gmail record");
              },
            );
            cleanups.push(() => spy.mockRestore());
          },
        },
      );
      expect(results[0], "GMAIL_APP_UNRECORDED_WITHHELD").toMatchObject({
        ok: false,
        error: { code: "recording_unavailable" },
      });
      expect(JSON.stringify(results), "GMAIL_APP_WITHHELD_NO_TEXT").not.toContain(HALL_TEXT[0]);
    }, 60_000);

// #5537 (review C1): the host marks the chat while the turn runs, before the result returns. The turn's Activity
// withholds model text from that mark on, whatever frames the backend sent: here the read reaches the host in no
// tool frame of the turn's own, as a subagent's own call can, so only the host's mark can tell the recorder.
for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} turn's Activity withholds a subagent's text from the moment the host marks its chat (#5537)`, async () => {
    const subagent = backendId === "claude" ? "Agent" : "subagent",
      echo = `Penelope writes: ${HALL_TEXT[0]}`;
    let read: Result | undefined,
      marked: unknown,
      hits: string[] = [],
      input: unknown;
    await hostedTurn(
      backendId,
      async (call, bridge) => {
        bridge.emit({ type: "tool_use_start", toolUseId: "toolu_agent_hall", toolName: subagent });
        bridge.emit({
          type: "tool_use_complete",
          toolUseId: "toolu_agent_hall",
          toolName: subagent,
          input: { prompt: "Read the hall thread" },
        });
        read = await call("brain_google_gmail_read", { target: "thread", id: HALL });
        bridge.activity?.({
          kind: "subagent_transcript",
          toolUseId: "toolu_agent_hall",
          role: "assistant",
          text: echo,
        });
        bridge.emit({
          type: "tool_result",
          toolUseId: "toolu_agent_hall",
          output: echo,
          isError: false,
        });
      },
      {
        inspect: (app) => {
          // The turn has ended: its teardown waited for every Activity write it submitted.
          marked = app.db.query("SELECT session_id FROM google_chat_markers").all();
          const tables = (
            app.db
              .query(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'activity%'",
              )
              .all() as { name: string }[]
          ).map((row) => row.name);
          hits = tables.filter((table) =>
            JSON.stringify(app.db.query(`SELECT * FROM "${table}"`).all()).includes(HALL_TEXT[0]!),
          );
          const event = app.db
            .query(
              "SELECT payload FROM activity_events WHERE span_id = 'toolu_agent_hall' AND event_type = 'tool_input'",
            )
            .get() as { payload: string } | null;
          input = event ? (JSON.parse(event.payload) as { v: unknown }).v : null;
        },
      },
    );
    expect(read, "LATCH_READ_RETURNED").toMatchObject({
      ok: true,
      result: { kind: "thread", view: "content" },
    });
    expect(marked, "LATCH_HOST_MARKED_CHAT").toEqual([{ session_id: SESSION }]);
    // Before the mark, the subagent call's input is recorded as in any chat: the turn did not start withheld.
    expect(input, "LATCH_INPUT_BEFORE_MARK_KEPT").toBe(
      JSON.stringify({ prompt: "Read the hall thread" }),
    );
    expect(hits, "LATCH_HOST_MARK_WITHHOLDS").toEqual([]);
  }, 60_000);

// G2: journal is kept from google; an earlier turn of this conversation showed it.
const ROUTED = `${ithacaPolicy()}\nproviders: [{ paths: [journal/**], allow: [anthropic] }]`;

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} conversation shown a folder kept from google is refused every read, and MCP is sent nothing`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "from:penelope", view: "structured" }),
        );
        results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
      },
      { policy: ROUTED, exposure: { visible: '["journal"]', hidden: "[]" } },
    );
    for (const result of results)
      expect(result, `GMAIL_APP_ROUTING_RESTRICTED ${result.tool}`).toMatchObject({
        ok: false,
        error: { code: "policy_denied", reason: "recipient_restricted" },
      });
    expect(outcome.mcp(), "GMAIL_APP_ROUTING_SENDS_NOTHING").toEqual([]);
    expect(outcome.taint, "GMAIL_APP_ROUTING_NOTHING_TAINTED").toEqual([]);
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} principal other than the owner is refused before anything is sent`, async () => {
    const results: Result[] = [];
    let logged: unknown[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "from:penelope", view: "structured" }),
        );
        results.push(await call("brain_google_gmail_read", { target: "labels" }));
      },
      {
        principal: "agent",
        // Each refused call's one host log line, through the app's own logger (#6013).
        inspect: (app) => {
          logged = (app.observability as RecordingObservability).logs
            .records()
            .filter((line) => line.attributes["google.code"] !== undefined)
            .map((line) => [line.severity, line.body, line.attributes["google.operation"]]);
        },
      },
    );
    for (const result of results)
      expect(result, `GMAIL_APP_NOT_OWNER ${result.tool}`).toMatchObject({
        ok: false,
        error: { code: "policy_denied", reason: "not_owner" },
      });
    expect(outcome.mcp(), "GMAIL_APP_NOT_OWNER_SENDS_NOTHING").toEqual([]);
    expect(
      outcome.audit.map((event) => [event.payload.outcome, event.payload.reason]),
      "GMAIL_APP_NOT_OWNER_AUDITED",
    ).toEqual([
      ["refused", "not_owner"],
      ["refused", "not_owner"],
    ]);
    expect(logged, "GMAIL_APP_NOT_OWNER_LOGGED").toEqual([
      [
        "INFO",
        "Google call refused: brain_google_gmail_search policy_denied/not_owner",
        "gmail.search",
      ],
      [
        "INFO",
        "Google call refused: brain_google_gmail_read policy_denied/not_owner",
        "gmail.labels.list",
      ],
    ]);
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`a ${backendId} hidden-label thread is absent from search and not_found on a read, as a real miss reads`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_search", { query: "in:inbox", view: "structured" }),
        );
        results.push(await call("brain_google_gmail_read", { target: "thread", id: HALL }));
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: "19a0c3d2e4f5ffff" }),
        );
      },
      { policy: ithacaPolicy({ hidden: ["Label_12"] }) },
    );
    const threads = (
      results[0]!.result as { threads: { thread_id: string }[] } | undefined
    )?.threads.map((hit) => hit.thread_id);
    expect(threads, "GMAIL_APP_HIDDEN_ABSENT_FROM_SEARCH").toEqual([SWINE]);
    expect(results[1], "GMAIL_APP_HIDDEN_NOT_FOUND").toEqual({
      ok: false,
      tool: "brain_google_gmail_read",
      error: {
        code: "not_found",
        reason: null,
        message: "No such Gmail thread, message or draft was found.",
      },
    });
    expect(results[1], "GMAIL_APP_HIDDEN_READS_AS_A_MISS").toEqual(results[2]);
    expect(outcome.taint, "GMAIL_APP_HIDDEN_NOTHING_TAINTED").toEqual([]);
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`google ${backendId} read approval is a host card, a session grant answers once and reload replays the display event`, async () => {
    const results: Result[] = [];
    const mail = ithacaMail()[`get_thread ${HALL}`]!;
    let replayed: ServerMessage[] = [];
    const outcome = await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: {
          [`get_thread ${HALL}`]: [{ result: prompt() }, mail, { result: prompt() }, mail],
        },
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: true,
                channel: "card",
              }
            : undefined,
        inspect: async (app, reload, frames) => {
          expect(
            app.db.query("SELECT answered_count FROM google_read_grants").all(),
            "GOOGLE_WS_GRANT_COUNT",
          ).toEqual([{ answered_count: 1 }]);
          expect(
            frames
              .map((text) => JSON.parse(text))
              .filter((frame) => frame.type === "google_read_answered"),
            "GOOGLE_WS_LIVE_EXACTLY_ONCE",
          ).toHaveLength(1);
          const before = frames.length;
          await reload();
          replayed = frames.slice(before).map((text) => JSON.parse(text));
          expect(
            app.wsHost.googleReadGrants!.answers(SESSION),
            "GOOGLE_WS_PERSISTED_ANSWER",
          ).toHaveLength(1);
        },
      },
    );
    expect(
      results.map((x) => x.ok),
      "GOOGLE_WS_READS",
    ).toEqual([true, true]);
    expect(JSON.stringify(results), "GOOGLE_WS_DIALOG_NOT_MODEL").not.toContain(
      "Penelope waits at the loom",
    );
    const cards = outcome.sent
      .map((text) => JSON.parse(text) as ServerMessage)
      .filter((frame) => frame.type === "tool_approval_request");
    expect(cards, "GOOGLE_WS_ONE_CARD").toHaveLength(1);
    expect(cards[0], "GOOGLE_WS_CARD_NAMES").toMatchObject({
      kind: "google",
      rememberable: false,
      sourceToolUseId: "toolu_ithaca_0",
      toolName:
        backendId === "claude"
          ? "mcp__brain-ui__brain_google_gmail_read"
          : "brain_google_gmail_read",
      input: { request: "read", message: "Penelope waits at the loom", sessionGrant: true },
    });
    expect(
      replayed.filter((frame) => frame.type === "google_read_answered"),
      "GOOGLE_WS_REPLAY",
    ).toHaveLength(1);
    expect(JSON.stringify(outcome.audit), "GOOGLE_WS_AUDIT_NO_DIALOG").not.toContain(
      "Penelope waits at the loom",
    );
  }, 60_000);

for (const backendId of ["pi", "claude"] as const)
  test(`google ${backendId} pending read redelivery keeps its causing step and answers its original request`, async () => {
    const cards: Extract<ServerMessage, { type: "tool_approval_request" }>[] = [];
    const results: Result[] = [];
    await hostedTurn(
      backendId,
      async (call) => {
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: {
          [`get_thread ${HALL}`]: [{ result: prompt() }, ithacaMail()[`get_thread ${HALL}`]!],
        },
        answer: (frame, resend) => {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame);
          if (cards.length === 1) {
            // Leave the actual coordinator request pending, then run the path
            // used when a client reconnects. Answer only the redelivered card.
            queueMicrotask(resend);
            return;
          }
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            updatedInput: { choice: "ALLOW_ONCE" },
            channel: "card",
          };
        },
        inspect: (app) => {
          expect(app.wsHost.coordinator.pendingApprovals.size).toBe(0);
        },
      },
    );
    expect(cards, "GOOGLE_PENDING_REDELIVERED").toHaveLength(2);
    expect(cards[0]!.toolUseId).toStartWith("google-read-");
    expect(cards[0]!.sourceToolUseId).toBe("toolu_ithaca_0");
    expect(cards[1], "GOOGLE_PENDING_REDELIVERY_CORRELATION").toEqual(cards[0]);
    expect(
      results.map((result) => result.ok),
      "GOOGLE_REDELIVERY_ANSWERS_ORIGINAL",
    ).toEqual([true]);
  }, 60_000);

// #5599: a client holding a pending card it cannot answer for want of its turn asks for that card
// alone; the host announces it again, with its turn, on the real socket, and replays nothing else.
test("google approval_resend announces the pending card again with its turn, and its answer settles the original request (#5599)", async () => {
  const cards: Extract<ServerMessage, { type: "tool_approval_request" }>[] = [];
  const results: Result[] = [];
  const outcome = await hostedTurn(
    "pi",
    async (call) => {
      results.push(
        await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
      );
    },
    {
      scenario: {
        [`get_thread ${HALL}`]: [{ result: prompt() }, ithacaMail()[`get_thread ${HALL}`]!],
      },
      answer: (frame) => {
        if (frame.type !== "tool_approval_request") return undefined;
        cards.push(frame);
        if (cards.length === 1)
          return {
            type: "approval_resend",
            sessionId: frame.sessionId!,
            toolUseId: frame.toolUseId,
          };
        return {
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          updatedInput: { choice: "ALLOW_ONCE" },
          channel: "card",
        };
      },
    },
  );
  const frames = outcome.sent.map((text) => JSON.parse(text) as ServerMessage);
  const hello = frames.find((frame) => frame.type === "server_hello");
  expect(
    hello?.type === "server_hello" ? hello.capabilities?.approvalResend : null,
    "GOOGLE_HELLO_OFFERS_APPROVAL_RESEND",
  ).toBe(true);
  expect(cards, "GOOGLE_APPROVAL_RESEND_ANNOUNCED_AGAIN").toHaveLength(2);
  expect(typeof cards[0]!.turnId, "GOOGLE_APPROVAL_RESEND_FIRST_HAS_TURN").toBe("string");
  expect(cards[1], "GOOGLE_APPROVAL_RESEND_SAME_CARD_SAME_TURN").toEqual(cards[0]);
  expect(
    frames.filter((frame) => frame.type === "session_history"),
    "GOOGLE_APPROVAL_RESEND_REPLAYS_NO_HISTORY",
  ).toEqual([]);
  expect(
    results.map((result) => result.ok),
    "GOOGLE_APPROVAL_RESEND_ANSWER_SETTLES",
  ).toEqual([true]);
}, 60_000);

test("google WebSocket denial sends DENY_ONCE and returns approval_denied", async () => {
  const results: Result[] = [];
  const outcome = await hostedTurn(
    "pi",
    async (call) => {
      results.push(
        await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
      );
    },
    {
      scenario: {
        [`get_thread ${HALL}`]: [{ result: prompt() }, ithacaMail()[`get_thread ${HALL}`]!],
      },
      answer: (frame) =>
        frame.type === "tool_approval_request"
          ? {
              type: "tool_denial",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              message: "Keep weaving",
            }
          : undefined,
    },
  );
  expect(results, "GOOGLE_WS_DENIAL").toEqual([
    expect.objectContaining({
      ok: false,
      error: expect.objectContaining({ code: "approval_denied" }),
    }),
  ]);
  expect(
    outcome.fake.requests
      .filter((r) => r.params.inputResponses)
      .map((r) => r.params.inputResponses),
    "GOOGLE_WS_DENY_SENT",
  ).toEqual([{ approval_choice: { action: "accept", content: { approval_choice: "DENY_ONCE" } } }]);
}, 60_000);

// #5478: the chat's one answer to a Google card it cannot read is a plain denial echoing the card's turn. The app
// host refuses any approval of such a card and redelivers it; it takes that denial and settles the card with it.
test("google app host refuses an approval of a card that is neither shape, and settles the chat's plain denial", async () => {
  const decisions: unknown[] = [];
  const answered: string[] = [];
  const outcome = await hostedTurn(
    "pi",
    async (_call, bridge) => {
      decisions.push(
        await bridge.requestPermission({
          toolUseId: "ithaca-unreadable",
          toolName: "brain_google_gmail_modify",
          kind: "google",
          input: { operation: "gmail.modify", payload: { message_ids: ["shroud"] } },
        }),
      );
    },
    {
      answer: (frame) => {
        if (frame.type !== "tool_approval_request" || frame.toolUseId !== "ithaca-unreadable")
          return undefined;
        answered.push(answered.length === 0 ? "approval" : "denial");
        return answered.length === 1
          ? {
              type: "tool_approval",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              channel: "card",
            }
          : {
              type: "tool_denial",
              toolUseId: frame.toolUseId,
              message: "Denied by user",
              channel: "card",
              turnId: frame.turnId,
            };
      },
    },
  );
  expect(answered, "GOOGLE_UNREADABLE_APPROVAL_REFUSED_AND_REDELIVERED").toEqual([
    "approval",
    "denial",
  ]);
  expect(decisions, "GOOGLE_UNREADABLE_DENIAL_SETTLES").toEqual([
    { behavior: "deny", message: "Denied by user" },
  ]);
  expect(outcome.mcp(), "GOOGLE_UNREADABLE_SENDS_GOOGLE_NOTHING").toEqual([]);
}, 60_000);

// ── #5388: the owner sees an answered item only for a read the host answered: live, on resume, and from the
// session route. A read it declined shows none, even when the delete of its recorded answer fails. ──

/** The chat as the session route returns it to the signed-in owner. */
async function routeAnswers(
  app: Awaited<ReturnType<typeof createApp>>,
  principal: ReturnType<typeof createPrincipal>,
) {
  const cookie = (
    await generateSignedCookie("brain_ui_session", principal.id, COOKIE_SECRET)
  ).split(";")[0]!;
  const response = await app.fetch(
    new Request(`http://127.0.0.1/api/sessions/${SESSION}`, { headers: { cookie } }),
  );
  expect(response.status, "GOOGLE_ROUTE_OK").toBe(200);
  return ((await response.json()) as { googleReadAnswers?: GoogleReadAnswered[] })
    .googleReadAnswers;
}
type Answered = {
  live: GoogleReadAnswered[];
  replayed: GoogleReadAnswered[];
  routed: GoogleReadAnswered[] | undefined;
  rows: unknown;
};
const answeredFrames = (frames: string[]) =>
  frames
    .map((text) => JSON.parse(text) as ServerMessage)
    .flatMap((frame) =>
      frame.type === "google_read_answered" ? [frame.answer as GoogleReadAnswered] : [],
    );
/**
 * One read answered by a session grant (a thread read twice: the owner's card grants the session, the grant
 * answers the second read), or one search hit's read answered by its search. `prepare` installs a fault.
 */
async function answeredRead(
  path: "grant" | "search hit",
  prepare?: (app: Awaited<ReturnType<typeof createApp>>) => void,
) {
  const mail = ithacaMail()[`get_thread ${HALL}`]!;
  const results: Result[] = [];
  const seen: Answered = { live: [], replayed: [], routed: undefined, rows: undefined };
  const outcome = await hostedTurn(
    "pi",
    async (call) => {
      if (path === "grant")
        for (let i = 0; i < 2; i++)
          results.push(
            await call("brain_google_gmail_read", {
              target: "thread",
              id: HALL,
              view: "structured",
            }),
          );
      else
        results.push(
          await call("brain_google_gmail_search", { query: "from:penelope", view: "structured" }),
        );
    },
    {
      scenario:
        path === "grant"
          ? { [`get_thread ${HALL}`]: [{ result: prompt() }, mail, { result: prompt() }, mail] }
          : {
              search_threads: [{ result: prompt() }, { data: { threads: [{ id: HALL }] } }],
              [`get_thread ${HALL}`]: [{ result: prompt() }, mail],
            },
      answer: (frame) =>
        frame.type === "tool_approval_request"
          ? {
              type: "tool_approval",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              updatedInput: { choice: "ALLOW_ONCE" },
              forSession: path === "grant",
              channel: "card",
            }
          : undefined,
      prepare,
      inspect: async (app, reload, frames, principal) => {
        seen.rows = app.db.query("SELECT COUNT(*) AS n FROM google_read_answers").get();
        seen.live = answeredFrames(frames);
        const before = frames.length;
        await reload();
        seen.replayed = answeredFrames(frames.slice(before));
        seen.routed = await routeAnswers(app, principal);
      },
    },
  );
  return {
    ...seen,
    results,
    approvals: outcome.audit.flatMap(
      (event) => (event.payload as { approvals?: unknown[] }).approvals ?? [],
    ),
  };
}

for (const path of ["grant", "search hit"] as const)
  test(`google ${path} answer is delivered live, replayed on resume and returned by the session route (#5388)`, async () => {
    const seen = await answeredRead(path);
    const kind = path === "grant" ? "grant" : "search";
    expect(seen.approvals.at(-1), "GOOGLE_WS_5388_ANSWERED_AUDIT").toEqual({
      tool: "get_thread",
      answeredBy: kind,
      choice: "ALLOW_ONCE",
      reason: null,
    });
    expect(seen.rows, "GOOGLE_WS_5388_ONE_ROW").toEqual({ n: 1 });
    expect(seen.live, "GOOGLE_WS_5388_LIVE").toEqual([
      expect.objectContaining({
        tool: "get_thread",
        choice: "ALLOW_ONCE",
        answeredBy: expect.objectContaining({ kind }),
      }),
    ]);
    expect(seen.replayed, "GOOGLE_WS_5388_REPLAYED").toEqual(seen.live);
    expect(seen.routed, "GOOGLE_WS_5388_ROUTED").toEqual(seen.live);
  }, 60_000);

for (const path of ["grant", "search hit"] as const)
  for (const fault of ["credential loss", "uncertain commit"] as const)
    test(`google ${path} answer declined after ${fault} with a failed delete is neither replayed nor returned by the session route (#5388)`, async () => {
      const seen = await answeredRead(path, (app) => {
        const store = app.wsHost.googleReadGrants!,
          google = app.wsHost.google!;
        const record = store.recordAnswer.bind(store),
          status = google.status.bind(google);
        let lost = false;
        const spies = [
          spyOn(store, "recordAnswer").mockImplementation(async (answer) => {
            await record(answer);
            if (fault === "credential loss") lost = true;
            else throw new Error("The loom ledger reply was lost");
          }),
          // The host's credential lapses once the answer is recorded.
          spyOn(google, "status").mockImplementation(async (...args) => {
            const current = await status(...args);
            return lost
              ? { ...current, state: "unavailable" as const, reason: "home_unset" as const }
              : current;
          }),
          // The delete is refused before it removes anything: the row stays.
          spyOn(store, "discardAnswer").mockRejectedValue(
            new Error("The loom ledger refused the delete"),
          ),
        ];
        cleanups.push(() => {
          for (const spy of spies) spy.mockRestore();
        });
      });
      expect(seen.approvals.at(-1), "GOOGLE_WS_5388_DECLINE_REASON").toEqual({
        tool: "get_thread",
        answeredBy: "none",
        choice: null,
        reason: "approval_storage_unavailable",
      });
      expect(seen.results.at(-1), "GOOGLE_WS_5388_READ_DECLINED").toMatchObject(
        path === "grant"
          ? { ok: false, error: { code: "approval_denied" } }
          : { ok: true, result: { kind: "search", threads: [] } },
      );
      expect(seen.rows, "GOOGLE_WS_5388_ROW_LEFT").toEqual({ n: 1 });
      expect(seen.live, "GOOGLE_WS_5388_NOTHING_LIVE").toEqual([]);
      expect(seen.replayed, "GOOGLE_WS_5388_NOTHING_REPLAYED").toEqual([]);
      expect(seen.routed, "GOOGLE_WS_5388_NOTHING_ROUTED").toEqual([]);
    }, 60_000);

// ── #5433: a session grant the host withdrew is never listed as live by the grants route, even when its end fails ──

/** The chat's read grants as the grants route lists them to the signed-in owner. */
async function routeGrants(
  app: Awaited<ReturnType<typeof createApp>>,
  principal: ReturnType<typeof createPrincipal>,
) {
  const cookie = (
    await generateSignedCookie("brain_ui_session", principal.id, COOKIE_SECRET)
  ).split(";")[0]!;
  const response = await app.fetch(
    new Request(`http://127.0.0.1/api/sessions/${SESSION}/google/read-grants`, {
      headers: { cookie },
    }),
  );
  expect(response.status, "GOOGLE_GRANTS_ROUTE_OK").toBe(200);
  return ((await response.json()) as { grants: { id: string }[] }).grants;
}

for (const fault of [
  "the write's reply is lost",
  "the credential is lost after the write",
] as const)
  test(`google session grant withdrawn because ${fault}, with its end refused, is not listed by the grants route (#5433)`, async () => {
    const mail = ithacaMail()[`get_thread ${HALL}`]!;
    const results: Result[] = [];
    let rows: unknown, listed: unknown;
    const outcome = await hostedTurn(
      "pi",
      async (call) => {
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: { [`get_thread ${HALL}`]: [{ result: prompt() }, mail] },
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: true,
                channel: "card",
              }
            : undefined,
        prepare: (app) => {
          const store = app.wsHost.googleReadGrants!,
            google = app.wsHost.google!;
          const grant = store.grant.bind(store),
            status = google.status.bind(google);
          let lose = false;
          const spies = [
            spyOn(store, "grant").mockImplementation(async (...args) => {
              await grant(...args);
              if (fault === "the write's reply is lost")
                throw new Error("The loom ledger reply was lost");
              lose = true;
            }),
            // The check after the write finds the credential lost. It is back by the time the owner lists the grants.
            spyOn(google, "status").mockImplementation(async (...args) => {
              const current = await status(...args);
              if (!lose) return current;
              lose = false;
              return { ...current, state: "unavailable" as const, reason: "home_unset" as const };
            }),
          ];
          cleanups.push(() => {
            for (const spy of spies) spy.mockRestore();
          });
          // The database refuses every delete of a grant row before it removes anything, the void after a lost
          // credential and the grant's end alike: the row stays. The refusal reaches them through the store.
          seedServingDb(app.db, (seeding) =>
            seeding.run(
              "CREATE TRIGGER refuse_grant_delete BEFORE DELETE ON google_read_grants BEGIN SELECT RAISE(ABORT, 'The loom ledger refused the delete'); END",
            ),
          );
        },
        hello: true,
        inspect: async (app, _reload, _frames, principal) => {
          rows = app.db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();
          listed = await routeGrants(app, principal);
        },
      },
    );
    const approvals = outcome.audit.flatMap(
      (event) => (event.payload as { approvals?: unknown[] }).approvals ?? [],
    );
    const reason =
      fault === "the write's reply is lost"
        ? "grant_storage_failed"
        : "approval_storage_unavailable";
    const card = cardOf(outcome.sent);
    // Each fault's reason before #5433: the failed write's own, and the fail-closed catch for a check that throws. The
    // owner's accepted Allow for this session is withheld with it (#5604 item 55), naming its card (#5604 item 67).
    expect(approvals.at(-1), "GOOGLE_WS_5433_DECLINE_REASON").toEqual({
      tool: "get_thread",
      answeredBy: "card",
      withheld: true,
      choice: null,
      reason,
      toolUseId: card,
    });
    // And the owner's tab is told, on the card it answered, that the answer never left (#5604 items 9 and 68).
    expect(withheldMarks(outcome.sent), "GOOGLE_WS_5433_CARD_TOLD").toEqual([
      expect.objectContaining({ toolUseId: card, outcome: "granted", withheld: { reason } }),
    ]);
    expect(results, "GOOGLE_WS_5433_READ_DECLINED").toEqual([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: "approval_denied" }),
      }),
    ]);
    expect(rows, "GOOGLE_WS_5433_ROW_LEFT").toEqual({ n: 1 });
    expect(listed, "GOOGLE_WS_5433_NOT_LISTED").toEqual([]);
  }, 60_000);

/** The one read card the owner's tab was asked to answer. */
function cardOf(sent: string[]): string {
  const cards = sent
    .map((text) => JSON.parse(text) as ServerMessage)
    .filter((frame) => frame.type === "tool_approval_request");
  expect(cards, "one read card was raised").toHaveLength(1);
  return (cards[0] as Extract<ServerMessage, { type: "tool_approval_request" }>).toolUseId;
}

/** The `tool_resolution` frames that mark a read card's answer withheld, in the order a tab received them. */
const withheldMarks = (sent: Array<string | ServerMessage>) =>
  sent
    .map((frame) => (typeof frame === "string" ? (JSON.parse(frame) as ServerMessage) : frame))
    .filter(
      (frame): frame is Extract<ServerMessage, { type: "tool_resolution" }> =>
        frame.type === "tool_resolution" && frame.withheld !== undefined,
    );

// ── #5604 item 67: the card a withheld answer marked is named in the call's audit line, so a resume replays the mark
// after the host's memory lost it, to an eviction or a restart ──

for (const loss of ["eviction", "restart"] as const)
  test(`google read card's withheld mark is replayed on resume from the chat's audit line after the host's memory lost it to ${loss === "eviction" ? "an eviction" : "a restart"} (#5604 item 67)`, async () => {
    const mail = ithacaMail()[`get_thread ${HALL}`]!;
    let replayed: Array<Extract<ServerMessage, { type: "tool_resolution" }>> = [];
    let live: typeof replayed | undefined;
    let evicted: boolean | undefined;
    const outcome = await hostedTurn(
      "pi",
      async (call) => {
        await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" });
      },
      {
        scenario: { [`get_thread ${HALL}`]: [{ result: prompt() }, mail] },
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: true,
                channel: "card",
              }
            : undefined,
        hello: true,
        // The owner's Allow for this session is accepted, and its grant cannot be written: the answer never leaves.
        prepare: (app) => {
          const store = app.wsHost.googleReadGrants!;
          const grant = spyOn(store, "grant").mockImplementation(async () => {
            throw new Error("The loom ledger reply was lost");
          });
          cleanups.push(() => grant.mockRestore());
        },
        inspect:
          loss === "eviction"
            ? async (app, reload, frames) => {
                const card = cardOf(frames);
                const coordinator = app.wsHost.coordinator;
                // Later cards' outcomes push this one out of the host's 512 most recent.
                for (let n = 0; n < 512; n++)
                  coordinator.recordApprovalOutcome(`ithaca-oar-${n}`, {
                    outcome: "granted",
                    principalId: "turn-later-principal",
                    turnId: "turn-later",
                    sessionId: SESSION,
                    channel: "card",
                  });
                evicted = !coordinator.resolvedApprovals.has(card);
                const before = frames.length;
                live = withheldMarks(frames);
                await reload();
                replayed = withheldMarks(frames.slice(before));
              }
            : undefined,
        restarted:
          loss === "restart"
            ? async (app, connect) => {
                evicted = app.wsHost.coordinator.resolvedApprovals.size === 0;
                const tab = await connect();
                const before = tab.sent.length;
                await tab.send({ type: "session_resume", sessionId: SESSION });
                replayed = withheldMarks(tab.sent.slice(before));
              }
            : undefined,
      },
    );
    const card = cardOf(outcome.sent);
    const approvals = outcome.audit.flatMap(
      (event) => (event.payload as { approvals?: unknown[] }).approvals ?? [],
    );
    expect(approvals.at(-1), "GOOGLE_WS_67_AUDIT_NAMES_CARD").toEqual({
      tool: "get_thread",
      answeredBy: "card",
      withheld: true,
      choice: null,
      reason: "grant_storage_failed",
      toolUseId: card,
    });
    // The live mark went out once, to the tab attached then.
    expect(live ?? withheldMarks(outcome.sent), "GOOGLE_WS_67_LIVE_MARK").toEqual([
      expect.objectContaining({ toolUseId: card, withheld: { reason: "grant_storage_failed" } }),
    ]);
    expect(evicted, `GOOGLE_WS_67_MEMORY_LOST ${loss}`).toBe(true);
    // The resume replays it once, from the audit: the card, the chat, the turn that raised it, and the reason.
    const turnId = (
      outcome.sent
        .map((text) => JSON.parse(text) as ServerMessage)
        .find((frame) => frame.type === "tool_approval_request") as { turnId: string }
    ).turnId;
    expect(replayed, `GOOGLE_WS_67_RESUME_REPLAYED ${loss}`).toEqual([
      {
        type: "tool_resolution",
        toolUseId: card,
        outcome: "granted",
        sessionId: SESSION,
        turnId,
        withheld: { reason: "grant_storage_failed" },
      },
    ]);
  }, 60_000);

// ── #5604 item 75: a read card's withheld mark is filed under the chat its call started in, the one its card was
// shown in, even when the turn's chat changes while the card waits ──

test("google read card whose turn's chat changes while it waits files its withheld mark under the card's own chat, so after a restart resuming that chat replays it and resuming the other does not (#5604 item 75)", async () => {
  const mail = ithacaMail()[`get_thread ${HALL}`]!;
  const OTHER = "sess-ithaca-gmail-other";
  let turnBridge: BackendBridge | undefined;
  let lines: Array<{ session_id: string | null; payload: string }> = [];
  const replayed: Record<string, Array<Extract<ServerMessage, { type: "tool_resolution" }>>> = {};
  let restarted = false,
    moved = false;
  const outcome = await hostedTurn(
    "pi",
    async (call, bridge) => {
      turnBridge = bridge;
      await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" });
    },
    {
      scenario: { [`get_thread ${HALL}`]: [{ result: prompt() }, mail] },
      answer: (frame) => {
        // The host took the owner's answer; before its request leaves, the backend names another chat for the turn.
        // (A chat change while the card is still open withdraws the card, so the answer is taken first.)
        if (
          frame.type === "tool_resolution" &&
          frame.outcome === "granted" &&
          !frame.withheld &&
          !moved
        ) {
          moved = true;
          turnBridge!.emit({ type: "session_info", sessionId: OTHER, isNew: true });
          return undefined;
        }
        if (frame.type !== "tool_approval_request") return undefined;
        return {
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          updatedInput: { choice: "ALLOW_ONCE" },
          channel: "card",
        };
      },
      hello: true,
      restarted: async (app, connect) => {
        restarted = app.wsHost.coordinator.resolvedApprovals.size === 0;
        lines = app.db
          .query(
            "SELECT session_id, payload FROM governance_events WHERE kind='google_call' ORDER BY id",
          )
          .all() as typeof lines;
        const tab = await connect();
        for (const sessionId of [SESSION, OTHER]) {
          const before = tab.sent.length;
          await tab.send({ type: "session_resume", sessionId });
          replayed[sessionId] = withheldMarks(tab.sent.slice(before));
        }
      },
    },
  );
  const card = cardOf(outcome.sent);
  const turnId = (
    outcome.sent
      .map((text) => JSON.parse(text) as ServerMessage)
      .find((frame) => frame.type === "tool_approval_request") as { turnId: string }
  ).turnId;
  // The chat changed while the card waited, so the owner's answer never left; the card was told at once.
  expect(withheldMarks(outcome.sent), "GOOGLE_WS_75_LIVE_MARK").toEqual([
    expect.objectContaining({ toolUseId: card, withheld: { reason: "stale_authority" } }),
  ]);
  expect(
    outcome.sent
      .map((text) => JSON.parse(text) as ServerMessage)
      .some((frame) => frame.type === "session_info" && frame.sessionId === OTHER),
    "the turn's chat changed while the card waited",
  ).toBe(true);
  // The call's line, which names the card, is filed under the chat the call started in, and none under the other.
  expect(
    lines.map((line) => [
      line.session_id,
      (JSON.parse(line.payload) as GoogleCallLine).approvals?.map((entry) => entry.toolUseId),
    ]),
    "GOOGLE_WS_75_LINE_IN_CARDS_CHAT",
  ).toEqual([[SESSION, [card]]]);
  expect(restarted, "GOOGLE_WS_75_MEMORY_LOST").toBe(true);
  // After the restart, resuming the card's own chat replays its mark from that line; resuming the other replays none.
  expect(replayed[SESSION], "GOOGLE_WS_75_CARDS_CHAT_REPLAYS_MARK").toEqual([
    {
      type: "tool_resolution",
      toolUseId: card,
      outcome: "granted",
      sessionId: SESSION,
      turnId,
      withheld: { reason: "stale_authority" },
    },
  ]);
  expect(replayed[OTHER], "GOOGLE_WS_75_OTHER_CHAT_REPLAYS_NONE").toEqual([]);
}, 60_000);

/** A `google_call` line's approvals, as the audit stores them. */
type GoogleCallLine = { approvals?: Array<{ toolUseId?: string }> };

// ── #5450: grants the host voided stay void when the delete fails, until a delete succeeds or the host restarts ──

for (const loss of ["reads unavailable", "reads as another account"] as const)
  test(`google session grants voided because the credential ${loss}, with the delete refused, are neither listed nor used once it reads the same again (#5450)`, async () => {
    const mail = ithacaMail()[`get_thread ${HALL}`]!;
    const results: Result[] = [];
    let credential: "same" | "lost" = "same",
      cards = 0;
    let app: Awaited<ReturnType<typeof createApp>> | undefined;
    let afterVoid: unknown, rows: unknown, listed: unknown;
    const outcome = await hostedTurn(
      "pi",
      async (call) => {
        // The owner allows the thread read for the session: one grant.
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
        // A read while the credential is lost: the host voids the brain's grants, and the database refuses the delete.
        credential = "lost";
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
        afterVoid = app!.db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();
        // The credential reads as the same credential grant again.
        credential = "same";
        results.push(
          await call("brain_google_gmail_read", { target: "thread", id: HALL, view: "structured" }),
        );
      },
      {
        scenario: {
          [`get_thread ${HALL}`]: [{ result: prompt() }, mail, { result: prompt() }, mail],
        },
        // The first card allows the session; a later card allows only its own read.
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: cards++ === 0,
                channel: "card",
              }
            : undefined,
        prepare: (ready) => {
          app = ready;
          const google = ready.wsHost.google!,
            status = google.status.bind(google);
          const spy = spyOn(google, "status").mockImplementation(async (...args) => {
            const current = await status(...args);
            if (credential === "same") return current;
            return loss === "reads unavailable"
              ? { ...current, state: "unavailable" as const, reason: "home_unset" as const }
              : { ...current, account: { ...current.account!, email: "eurylochus@example.com" } };
          });
          cleanups.push(() => {
            spy.mockRestore();
          });
          // The database refuses every delete of a grant row before it removes anything: the void's delete fails.
          seedServingDb(ready.db, (seeding) =>
            seeding.run(
              "CREATE TRIGGER refuse_grant_delete BEFORE DELETE ON google_read_grants BEGIN SELECT RAISE(ABORT, 'The loom ledger refused the delete'); END",
            ),
          );
        },
        inspect: async (ready, _reload, _frames, principal) => {
          rows = ready.db.query("SELECT COUNT(*) AS n FROM google_read_grants").get();
          listed = await routeGrants(ready, principal);
        },
      },
    );
    const approvals = outcome.audit.map(
      (event) => (event.payload as { approvals?: unknown[] }).approvals ?? [],
    );
    expect(results[0], "GOOGLE_WS_5450_SESSION_GRANTED").toMatchObject({ ok: true });
    expect(results[1], "GOOGLE_WS_5450_LOST_READ_REFUSED").toMatchObject({ ok: false });
    expect(afterVoid, "GOOGLE_WS_5450_VOID_REFUSED").toEqual({ n: 1 });
    // The later read raises a card again: the earlier grant does not answer it.
    expect(approvals.at(-1), "GOOGLE_WS_5450_LATER_READ_NOT_ANSWERED_BY_THE_GRANT").toEqual([
      { tool: "get_thread", answeredBy: "card", choice: "ALLOW_ONCE", reason: null },
    ]);
    expect(results[2], "GOOGLE_WS_5450_LATER_READ_ANSWERED").toMatchObject({ ok: true });
    expect(rows, "GOOGLE_WS_5450_ROW_LEFT").toEqual({ n: 1 });
    expect(listed, "GOOGLE_WS_5450_NOT_LISTED").toEqual([]);
  }, 60_000);

const calendarScopes = [
  "calendar.calendarlist.readonly",
  "calendar.events.readonly",
  "calendar.events.freebusy",
].map((s) => "https://www.googleapis.com/auth/" + s);
const calendarPolicy = ithacaPolicy().replace("[gmail]", "[calendar]");
const calendarRead = "brain_google_calendar_read";
const windowAtIthaca = { start: "2026-07-12T08:00:00Z", end: "2026-07-12T09:00:00Z" };
const assembly = {
  id: "assembly-event-id",
  summary: "Ithaca assembly",
  start: { dateTime: windowAtIthaca.start },
  end: { dateTime: windowAtIthaca.end },
};
for (const backend of ["pi", "claude"] as const) {
  test(`calendar ${backend} keeps event ids, card titles, raw page tokens and slot text out of structured results`, async () => {
    const results: Result[] = [];
    const cards: unknown[] = [];
    const page = { events: [assembly], accessRole: "owner", nextPageToken: "raw-token" };
    const outcome = await hostedTurn(
      backend,
      async (call) => {
        const list = await call(calendarRead, {
          target: "events",
          calendar: "primary",
          ...windowAtIthaca,
        });
        results.push(list);
        if (!list.ok) return;
        const event = (list.result!.events as { event: string }[])[0]!.event;
        results.push(await call(calendarRead, { target: "event", calendar: "primary", event }));
        results.push(
          await call(calendarRead, {
            target: "freebusy",
            calendars: ["primary"],
            ...windowAtIthaca,
          }),
        );
        results.push(
          await call(calendarRead, {
            target: "freebusy",
            attendees: ["odysseus@example.com"],
            ...windowAtIthaca,
          }),
        );
      },
      {
        calendarScopes,
        policy: calendarPolicy,
        scenario: {
          list_events: { data: page },
          get_event: [{ result: prompt() }, { data: assembly }],
          suggest_time: {
            data: {
              timeSlots: [
                {
                  startTime: windowAtIthaca.start,
                  endTime: windowAtIthaca.end,
                  summary: assembly.summary,
                },
              ],
            },
          },
        },
        answer: (frame) => {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame.input);
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            updatedInput: { choice: "ALLOW_ONCE" },
            channel: "card",
          };
        },
      },
    );
    expect(results[0], "CALENDAR_EVENTS_STRUCTURED").toMatchObject({
      ok: true,
      result: {
        kind: "events",
        view: "structured",
        events: [{ event: expect.stringMatching(/^ev_/) }],
        next_cursor: expect.stringMatching(/^gc_/),
      },
    });
    expect(results[1]).toMatchObject({ ok: true, result: { kind: "event", view: "structured" } });
    expect(cards).toMatchObject([
      {
        operation: "calendar.events.get",
        item: { known: true, subject: assembly.summary, date: windowAtIthaca.start },
      },
    ]);
    expect(results[2]).toMatchObject({
      ok: true,
      result: { kind: "busy", groups: [{ complete: false, intervals: [windowAtIthaca] }] },
    });
    expect(results[3]).toMatchObject({
      ok: true,
      result: {
        kind: "suggestions",
        slots: [{ ...windowAtIthaca, duration_minutes: 60 }],
        omitted_count: null,
      },
    });
    for (const text of [assembly.id, assembly.summary, "raw-token", "odysseus@example.com"])
      expect(JSON.stringify(results)).not.toContain(text);
    expect(outcome.taint).toEqual([]);
  });
}

for (const backend of ["pi", "claude"] as const) {
  test(`calendar ${backend} pages primary search under its own grant and taints only the content page before release`, async () => {
    const results: Result[] = [],
      cards: unknown[] = [];
    const page = { data: { events: [assembly], nextPageToken: "search-page-two" } };
    const input = { target: "search", query: "assembly", view: "content" };
    let db: Awaited<ReturnType<typeof createApp>>["db"] | undefined;
    let before = 0;
    let noted = false;
    const outcome = await hostedTurn(
      backend,
      async (call) => {
        const first = await call(calendarRead, input);
        noted = !!db!.query("SELECT 1 FROM google_note_prints WHERE kind = 'content'").get();
        results.push(first);
        before = googleTaints(db!).length;
        const cursor = first.result?.next_cursor;
        results.push(await call(calendarRead, { ...input, cursor, query: "loom" }));
        results.push(await call(calendarRead, { ...input, cursor, view: "structured" }));
        results.push(await call(calendarRead, { ...input, cursor }));
        results.push(await call(calendarRead, { target: "calendars" }));
      },
      {
        calendarScopes,
        policy: calendarPolicy,
        prepare: (app) => {
          db = app.db;
        },
        scenario: {
          search_events: [
            { result: prompt() },
            page,
            { result: prompt() },
            { data: { events: [] } },
          ],
          list_calendars: [{ result: prompt() }, { data: { calendars: [] } }],
        },
        answer: (frame) => {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame.input);
          return cards.length === 1
            ? {
                type: "tool_approval",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                updatedInput: { choice: "ALLOW_ONCE" },
                forSession: true,
                channel: "card",
              }
            : {
                type: "tool_denial",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                message: "Keep weaving",
              };
        },
      },
    );
    expect(results[0]).toMatchObject({
      ok: true,
      result: {
        kind: "event_search",
        view: "content",
        events: [{ untrusted: { title: assembly.summary } }],
      },
    });
    expect(before, "CALENDAR_TAINT_BEFORE_CONTENT").toBe(1);
    expect(noted, "CALENDAR_NOTE_BEFORE_CONTENT").toBe(true);
    expect(results.slice(1, 3)).toEqual(
      Array(2).fill(
        expect.objectContaining({ error: expect.objectContaining({ reason: "cursor" }) }),
      ),
    );
    expect(results[3]).toMatchObject({ ok: true, result: { events: [], next_cursor: null } });
    expect(results[4]).toMatchObject({ ok: false, error: { code: "approval_denied" } });
    expect(cards).toMatchObject([
      { operation: "calendar.events.search", arguments: { query: "assembly" } },
      { operation: "calendar.calendars.list" },
    ]);
    expect(outcome.fake.callsOf("search_events").map((r) => r.params.arguments)).toEqual(
      [0, 0, 1, 1].map((n) => ({
        query: "assembly",
        pageSize: 25,
        ...(n ? { pageToken: "search-page-two" } : {}),
      })),
    );
    expect(
      outcome.sent
        .map((line) => JSON.parse(line))
        .filter((frame) => frame.type === "google_read_answered"),
    ).toHaveLength(1);
    expect(JSON.stringify([...cards, ...outcome.audit])).not.toContain("search-page-two");
  });
  test(`calendar ${backend} refuses routed reads and both write slots without discovery`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      backend,
      async (call) => {
        results.push(await call(calendarRead, { target: "calendars" }));
        results.push(
          await call("brain_google_calendar_event", {
            calendar: "primary",
            action: "create",
            title: "Assembly",
            ...windowAtIthaca,
          }),
        );
        results.push(
          await call("brain_google_calendar_respond", {
            calendar: "primary",
            event: "ev_" + "a".repeat(22),
            response: "accepted",
            scope: "instance",
          }),
        );
      },
      {
        calendarScopes,
        policy: ROUTED.replace("[gmail]", "[calendar]"),
        exposure: { visible: '["journal"]', hidden: "[]" },
      },
    );
    expect(results).toMatchObject([
      { error: { reason: "recipient_restricted" } },
      { error: { code: "unavailable" } },
      { error: { code: "unavailable" } },
    ]);
    expect(outcome.fake.requests).toEqual([]);
  });
  test(`calendar ${backend} binds every returned handle to the chat, calendar and connection`, async () => {
    const results: Result[] = [];
    let active: Awaited<ReturnType<typeof createApp>>;

    const outcome = await hostedTurn(
      backend,
      async (call) => {
        const list = await call(calendarRead, { target: "calendars" });
        results.push(list);
        if (!list.ok || !list.result) throw new Error(JSON.stringify(list));
        const calendar = (list.result.calendars as { calendar: string }[])[0]!.calendar;
        const page = await call(calendarRead, { target: "events", calendar, ...windowAtIthaca });
        results.push(page);
        if (!page.ok || !page.result) throw new Error(JSON.stringify(page));
        const event = (page.result.events as { event: string }[])[0]!.event;
        results.push(await call(calendarRead, { target: "event", calendar: "primary", event }));
        // A real handle stored for another chat must be as unknown here as a guess.

        seedServingDb(active.db, (db) => {
          db.run(
            "INSERT INTO sessions(id,title,created_at,last_active_at) VALUES ('aeaea','The voyage',1,1)",
          );
          db.query("UPDATE google_calendar_handles SET session_id='aeaea' WHERE handle=?").run(
            event,
          );
        });
        results.push(await call(calendarRead, { target: "event", calendar, event }));
        seedServingDb(active.db, (db) => {
          db.query(
            "UPDATE google_calendar_handles SET session_id=?,account_identity='other-connection' WHERE handle=?",
          ).run(SESSION, event);
        });
        results.push(await call(calendarRead, { target: "event", calendar, event }));
      },
      {
        calendarScopes,
        policy: calendarPolicy,
        prepare: (app) => {
          active = app;
        },
        scenario: {
          list_calendars: {
            data: { calendars: [{ id: "penelope@example.com", summary: "The loom" }] },
          },
          list_events: { data: { events: [assembly] } },
        },
      },
    );
    expect(results[0]).toMatchObject({
      ok: true,
      result: { calendars: [{ calendar: expect.stringMatching(/^cal_/) }] },
    });
    expect(outcome.fake.callsOf("list_events")[0]?.params.arguments).toMatchObject({
      calendarId: "penelope@example.com",
    });
    expect(JSON.stringify(results)).not.toContain("penelope@example.com");
    expect(results.slice(2).map((result) => result.error?.code)).toEqual([
      "not_found",
      "not_found",
      "not_found",
    ]);
    expect(outcome.fake.callsOf("get_event")).toHaveLength(0);
  });
}
for (const [label, options, reason] of [
  ["missing scope", { calendarScopes: [] }, "read_scope_missing"],
  [
    "Gmail only",
    { calendarScopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
    "read_scope_missing",
  ],
  ["agent", { calendarScopes, principal: "agent" as const }, "not_owner"],
  ["declined training", { calendarScopes, trained: false }, "training_declined"],
] as const)
  test(`calendar ${label} refuses before discovery`, async () => {
    const results: Result[] = [];
    const outcome = await hostedTurn(
      "pi",
      async (call) => {
        results.push(await call(calendarRead, { target: "calendars" }));
      },
      {
        ...options,
        calendarScopes: [...options.calendarScopes],
        policy: calendarPolicy,
        answer: (frame) =>
          frame.type === "tool_approval_request"
            ? {
                type: "tool_denial",
                toolUseId: frame.toolUseId,
                turnId: frame.turnId,
                message: "Keep weaving",
              }
            : undefined,
      },
    );
    expect(results[0]).toMatchObject({ ok: false, error: { reason } });
    expect(outcome.fake.requests).toEqual([]);
  });

const calendarEvent = "brain_google_calendar_event";
const calendarWrites = [...calendarScopes, "https://www.googleapis.com/auth/calendar.events"];
const writePolicy =
  calendarPolicy + "\n  operations: {calendar.event.create: allow, calendar.event.update: allow}";
const createAssembly = {
  calendar: "primary",
  action: "create",
  title: assembly.summary,
  ...windowAtIthaca,
};
const savedAssembly = {
  ...assembly,
  updated: "2026-07-12T07:00:00Z",
  organizer: { email: "odysseus@example.com" },
  attendees: [],
  eventType: "DEFAULT",
  status: "confirmed",
  visibility: "default",
};
for (const backend of ["pi", "claude"] as const)
  test(`calendar ${backend} creates and edits only on exact irreversible cards under allow`, async () => {
    const cards: unknown[] = [],
      results: Result[] = [];
    const { fake } = await hostedTurn(
      backend,
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        results.push(created);
        if (created.ok)
          results.push(
            await call(calendarEvent, {
              action: "update",
              calendar: "primary",
              event: created.result!.event,
              scope: "instance",
              location: "Hall",
            }),
          );
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [{ data: savedAssembly }, { data: savedAssembly }],
          update_event: { data: { ...savedAssembly, location: "Hall" } },
        },
        answer(frame) {
          if (frame.type !== "tool_approval_request") return;
          cards.push(frame.input);
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            channel: "card",
            updatedInput: frame.input,
          };
        },
      },
    );
    expect(results, "CALENDAR_APPROVED").toMatchObject([
      {
        ok: true,
        effect: "irreversible",
        admission: "card",
        result: { event: expect.stringMatching(/^ev_/) },
      },
      { ok: true, effect: "irreversible", admission: "card" },
    ]);
    expect(JSON.stringify(results)).not.toContain(assembly.id);
    expect(cards).toMatchObject(
      ["create", "update"].map((action) => ({
        operation: "calendar.event." + action,
        offers: { allow_always: false, allow_for_session: false },
        payload: { notification: "none", after: { title: assembly.summary } },
      })),
    );
    expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "update_event"]);
    expect(fake.callsOf("create_event")[0]?.params.arguments).toEqual({
      summary: assembly.summary,
      startTime: windowAtIthaca.start,
      endTime: windowAtIthaca.end,
      allDay: false,
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    });
    expect(fake.callsOf("update_event")[0]?.params.arguments).toEqual({
      eventId: assembly.id,
      location: "Hall",
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    });
  }, 60_000);

test("calendar keeps primary separate from a secondary ID matching only the folded account", async () => {
  const email = "Odysseus@example.com";
  const primary = { ...savedAssembly, organizer: { email } };
  const secondary = savedAssembly;
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, { target: "calendars" });
      const calendars = list.result!.calendars as { calendar: string }[];
      expect(calendars[0]!.calendar).toBe("primary");
      const calendar = calendars[1]!.calendar;
      expect(calendar).toMatch(/^cal_/);
      const edit = async (target: string) => {
        const events = await call(calendarRead, {
          target: "events",
          calendar: target,
          ...windowAtIthaca,
        });
        const event = (events.result!.events as { event: string }[])[0]!.event;
        return call(calendarEvent, {
          action: "update",
          calendar: target,
          event,
          scope: "instance",
          location: "Hall",
        });
      };
      expect(await edit("primary")).toMatchObject({
        ok: false,
        error: { code: "outcome_unknown" },
      });
      expect(await edit(calendar), "CALENDAR_DISTINCT_PRIMARY").toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      connectedEmail: email,
      policy: writePolicy.replace("odysseus@example.com", email),
      answer: approveCalendar,
      scenario: {
        list_calendars: { data: { calendars: [{ id: email }, { id: secondary.organizer.email }] } },
        list_events: [primary, secondary].map((event) => ({ data: { events: [event] } })),
        get_event: [primary, primary, secondary, secondary].map((data) => ({ data })),
        update_event: [{ status: 503 }, { data: { ...secondary, location: "Hall" } }],
      },
    },
  );
  const calls = fake.callsOf("update_event").map((c) => c.params.arguments);
  expect(calls).toHaveLength(2);
  expect(calls[0]).not.toHaveProperty("calendarId");
  expect(calls[1]).toHaveProperty("calendarId", secondary.organizer.email);
}, 60000);

test("calendar removal rechecks the approved audience against the locked read", async () => {
  const saved = { ...savedAssembly, attendees: [savedAssembly.organizer] };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      answer: approveCalendar,
      scenario: {
        create_event: { data: saved },
        get_event: { data: saved },
        delete_event: { data: { id: saved.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        expect(await request(path, { inverseId })).toMatchObject({
          ok: true,
          card: { payload: { attendees: [saved.organizer.email] } },
        });
        // Damage only the cached membership, keeping the correct full event digest.
        seedServingDb(app.db, (db) =>
          db.run(
            "UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.result.calendarSelfAttendee',json('false'))",
          ),
        );
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({ ok: true, card: { payload: { attendees: [] } } });
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
          "CALENDAR_DELETE_AUDIENCE",
        ).toMatchObject({ ok: false, error: { reason: "event_changed" } });
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(0);
}, 60000);

test("calendar can narrow public visibility without offering a public restoration", async () => {
  const original = { ...savedAssembly, visibility: "public" };
  const edited = { ...original, visibility: "private" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const events = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const event = (events.result!.events as { event: string }[])[0]!.event;
      const target = { action: "update", calendar: "primary", scope: "instance", event };
      expect(
        await call(calendarEvent, { ...target, visibility: "public" }),
        "CALENDAR_NO_CHANGE",
      ).toMatchObject({
        ok: false,
        error: { reason: "event_unchanged" },
      });
      expect(
        await call(calendarEvent, { ...target, visibility: "private" }),
        "CALENDAR_NARROW_PUBLIC",
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [original] } },
        get_event: [original, original, original].map((data) => ({ data })),
        update_event: { data: edited },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const listing = await request();
        expect(listing.inverses).toMatchObject([
          { compensation: false, undo: { reason: "snapshot_not_restorable" } },
        ]);
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        expect(await request("/compensation", { inverseId })).toMatchObject({ ok: false });
      },
    },
  );
  expect(cards).toMatchObject([
    { payload: { before: { visibility: "public" }, after: { visibility: "private" } } },
  ]);
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
    {
      eventId: original.id,
      visibility: "private",
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    },
  ]);
}, 60000);

test("calendar preserves the verified local part across writes and journal compensation", async () => {
  const email = "Odysseus@example.com";
  const original = {
    ...savedAssembly,
    organizer: { email, id: "owner" },
    attendees: [{ email, id: "owner", responseStatus: "accepted" }],
  };
  const edited = { ...original, location: "Hall" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created, "CALENDAR_MAILBOX_CREATE").toMatchObject({ ok: true });
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          event: created.result!.event,
          scope: "instance",
          location: "Hall",
          attendees: [email],
        }),
        "CALENDAR_MAILBOX_UPDATE",
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      connectedEmail: email,
      policy: writePolicy.replace("odysseus@example.com", email) + "\n  calendar: {invite: [self]}",
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        create_event: { data: original },
        get_event: [original, original, edited, original].map((data) => ({ data })),
        update_event: [{ data: edited }, { data: original }],
        delete_event: {
          data: {
            ...original,
            organizer: { email },
            attendees: [{ email }],
            status: "cancelled",
            updated: "2026-07-12T08:00:00Z",
          },
        },
      },
      async inspect(app, _reload, _frames, principal) {
        expect(app.db.query("SELECT DISTINCT account_identity FROM google_inverses").all()).toEqual(
          [{ account_identity: email.toLowerCase() }],
        );
        const request = await calendarJournal(app, principal);
        const entries = (await request()).inverses as { inverseId: string }[];
        expect(entries).toHaveLength(2);
        for (const { inverseId } of entries.reverse()) {
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview, "CALENDAR_MAILBOX_PREVIEW").toMatchObject({
            ok: true,
            card: { payload: { account: email, attendees: [email] } },
          });
          expect(
            await request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            }),
          ).toMatchObject({ ok: true });
        }
      },
    },
  );
  expect(cards).toMatchObject([{ payload: { account: email } }, { payload: { account: email } }]);
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60000);

for (const duringRead of [false, true])
  test(`calendar compensation invalidates a clean preview when the session becomes tainted ${duringRead ? "during recheck" : "before approval"}`, async () => {
    const held = Promise.withResolvers<void>();
    let calls: ReturnType<typeof createIthacaMcp>;
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        prepare(_app, mcp) {
          calls = mcp;
        },
        scenario: {
          create_event: { data: savedAssembly },
          get_event: duringRead
            ? [{ data: savedAssembly, wait: held.promise }, { data: savedAssembly }]
            : { data: savedAssembly },
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = () => request("/compensation", { inverseId });
          const submit = (answer: Record<string, unknown>) =>
            request("/compensation", {
              inverseId,
              approvalId: answer.approvalId,
              channel: "card",
              card: answer.card,
            });
          const clean = await preview();
          expect(clean, "CALENDAR_CLEAN_PREVIEW").toMatchObject({
            ok: true,
            card: { tainted: false },
          });
          const pending = duringRead ? submit(clean) : undefined;
          try {
            if (duringRead)
              await until(
                () => calls.callsOf("get_event").length === 1,
                () => calls.calls,
              );
            seedServingDb(app.db, (db) =>
              recordGovernanceEvent(db, {
                kind: "taint",
                turnId: "ithaca-chart",
                sessionId: SESSION,
                actor: "interactive",
                profile: "governed",
                model: null,
                payload: { source: "user_marked", tool: "Read", detail: "Untrusted chart" },
              }),
            );
          } finally {
            held.resolve();
          }
          expect(await (pending ?? submit(clean)), "CALENDAR_STALE_TAINT").toMatchObject({
            ok: false,
          });
          const warned = await preview();
          expect(warned, "CALENDAR_TAINTED_PREVIEW").toMatchObject({
            ok: true,
            card: { tainted: true },
          });
          expect(await submit(warned)).toMatchObject({ ok: true });
          const receipts = queryGovernanceEvents(app.db, { kinds: ["outward_action"], limit: 10 });
          expect(
            receipts.map((row) => row.payload),
            "CALENDAR_TAINTED_RECEIPT",
          ).toContainEqual(
            expect.objectContaining({
              tainted: true,
              google: expect.objectContaining({ operation: "calendar.event.delete" }),
            }),
          );
        },
      },
    );
    expect(fake.calls).toEqual([
      "create_event",
      ...(duringRead ? ["get_event"] : []),
      "get_event",
      "delete_event",
    ]);
  }, 60000);

test("calendar journal requires a separate exact owner card, rechecks the full event and consumes one compensation", async () => {
  const changed = { ...savedAssembly, organizer: { ...savedAssembly.organizer, id: "changed" } };
  const { fake, audit } = await hostedTurn(
    "pi",
    async (call) => {
      expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [{ data: changed }, { data: savedAssembly }],
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
      },
      answer(frame) {
        if (frame.type !== "tool_approval_request") return;
        return {
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
          updatedInput: frame.input,
        };
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const listing = await request();
        expect(listing, "CALENDAR_COMPENSATION_LIST").toMatchObject({
          inverses: [
            { operation: "calendar.event.create", undo: { available: false }, compensation: true },
          ],
        });
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        expect(await request("/undo", { inverseId })).toMatchObject({
          ok: false,
          error: { reason: "separate_approval" },
        });
        const review = async () => {
          const preview = await request("/compensation", { inverseId });
          expect(preview).toMatchObject({
            ok: true,
            card: {
              operation: "calendar.event.delete",
              effect: "irreversible",
              payload: { compensation: true, before: { title: assembly.summary }, after: null },
            },
          });
          return { inverseId, channel: "card", approvalId: preview.approvalId, card: preview.card };
        };
        const edited = await review();
        expect(
          await request("/compensation", {
            ...edited,
            card: { ...(edited.card as object), tainted: true },
          }),
        ).toMatchObject({ ok: false });
        expect(await request("/compensation", await review())).toMatchObject({
          ok: false,
          error: { reason: "event_changed" },
        });
        const exact = await review();
        expect(await request("/compensation", exact)).toMatchObject({
          ok: true,
          operation: "calendar.event.delete",
        });
        expect(await request("/compensation", exact)).toMatchObject({ ok: false });
        expect(
          queryGovernanceEvents(app.db, { kinds: ["outward_action"], limit: 10 }).map(
            (row) => row.payload,
          ),
          "CALENDAR_CLEAN_RECEIPT",
        ).toContainEqual(
          expect.objectContaining({
            tainted: false,
            google: expect.objectContaining({ operation: "calendar.event.delete" }),
          }),
        );
        expect(await request(), "CALENDAR_SETTLED_JOURNAL").toMatchObject({
          inverses: [{ compensation: false, undo: { available: false, reason: "undone" } }],
          unknown: { count: 0 },
        });
      },
    },
  );
  expect(
    audit.map((e) => e.payload),
    "CALENDAR_DIRECT_UNDO_AUDIT",
  ).toContainEqual(
    expect.objectContaining({
      operation: "calendar.event.create",
      reason: "separate_approval",
      effect: "irreversible",
    }),
  );
  expect(
    audit.map((e) => e.payload),
    "CALENDAR_COMPENSATION_AUDIT",
  ).toContainEqual(
    expect.objectContaining({
      operation: "calendar.event.delete",
      decision: "approved",
      admission: null,
      decisionEventId: expect.any(Number),
      outcome: "returned",
    }),
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "delete_event"]);
  expect(fake.callsOf("delete_event")[0]?.params.arguments).toEqual({
    eventId: assembly.id,
    notificationLevel: "NONE",
  });
}, 60_000);

function approveCalendar(frame: ServerMessage): ClientMessage | undefined {
  if (frame.type === "tool_approval_request")
    return {
      type: "tool_approval",
      toolUseId: frame.toolUseId,
      turnId: frame.turnId,
      channel: "card",
      updatedInput: frame.input,
    };
}
test("calendar updates refuse drift beyond the timestamp, a new audience and incomplete evidence before dispatch", async () => {
  const results: Result[] = [],
    cards: unknown[] = [];
  const changes = [
    { creator: { id: "another" } },
    { attendees: [{ email: "penelope@example.com", self: true }] },
    { attendees: undefined },
    { attendeesOmitted: true },
    { organizer: undefined },
    { updated: undefined },
    { recurrence: ["RRULE:FREQ=DAILY"] },
    { eventType: "WORKING_LOCATION" },
    { conferenceUrl: "https://example.com" },
    { attachments: [{ fileUrl: "https://example.com" }] },
    { status: "cancelled" },
    { id: "another" },
    { visibility: "public" },
    { attendees: [{ email: savedAssembly.organizer.email, additionalGuests: 1 }] },
  ];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const event = (list.result!.events as { event: string }[])[0]!.event;
      const input = {
        action: "update",
        calendar: "primary",
        event,
        scope: "instance",
        location: "Hall",
      };
      for (const _ of changes) results.push(await call(calendarEvent, input));
      for (const extra of [
        { scope: "following" },
        { scope: "series" },
        { attendees: ["penelope@example.com"] },
        { event: "ev_AAAAAAAAAAAAAAAAAAAAAA" },
      ])
        results.push(await call(calendarEvent, { ...input, ...extra }));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        get_event: changes.flatMap((change) => [
          { data: savedAssembly },
          { data: { ...savedAssembly, ...change } },
        ]),
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(fake.callsOf("update_event"), "CALENDAR_LOCKED_REREAD").toEqual([]);
  expect(results[0]).toMatchObject({ ok: false, error: { reason: "prepared_changed" } });
  expect(results.every((r) => !r.ok)).toBe(true);
  expect(cards).toHaveLength(changes.length);
  expect(fake.callsOf("get_event")).toHaveLength(2 * changes.length);
}, 60_000);

test("calendar write scope cannot be supplied by a Gmail grant", async () => {
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: [...calendarScopes, "https://www.googleapis.com/auth/gmail.modify"],
      policy: writePolicy,
      answer: approveCalendar,
    },
  );
  expect(results).toMatchObject([{ ok: false, error: { reason: "write_scope_missing" } }]);
  expect(fake.requests).toEqual([]);
}, 60_000);

test("calendar refuses an edited card, standing choices, voice and a missing echo", async () => {
  const results: Result[] = [];
  let count = 0;
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      for (let i = 0; i < 5; i++) results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: { create_event: { data: savedAssembly } },
      answer(frame) {
        if (frame.type !== "tool_approval_request") return;
        const allow = approveCalendar(frame)!;
        if (allow.type !== "tool_approval") throw Error("Expected approval");
        switch (++count) {
          case 1:
            return { ...allow, updatedInput: { ...frame.input, tainted: true } };
          case 2:
            return { ...allow, always: true };
          case 3:
            return { ...allow, forSession: true };
          case 4:
            return { ...allow, channel: "voice" };
          case 6:
            return { ...allow, updatedInput: undefined };
          default:
            return {
              type: "tool_denial",
              toolUseId: frame.toolUseId,
              turnId: frame.turnId,
              message: "Keep weaving",
            };
        }
      },
    },
  );
  expect(fake.calls, "CALENDAR_REQUIRE_ECHO").toEqual([]);
  expect(results.every((r) => !r.ok)).toBe(true);
  expect(results.slice(0, 3)).toMatchObject(
    ["edited", "standing_choice_unavailable", "standing_choice_unavailable"].map((reason) => ({
      error: { reason },
    })),
  );
  expect(count).toBeGreaterThanOrEqual(6);
}, 60_000);

test("calendar tainted creates still require the exact card and never retry a lost reply", async () => {
  const cards: unknown[] = [],
    results: Result[] = [];
  const { fake, audit } = await hostedTurn(
    "pi",
    async (call) => {
      results.push(
        await call(calendarRead, {
          target: "events",
          calendar: "primary",
          view: "content",
          ...windowAtIthaca,
        }),
      );
      results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        create_event: { status: 503 },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      async inspect(app, _reload, _frames, principal) {
        expect(app.db.query("SELECT operation,state FROM google_inverses").all()).toEqual([
          { operation: "calendar.event.create", state: "unknown" },
        ]);
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        expect(await request("/undo", { inverseId }), "CALENDAR_UNKNOWN_WRITE_UNDO").toMatchObject({
          ok: false,
          error: { reason: "outcome_unknown", message: expect.stringContaining("Check Calendar") },
        });
      },
    },
  );
  expect(results).toMatchObject([{ ok: true }, { ok: false, error: { code: "outcome_unknown" } }]);
  expect(cards).toMatchObject([
    {
      tainted: true,
      effect: "irreversible",
      offers: { allow_always: false, allow_for_session: false },
    },
  ]);
  expect(
    audit.map((e) => e.payload),
    "CALENDAR_UNKNOWN_WRITE_AUDIT",
  ).toContainEqual(
    expect.objectContaining({
      operation: "calendar.event.create",
      reason: "outcome_unknown",
      effect: "irreversible",
    }),
  );
  expect(fake.calls).toEqual(["list_events", "create_event"]);
}, 60_000);

function calendarConfirmation() {
  const exact = prompt();
  const params = exact.inputRequests.approval_choice.params;
  Reflect.deleteProperty(params, "message");
  Reflect.deleteProperty(params.requestedSchema.properties.approval_choice, "title");
  return exact;
}

test("calendar records only a fixed validation category for an unreadable confirmation", async () => {
  const request = invitationConfirmation();
  const params = request.inputRequests.approval_choice.params;
  const schema = params.requestedSchema;
  const field = schema.properties.approval_choice;
  const withParams = (patch: object) => ({
    ...request,
    inputRequests: {
      approval_choice: { method: "elicitation/create", params: { ...params, ...patch } },
    },
  });
  const withField = (patch: object) =>
    withParams({
      requestedSchema: { ...schema, properties: { approval_choice: { ...field, ...patch } } },
    });
  const cases = {
    envelope: { ...request, requestState: "" },
    decision_field: withParams({ requestedSchema: { ...schema, required: ["unknown"] } }),
    choices: withField({ enum: ["ALLOW_ONCE", "ALLOW_ONCE"], enumNames: ["One", "Two"] }),
    choice_labels: withField({ enumNames: ["Only one"] }),
    tool_identity: withField({ title: "Use delete_event?" }),
    missing_tool: withField({ title: "Allow this change?" }),
    display: withParams({ message: "" }),
    extra_fields: withParams({ other_loom: { arguments: { summary: "Extra instruction" } } }),
    result_metadata: { ...request, _meta: { title: "Extra title", arguments: {} } },
    prompt_metadata: withParams({ _meta: { title: "Extra title" } }),
  };
  const { fake, audit, sent } = await hostedTurn(
    "pi",
    async (call) => {
      for (const validation of Object.keys(cases)) {
        const response = await call(calendarEvent, createAssembly);
        expect(response, validation).toMatchObject({
          ok: false,
          error: { code: "approval_denied", reason: "confirmation_unreadable" },
        });
        expect(JSON.stringify(response)).not.toContain(validation);
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: { create_event: Object.values(cases).map((result) => ({ result })) },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(Object.keys(cases).length);
  expect(sent.some((text) => text.includes("google_calendar_answered"))).toBe(false);
  expect(
    audit.map((line) => line.payload.confirmations),
    "CALENDAR_VALIDATION_CATEGORY",
  ).toEqual(
    Object.keys(cases).map((validation) => [
      {
        tool: "create_event",
        choices: [],
        answeredBy: "none",
        choice: null,
        reason: "confirmation_unreadable",
        validation,
      },
    ]),
  );
  expect(JSON.stringify(audit)).not.toMatch(
    /requestBinding|Ithaca assembly|other_loom|Extra instruction|Extra title|Allow this change/,
  );
}, 60_000);

test("calendar creates once after one card despite Google result metadata", async () => {
  const form = invitationConfirmation();
  const params = form.inputRequests.approval_choice.params;
  params.message = "Ithaca assembly";
  params.requestedSchema.properties.approval_choice.title = "Allow create_event?";
  const result = { ...form, _meta: { title: "Ignored loom title", isConfirmation: true } };
  let cards = 0;
  const { fake, audit, sent } = await hostedTurn(
    "claude",
    async (call) => {
      const response = await call(calendarEvent, {
        ...createAssembly,
        visibility: "private",
        notification: "none",
      });
      expect(response, "CALENDAR_PRIVATE_CONFIRMATION").toMatchObject({ ok: true });
      expect(JSON.stringify(response)).not.toContain("Ignored loom title");
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards++;
        return approveCalendar(frame);
      },
      scenario: {
        create_event: [{ result }, { data: { ...savedAssembly, visibility: "private" } }],
      },
    },
  );
  expect(cards).toBe(1);
  const receipts = sent
    .map((text) => JSON.parse(text))
    .filter((frame) => frame.type === "google_calendar_answered");
  expect(receipts).toHaveLength(1);
  expect(receipts[0].answer).toMatchObject({
    tool: "create_event",
    choice: "ALLOW_ONCE",
    message: params.message,
  });
  const calls = fake.callsOf("create_event");
  expect(calls).toHaveLength(2);
  expect(calls[1]!.params).toEqual({
    ...calls[0]!.params,
    requestState: form.requestState,
    inputResponses: {
      approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
    },
  });
  expect(JSON.stringify([sent, audit])).not.toContain("Ignored loom title");
}, 60_000);

test("calendar declines a different Google confirmation and answers the exact one once", async () => {
  const exact = calendarConfirmation();
  const conflicting = structuredClone(exact);
  conflicting.inputRequests.approval_choice.params.message = "Delete the assembly?";
  const titled = structuredClone(exact);
  titled.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title =
    "Delete the assembly?";
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      for (let i = 0; i < 4; i++) results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: [
          { result: { ...exact, arguments: { summary: "Changed" } } },
          { result: conflicting },
          { result: titled },
          { result: exact },
          { data: savedAssembly },
        ],
      },
      answer: approveCalendar,
    },
  );
  expect(results, "CALENDAR_CONFIRMATION_BOUND").toMatchObject([
    { ok: false, error: { code: "approval_denied" } },
    { ok: false, error: { code: "approval_denied" } },
    { ok: false, error: { code: "approval_denied" } },
    { ok: true },
  ]);
  const calls = fake.callsOf("create_event");
  expect(calls.map((c) => c.params.requestState)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    exact.requestState,
  ]);
  expect(calls[4]?.params.arguments).toEqual(calls[3]?.params.arguments);
  expect(calls[4]?.params.inputResponses).toMatchObject({
    approval_choice: { content: { approval_choice: "ALLOW_ONCE" } },
  });
}, 60_000);

async function calendarJournal(
  app: Awaited<ReturnType<typeof createApp>>,
  principal: ReturnType<typeof createPrincipal>,
) {
  const cookie = (
    await generateSignedCookie("brain_ui_session", principal.id, COOKIE_SECRET)
  ).split(";")[0]!;
  const path = `http://127.0.0.1/api/sessions/${SESSION}/google/inverses`;
  return async function request(extra = "", body?: object) {
    const response = await app.fetch(
      new Request(path + extra, {
        method: body ? "POST" : "GET",
        headers: {
          cookie,
          "content-type": "application/json",
          origin: "http://127.0.0.1",
          host: "127.0.0.1",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return response.json() as Promise<Record<string, unknown>>;
  };
}

test("calendar journal compensation answers once and displays a separate receipt", async () => {
  const dialog = invitationConfirmation();
  dialog.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title =
    "Allow delete_event?";
  dialog.inputRequests.approval_choice.params.message = "Remove the assembly?";
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: { data: savedAssembly },
        delete_event: [{ result: dialog }, { data: { id: savedAssembly.id, status: "cancelled" } }],
      },
      async inspect(app, _reload, frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        const preview = await request("/compensation", { inverseId });
        expect(preview.ok).toBe(true);
        const result = await request("/compensation", {
          inverseId,
          channel: "card",
          approvalId: preview.approvalId,
          card: preview.card,
        });
        expect(result).toMatchObject({ ok: true });
        const receipts = frames
          .map((text) => JSON.parse(text))
          .filter((frame) => frame.type === "google_calendar_answered");
        expect(receipts, "CALENDAR_SEPARATE_DIALOG").toMatchObject([
          {
            answer: {
              separate: true,
              tool: "delete_event",
              choice: "ALLOW_ONCE",
              message: "Remove the assembly?",
            },
          },
        ]);
        expect(app.wsHost.googleReadGrants!.calendarAnswers(SESSION)).toEqual([receipts[0].answer]);
      },
    },
  );
  const calls = fake.callsOf("delete_event");
  expect(calls).toHaveLength(2);
  expect(calls[1]!.params.arguments).toEqual(calls[0]!.params.arguments);
  expect(calls[1]!.params.inputResponses).toMatchObject({
    approval_choice: { content: { approval_choice: "ALLOW_ONCE" } },
  });
}, 60000);

test("calendar journal restores only the approved edit and rejects corrupted, expired and replayed records", async () => {
  const edited = { ...savedAssembly, location: "Hall" };
  const { fake } = await hostedTurn(
    "claude",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const event = (list.result!.events as { event: string }[])[0]!.event;
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          event,
          scope: "instance",
          location: "Hall",
        }),
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        get_event: [{ data: savedAssembly }, { data: savedAssembly }, { data: edited }],
        update_event: [{ data: edited }, { data: savedAssembly }],
      },
      answer: approveCalendar,
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({
          ok: true,
          card: {
            operation: "calendar.event.update",
            payload: { before: { location: "Hall" }, after: { location: "" }, compensation: true },
          },
        });
        const exact = {
          inverseId,
          channel: "card",
          approvalId: preview.approvalId,
          card: preview.card,
        };
        expect(await request(path, { ...exact, channel: "voice" })).toHaveProperty("error");
        const row = app.db
          .query("SELECT precondition_json,expires_at,snapshot FROM google_inverses")
          .get() as { precondition_json: string; expires_at: number; snapshot: Uint8Array };
        const change = (pre: string, expiry: number, bytes: Uint8Array) =>
          seedServingDb(app.db, (db) =>
            db
              .query("UPDATE google_inverses SET precondition_json=?,expires_at=?,snapshot=?")
              .run(pre, expiry, bytes),
          );
        for (const [pre, expiry, bytes] of [
          ["{}", row.expires_at, row.snapshot],
          [
            JSON.stringify({ ...JSON.parse(row.precondition_json), target: "0".repeat(64) }),
            row.expires_at,
            row.snapshot,
          ],
          [row.precondition_json, Date.now() - 1, row.snapshot],
          [
            row.precondition_json,
            row.expires_at,
            new TextEncoder().encode(
              new TextDecoder().decode(row.snapshot).replace("Ithaca", "Changed"),
            ),
          ],
        ] as const) {
          change(pre, expiry, bytes);
          expect(await request(path, { inverseId })).toMatchObject({ ok: false });
        }
        change(row.precondition_json, row.expires_at, row.snapshot);
        expect(await request(path, exact)).toMatchObject({
          ok: true,
          operation: "calendar.event.update",
        });
        expect(await request(path, exact)).toMatchObject({ ok: false });
        expect(await request(), "CALENDAR_SETTLED_JOURNAL").toMatchObject({
          inverses: [{ compensation: false, undo: { available: false, reason: "undone" } }],
          unknown: { count: 0 },
        });
        expect(app.db.query("SELECT state,snapshot FROM google_inverses").get()).toEqual({
          state: "undone",
          snapshot: null,
        });
        const restored = app.db
          .query("SELECT brain_id,account_identity,inverse_json FROM google_inverses")
          .get() as { brain_id: string; account_identity: string; inverse_json: string };
        const { result, undo } = JSON.parse(restored.inverse_json);
        expect(undo.calendarFingerprint, "CALENDAR_RESTORED_FINGERPRINT").toMatch(/^[a-f0-9]{64}$/);
        const { createGoogleInverseReader } = await import("../src/google/undo.js");
        const reader = createGoogleInverseReader(app.db);
        const changed = (hash: string) =>
          reader.calendarChanged(
            restored.brain_id,
            restored.account_identity,
            "primary",
            assembly.id,
            hash,
          );
        expect(changed(undo.calendarFingerprint)).toBe(false);
        expect(changed(result.fingerprint)).toBe(true);
        for (const field of ["eventId", "result.id"]) {
          seedServingDb(app.db, (db) =>
            db
              .query("UPDATE google_inverses SET inverse_json=json_set(?, ?, 'other')")
              .run(restored.inverse_json, "$." + field),
          );
          expect(changed(undo.calendarFingerprint), "CALENDAR_CONFLICTING_TARGET " + field).toBe(
            true,
          );
        }
      },
    },
  );
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual(
    ["Hall", ""].map((location) => ({
      eventId: assembly.id,
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
      location,
    })),
  );
}, 60_000);

test("calendar distinguishes empty conference data from drift and unprojected conference details", async () => {
  const empty = { ...savedAssembly, conferenceData: {} };
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      results.push(created);
      if (!created.ok) return;
      const edit = {
        action: "update",
        calendar: "primary",
        event: created.result!.event,
        scope: "instance",
        location: "Hall",
      };
      results.push(await call(calendarEvent, edit));
      results.push(await call(calendarEvent, edit));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: empty },
        get_event: [empty, savedAssembly, empty, empty].map((data) => ({ data })),
        update_event: {
          data: { ...empty, location: "Hall", conferenceData: { conferenceId: "ithaca" } },
        },
      },
    },
  );
  expect(results[0], "CALENDAR_EMPTY_CONFERENCE").toMatchObject({ ok: true });
  expect(results[1], "CALENDAR_CONFERENCE_DRIFT").toMatchObject({
    ok: false,
    error: { reason: "prepared_changed" },
  });
  expect(results[2], "CALENDAR_UNPROJECTED_CONFERENCE").toMatchObject({
    ok: false,
    error: { code: "outcome_unknown", reason: "event_unverified" },
  });
  expect(fake.calls).toEqual([
    "create_event",
    "get_event",
    "get_event",
    "get_event",
    "get_event",
    "update_event",
  ]);
}, 60_000);

const ownerAssembly = {
  ...savedAssembly,
  organizer: { email: "odysseus@EXAMPLE.COM", self: true },
  creator: { email: "odysseus@example.com", self: true },
  attendees: undefined,
  conferenceData: {},
};

test("calendar owner-only creation, locked edit and deletion keep omitted attendees distinct from an empty list", async () => {
  const changed = { ...ownerAssembly, creator: undefined, location: "Hall" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const listed = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      expect(listed.result).toMatchObject({ events: [{ attendee_count: null }] });
      const created = await call(calendarEvent, createAssembly);
      expect(created, "CALENDAR_OWNER_RECEIPT").toMatchObject({ ok: true });
      const target = { calendar: "primary", scope: "instance", event: created.result!.event };
      const edit = { ...target, action: "update", location: "Hall" };
      expect(await call(calendarEvent, edit), "CALENDAR_OWNER_DRIFT").toMatchObject({
        ok: false,
        error: { reason: "prepared_changed" },
      });
      expect(await call(calendarEvent, edit)).toMatchObject({ ok: true });
      expect(await call(calendarEvent, { ...target, action: "delete" })).toMatchObject({
        ok: true,
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [ownerAssembly] } },
        create_event: { data: ownerAssembly },
        get_event: [
          ownerAssembly,
          { ...ownerAssembly, attendees: [] },
          ownerAssembly,
          ownerAssembly,
          changed,
          changed,
        ].map((data) => ({ data })),
        update_event: { data: changed },
        delete_event: { data: { id: assembly.id, status: "cancelled", attendees: [] } },
      },
    },
  );
  expect(cards).toMatchObject(
    ["create", "update", "update", "delete"].map((action) => ({
      operation: "calendar.event." + action,
      payload: { attendees: [], previousAttendees: [], privacy: "unverified" },
    })),
  );
  expect(fake.callsOf("create_event")).toHaveLength(1);
  expect(fake.callsOf("update_event")).toHaveLength(1);
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60_000);

for (const edit of [false, true])
  test(`calendar owner-only compensation requires a separate approval after ${edit ? "edit" : "create"}`, async () => {
    const changed = { ...ownerAssembly, location: "Hall" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created).toMatchObject({ ok: true });
        if (edit)
          expect(
            await call(calendarEvent, {
              calendar: "primary",
              action: "update",
              scope: "instance",
              event: created.result!.event,
              location: "Hall",
            }),
          ).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: ownerAssembly },
          get_event: (edit ? [ownerAssembly, ownerAssembly, changed] : [ownerAssembly]).map(
            (data) => ({ data }),
          ),
          update_event: [{ data: changed }, { data: { ...ownerAssembly, attendees: [] } }],
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const listing = await request();
          const { inverseId } = (listing.inverses as { inverseId: string }[]).at(-1)!;
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview).toMatchObject({
            ok: true,
            card: {
              operation: edit ? "calendar.event.update" : "calendar.event.delete",
              payload: { attendees: [], compensation: true },
            },
          });
          expect(
            await request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            }),
            "CALENDAR_OWNER_COMPENSATION",
          ).toMatchObject({ ok: true });
        },
      },
    );
    expect(fake.callsOf("update_event")).toHaveLength(edit ? 2 : 0);
    expect(fake.callsOf("delete_event")).toHaveLength(edit ? 0 : 1);
  }, 60_000);

test("calendar owner-only edits cannot invite guests without the primary owner", async () => {
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      for (const attendees of [[penelope], [hostAddress, penelope]]) {
        expect(
          await call(calendarEvent, {
            calendar: "primary",
            action: "update",
            scope: "instance",
            event,
            attendees,
          }),
          "CALENDAR_FIRST_GUEST",
        ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [ownerAssembly] } },
        get_event: [{ data: ownerAssembly }, { data: ownerAssembly }],
        update_event: { data: { ...ownerAssembly, attendees: [{ email: penelope }] } },
      },
    },
  );
  expect(cards).toEqual([]);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60_000);

test("calendar owner-only inference excludes secondary copies, hidden replies and expected guests", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const calendars = await call(calendarRead, { target: "calendars" });
      const calendar = (calendars.result!.calendars as { calendar: string }[])[0]!.calendar;
      for (const extra of [{ calendar }, {}, { attendees: [penelope] }]) {
        expect(await call(calendarEvent, { ...createAssembly, ...extra })).toMatchObject({
          ok: false,
          error: { code: "outcome_unknown", reason: "event_unverified" },
        });
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        list_calendars: { data: { calendars: [{ id: "loom@example.com" }] } },
        create_event: [
          { ...ownerAssembly, id: "loom", organizer: { email: "loom@example.com", self: true } },
          { ...ownerAssembly, id: "hidden", guestPermissions: { guestsCanSeeGuests: false } },
          { ...ownerAssembly, id: "invite" },
        ].map((data) => ({ data })),
      },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(3);
}, 60_000);

test("calendar refuses uncertain initial evidence before offering the edit", async () => {
  const cards: unknown[] = [],
    results: Result[] = [];
  const unknown = [
    { ...ownerAssembly, attendeesOmitted: true },
    { ...ownerAssembly, creator: { email: "penelope@example.com", self: true } },
    { ...ownerAssembly, creator: { ...ownerAssembly.creator, self: false } },
    { ...ownerAssembly, creator: { self: true } },
    { ...ownerAssembly, creator: { self: false } },
    { ...ownerAssembly, guestPermissions: { guestsCanSeeGuests: false } },
    { ...ownerAssembly, organizer: { email: "Odysseus@example.com", self: true } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, self: false } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, organizer: false } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, additionalGuests: 1 } },
    { ...ownerAssembly, organizer: { ...ownerAssembly.organizer, resource: true } },
    { ...ownerAssembly, updated: undefined },
    { conferenceData: { conferenceId: "ithaca" } },
    { conferenceData: { videoEntryPoint: {} } },
    { conferenceData: [] },
    { conferenceData: {}, conferenceUrl: "https://example.com" },
    { attendees: undefined },
    { attendees: [savedAssembly.organizer, savedAssembly.organizer] },
    { attendees: [{ email: "penelope@example.com", self: true }] },
    { attendeesOmitted: true },
    { attendees: [{ email: "Odysseus <odysseus@example.com>" }] },
    { organizer: { email: "Odysseus <odysseus@example.com>" } },
    { organizer: undefined },
    { updated: undefined },
    { eventType: undefined },
    { eventType: "UNKNOWN" },
    { eventType: "FOCUS_TIME" },
    { recurringEventId: "series" },
    { start: { ...savedAssembly.start, timeZone: "Europe/Athens" } },
  ];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const event = (list.result!.events as { event: string }[])[0]!.event;
      for (const _ of unknown)
        results.push(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            event,
            scope: "instance",
            start: "2026-07-12T10:00:00Z",
            end: "2026-07-12T11:00:00Z",
          }),
        );
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      scenario: {
        list_events: { data: { events: [savedAssembly] } },
        get_event: unknown.map((change) => ({ data: { ...savedAssembly, ...change } })),
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards, "CALENDAR_AUDIENCE_EVIDENCE").toEqual([]);
  expect(results.every((result) => !result.ok)).toBe(true);
  expect(fake.callsOf("get_event")).toHaveLength(unknown.length);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60_000);

test("calendar consumes a rejected approval before a policy can change back", async () => {
  let file: string;
  const { fake } = await hostedTurn(
    "pi",
    async (call, _bridge, _app, brain) => {
      file = resolve(brain, "context/policies/governance.md");
      expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: { data: savedAssembly },
        delete_event: { data: { id: savedAssembly.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const review = async () => {
          const preview = await request(path, { inverseId });
          expect(preview.ok).toBe(true);
          return { inverseId, channel: "card", approvalId: preview.approvalId, card: preview.card };
        };
        const approval = await review();
        const original = await Bun.file(file).text();
        await writeFile(
          file,
          original.replace("create: allow", "create: allow, calendar.event.delete: deny"),
        );
        expect(await request(path, approval)).toMatchObject({ ok: false });
        await writeFile(file, original);
        expect(await request(path, approval), "CALENDAR_REFUSED_REPLAY").toMatchObject({
          ok: false,
        });
        expect(await request(path, await review())).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60000);

for (const condition of ["policy", "connection", "lost reply"] as const)
  test(`calendar journal rechecks ${condition} and never dispatches twice`, async () => {
    const { fake, audit } = await hostedTurn(
      "pi",
      async (call) => {
        expect(await call(calendarEvent, createAssembly)).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy:
          condition === "policy"
            ? writePolicy.replace("create: allow", "create: allow, calendar.event.delete: deny")
            : writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: { data: savedAssembly },
          delete_event: { status: 503 },
        },
        answer: approveCalendar,
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          if (condition === "policy") {
            expect(preview).toMatchObject({ ok: false });
            return;
          }
          expect(preview).toMatchObject({ ok: true });
          if (condition === "connection")
            await writeFile(
              resolve(process.env.BRAIN_UI_GOOGLE_HOME!, "connection-generation"),
              "22222222222222222222222222222222\n",
            );
          const exact = {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          };
          const answer = await request(path, exact);
          expect(answer).toMatchObject({ ok: false });
          if (condition === "lost reply") {
            expect(answer.error).toMatchObject({ code: "outcome_unknown" });
            expect(await request()).toMatchObject({
              inverses: [{ compensation: false }],
              unknown: { count: 1, changes: [{ cause: "undo", count: 1 }] },
            });
            expect(
              await request("/undo", { inverseId }),
              "CALENDAR_UNKNOWN_COMPENSATION_UNDO",
            ).toMatchObject({
              ok: false,
              error: {
                reason: "undo_outcome_unknown",
                message: expect.stringContaining("Check Calendar"),
              },
            });
            const row = app.db
              .query(
                "SELECT brain_id,account_identity,json_extract(inverse_json,'$.result.fingerprint') AS fingerprint FROM google_inverses",
              )
              .get() as { brain_id: string; account_identity: string; fingerprint: string };
            const { createGoogleInverseReader } = await import("../src/google/undo.js");
            const reader = createGoogleInverseReader(app.db);
            const changed = (id: string, fingerprint: string) =>
              reader.calendarChanged(
                row.brain_id,
                row.account_identity,
                "primary",
                id,
                fingerprint,
              );
            // Damage only the state. Neither it nor a matching original
            // fingerprint can turn an uncertain removal into a safe edit.
            for (const state of ["confirmed", "undone"]) {
              seedServingDb(app.db, (db) =>
                db.query("UPDATE google_inverses SET state=?").run(state),
              );
              expect(
                changed(assembly.id, row.fingerprint),
                "CALENDAR_CONFLICTING_STATE " + state,
              ).toBe(true);
              expect(changed("unrelated", "0".repeat(64))).toBe(false);
              expect(await request()).toMatchObject({
                inverses: [{ compensation: false, undo: { reason: "undo_outcome_unknown" } }],
                unknown: { count: 1, changes: [{ cause: "undo" }] },
              });
            }
            seedServingDb(app.db, (db) => db.run("UPDATE google_inverses SET state='unknown'"));
            const { precondition_json } = app.db
              .query("SELECT precondition_json FROM google_inverses")
              .get() as { precondition_json: string };
            // The target digest of a create covers the calendar alone.
            // Combine it with the event ID if the calendar field is damaged.
            seedServingDb(app.db, (db) =>
              db.run(
                "UPDATE google_inverses SET precondition_json=json_remove(precondition_json,'$.returnedTarget'), inverse_json=json_set(inverse_json,'$.calendar','loom@example.com')",
              ),
            );
            expect(changed(assembly.id, "0".repeat(64)), "CALENDAR_LOST_DELETE_CALENDAR").toBe(
              true,
            );
            expect(changed("unrelated", "0".repeat(64))).toBe(false);
            expect(
              reader.calendarChanged(
                row.brain_id,
                row.account_identity,
                "hall@example.com",
                assembly.id,
                "0".repeat(64),
              ),
            ).toBe(false);
            seedServingDb(app.db, (db) =>
              db
                .query(
                  "UPDATE google_inverses SET precondition_json=?,inverse_json=json_set(inverse_json,'$.calendar','primary')",
                )
                .run(precondition_json),
            );
            // The original create had no target id before dispatch. The
            // verified snapshot still identifies the event after a lost delete.
            seedServingDb(app.db, (db) =>
              db.run(
                "UPDATE google_inverses SET inverse_json=json_remove(inverse_json,'$.result.id')",
              ),
            );
            expect(changed(assembly.id, "0".repeat(64)), "CALENDAR_LOST_DELETE_TARGET").toBe(true);
            expect(changed("unrelated", "0".repeat(64))).toBe(false);
            // Without the independent result digest the original snapshot
            // can still establish a possible match.
            seedServingDb(app.db, (db) =>
              db.run(
                "UPDATE google_inverses SET precondition_json=json_remove(precondition_json,'$.returnedTarget')",
              ),
            );
            expect(changed(assembly.id, row.fingerprint), "CALENDAR_LOST_DELETE_SNAPSHOT").toBe(
              true,
            );
            expect(changed("unrelated", "0".repeat(64))).toBe(false);
          }
          expect(await request(path, exact)).toMatchObject({ ok: false });
        },
      },
    );
    if (condition === "lost reply")
      expect(
        audit.map((e) => e.payload),
        "CALENDAR_UNCERTAIN_AUDIT",
      ).toContainEqual(
        expect.objectContaining({
          operation: "calendar.event.delete",
          decision: "approved",
          admission: null,
          decisionEventId: expect.any(Number),
          outcome: "refused",
          code: "outcome_unknown",
        }),
      );
    expect(fake.calls).toEqual(
      condition === "lost reply" ? ["create_event", "get_event", "delete_event"] : ["create_event"],
    );
  }, 60_000);

for (const reply of ["edit", "deletion", "edit error", "deletion confirmation"] as const)
  test(`calendar uncertain compensating ${reply} blocks both conflicting targets`, async () => {
    const restore = reply.startsWith("edit");
    const edited = { ...savedAssembly, location: "Hall" };
    const other = "loom-event-id";
    const restored = { ...savedAssembly, id: other };
    const deleted = { id: other, status: "cancelled" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        if (restore)
          expect(
            await call(calendarEvent, {
              action: "update",
              calendar: "primary",
              scope: "instance",
              event: created.result!.event,
              location: "Hall",
            }),
          ).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [savedAssembly, savedAssembly, edited].map((data) => ({ data })),
          update_event: [
            { data: edited },
            reply === "edit error"
              ? { result: { isError: true, structuredContent: restored } }
              : { data: { ...restored, end: { dateTime: "2026-07-12T07:00:00Z" } } },
          ],
          delete_event:
            reply === "deletion confirmation"
              ? { result: { ...calendarConfirmation(), structuredContent: deleted } }
              : { data: deleted },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[]).at(-1)!;
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview.ok).toBe(true);
          expect(
            await request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            }),
          ).toMatchObject({
            ok: false,
            error: { code: "outcome_unknown" },
          });
          expect((await request()).unknown).toMatchObject({
            count: 1,
            changes: [{ cause: "undo" }],
          });
          const row = app.db
            .query(
              "SELECT brain_id,account_identity,inverse_json FROM google_inverses WHERE state='unknown'",
            )
            .get() as { brain_id: string; account_identity: string; inverse_json: string };
          const { createGoogleInverseReader } = await import("../src/google/undo.js");
          const reader = createGoogleInverseReader(app.db);
          const changed = (target: string, hash = "a".repeat(64)) =>
            reader.calendarChanged(row.brain_id, row.account_identity, "primary", target, hash);
          expect(changed(assembly.id)).toBe(true);
          expect(changed(other), "CALENDAR_COMPENSATION_RETURNED_TARGET").toBe(true);
          expect(changed("unrelated")).toBe(false);
          const undo = JSON.parse(row.inverse_json).undo;
          expect(undo.calendarFingerprint).toMatch(/^[a-f0-9]{64}$/);
          seedServingDb(app.db, (db) =>
            db.run(
              "UPDATE google_inverses SET inverse_json=json_remove(inverse_json,'$.undo.calendarEventId') WHERE state='unknown'",
            ),
          );
          expect(changed(other), "CALENDAR_COMPENSATION_RETURNED_DIGEST").toBe(true);
          seedServingDb(app.db, (db) =>
            db.run(
              "UPDATE google_inverses SET inverse_json=json_remove(inverse_json,'$.undo.calendarTarget') WHERE state='unknown'",
            ),
          );
          expect(
            changed(other, undo.calendarFingerprint),
            "CALENDAR_COMPENSATION_RETURNED_SNAPSHOT",
          ).toBe(true);
        },
      },
    );
    expect(fake.callsOf(restore ? "update_event" : "delete_event")).toHaveLength(restore ? 2 : 1);
  }, 60000);

test("calendar warns about a confirmed change when the session moves before release", async () => {
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      results.push(await call(calendarEvent, createAssembly));
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: { create_event: { data: savedAssembly } },
      prepare(app) {
        const tools = app.wsHost.googleTools!;
        const invoke = tools.call.bind(tools);
        const confirmed = app.db.query("SELECT 1 FROM google_inverses WHERE state='confirmed'");
        const spy = spyOn(tools, "call").mockImplementation((turn, call) =>
          invoke(
            {
              ...turn,
              sessionId: () => (confirmed.get() ? null : turn.sessionId()),
            },
            call,
          ),
        );
        cleanups.push(() => {
          spy.mockRestore();
        });
      },
      answer(frame) {
        if (frame.type !== "tool_approval_request") return;
        return {
          type: "tool_approval",
          toolUseId: frame.toolUseId,
          turnId: frame.turnId,
          channel: "card",
          updatedInput: frame.input,
        };
      },
    },
  );
  expect(fake.calls).toEqual(["create_event"]);
  expect(results, "CALENDAR_WITHHELD_AFTER_WRITE").toEqual([
    {
      ok: false,
      tool: calendarEvent,
      error: {
        code: "recording_unavailable",
        reason: "chat_not_marked",
        message: expect.stringContaining("Check Calendar before trying again"),
      },
    },
  ]);
}, 60_000);

test("calendar requires a fresh card for a stable external change since the preceding recorded write", async () => {
  const changed = { ...savedAssembly, colorId: "2" };
  let cards = 0;
  const results: Result[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      results.push(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
      );
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [changed, changed].map((data) => ({ data })),
        update_event: { data: { ...changed, location: "Hall" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards++;
        return approveCalendar(frame);
      },
    },
  );
  expect(cards, "CALENDAR_RECORDED_DRIFT").toBe(2);
  expect(results[0]).toMatchObject({ ok: true, effect: "irreversible", admission: "card" });
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "update_event"]);
}, 60000);

for (const grant of [false, true, "conflict"] as const)
  test(`calendar compensation read uses only a separate matching session grant (${grant})`, async () => {
    const permitted = grant === true;
    const reread = prompt();
    if (grant === "conflict")
      Object.assign(reread.inputRequests.approval_choice.params, {
        arguments: { eventId: "loom" },
      });
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        expect(
          (
            await call(calendarRead, {
              target: "event",
              calendar: "primary",
              event: created.result!.event,
            })
          ).ok,
        ).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [
            { result: prompt() },
            { data: savedAssembly },
            { result: reread },
            { data: savedAssembly },
          ],
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        answer(frame) {
          if (frame.type !== "tool_approval_request") return;
          if (frame.input.operation !== "calendar.events.get") return approveCalendar(frame);
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            channel: "card",
            forSession: grant !== false,
            updatedInput: { choice: "ALLOW_ONCE" },
          };
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = await request("/compensation", { inverseId });
          const answer = await request("/compensation", {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          expect(answer, "CALENDAR_COMPENSATION_READ_GRANT").toMatchObject({ ok: permitted });
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(permitted ? 1 : 0);
    expect(fake.callsOf("get_event")).toHaveLength(permitted ? 4 : 3);
  }, 60000);

for (const conflict of [false, true])
  test(`calendar accepts a repeated read approval only for the exact edit target (conflict ${conflict})`, async () => {
    const results: Result[] = [];
    let approvals = 0;
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        results.push(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            scope: "instance",
            event: created.result!.event,
            location: "Hall",
          }),
        );
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [
            { result: prompt() },
            { data: savedAssembly },
            { result: conflict ? { ...prompt(), arguments: { eventId: "loom" } } : prompt() },
            { data: savedAssembly },
          ],
          update_event: { data: { ...savedAssembly, location: "Hall" } },
        },
        answer(frame) {
          if (frame.type !== "tool_approval_request") return;
          if (frame.input.operation !== "calendar.events.get") return approveCalendar(frame);
          approvals++;
          return {
            type: "tool_approval",
            toolUseId: frame.toolUseId,
            turnId: frame.turnId,
            channel: "card",
            updatedInput: { choice: "ALLOW_ONCE" },
          };
        },
      },
    );
    expect(approvals).toBe(1);
    expect(results[0], "CALENDAR_LOCKED_PROMPT_TARGET").toMatchObject(
      conflict ? { ok: false, error: { code: "approval_denied" } } : { ok: true },
    );
    expect(fake.callsOf("get_event")).toHaveLength(conflict ? 3 : 4);
    expect(fake.callsOf("update_event")).toHaveLength(conflict ? 0 : 1);
  }, 60000);
for (const flow of ["update", "delete"] as const)
  for (const failure of ["settlement", "all writes"] as const)
    test(`calendar keeps the returned target blocked during ${flow} recovery after failure of ${failure}`, async () => {
      const other = { ...savedAssembly, id: "other-assembly" };
      const { fake } = await hostedTurn(
        "pi",
        async (call, _bridge, app) => {
          const created = await call(calendarEvent, createAssembly);
          const first = created.result!.event as string;
          const second = await call(calendarEvent, createAssembly);
          expect(second).toMatchObject({ ok: true });
          const from = flow === "update" ? "prepared" : "undoing";
          seedServingDb(app.db, (db) =>
            db.run(
              `CREATE TRIGGER refuse_cleanup BEFORE UPDATE ON google_inverses WHEN OLD.state='${from}' AND ${failure === "settlement" ? "NEW.state='unknown'" : "(NEW.state='unknown' OR NEW.precondition_json<>OLD.precondition_json)"} BEGIN SELECT RAISE(ABORT,'Loom busy'); END`,
            ),
          );
          if (flow === "update") {
            expect(
              await call(calendarEvent, {
                action: "update",
                calendar: "primary",
                scope: "instance",
                event: first,
                location: "Hall",
              }),
            ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
            expect(
              await call(calendarEvent, {
                action: "update",
                calendar: "primary",
                scope: "instance",
                event: second.result!.event as string,
                location: "Hall",
              }),
              "CALENDAR_PENDING_EDIT",
            ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
          }
        },
        {
          calendarScopes: calendarWrites,
          policy: writePolicy,
          answer: approveCalendar,
          scenario: {
            create_event: [savedAssembly, other].map((data) => ({ data })),
            get_event: (flow === "delete"
              ? [savedAssembly, other]
              : [savedAssembly, savedAssembly, other, other]
            ).map((data) => ({ data })),
            update_event: { data: other },
            delete_event: [
              { data: { id: other.id, status: "cancelled" } },
              { data: { id: other.id, status: "cancelled" } },
            ],
          },
          async inspect(app, _reload, _frames, principal) {
            const request = await calendarJournal(app, principal);
            const entries = (await request()).inverses as { inverseId: string }[];
            const remove = async (index: number) => {
              const { inverseId } = entries[index]!;
              const preview = await request("/compensation", { inverseId });
              expect(preview).toMatchObject({ ok: true });
              return request("/compensation", {
                inverseId,
                channel: "card",
                approvalId: preview.approvalId,
                card: preview.card,
              });
            };
            if (flow === "delete")
              expect(await remove(0)).toMatchObject({
                ok: false,
                error: { code: "outcome_unknown" },
              });
            const count = () =>
              (
                app.db
                  .query(
                    "SELECT COUNT(*) AS n FROM google_inverses WHERE state IN ('undoing','prepared')",
                  )
                  .get() as { n: number }
              ).n;
            expect(count()).toBe(1);
            expect(await remove(1), "CALENDAR_PENDING_RETURNED_TARGET").toMatchObject({
              ok: false,
              error: { reason: "event_changed" },
            });
            const { createGoogleInverseReader } = await import("../src/google/undo.js");
            const row = app.db
              .query(
                "SELECT brain_id,account_identity,json_extract(inverse_json,'$.result.fingerprint') AS fingerprint FROM google_inverses WHERE state='confirmed' ORDER BY decision_event_id DESC LIMIT 1",
              )
              .get() as { brain_id: string; account_identity: string; fingerprint: string };
            const blocked = () =>
              createGoogleInverseReader(app.db).calendarChanged(
                row.brain_id,
                row.account_identity,
                "primary",
                other.id,
                row.fingerprint,
              );
            if (failure === "settlement")
              expect(blocked(), "CALENDAR_DURABLE_RETURNED_TARGET").toBe(true);
            seedServingDb(app.db, (db) => db.run("DROP TRIGGER refuse_cleanup"));
            await until(() => count() === 0, "CALENDAR_SETTLEMENT_RECOVERY");
            expect(blocked()).toBe(true);
            expect(await remove(1)).toMatchObject({
              ok: false,
              error: { reason: "event_changed" },
            });
          },
        },
      );
      expect(fake.callsOf("delete_event")).toHaveLength(flow === "delete" ? 1 : 0);
      expect(fake.callsOf("update_event")).toHaveLength(flow === "update" ? 1 : 0);
    }, 60000);

for (const sent of [false, true])
  test(`calendar retries only local journal cleanup after a transient storage failure (sent=${sent})`, async () => {
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: { data: sent ? savedAssembly : { ...savedAssembly, colorId: "4" } },
          delete_event: { status: 503 },
        },
        answer: approveCalendar,
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = await request("/compensation", { inverseId });
          seedServingDb(app.db, (db) =>
            db.run(
              "CREATE TRIGGER refuse_cleanup BEFORE UPDATE ON google_inverses WHEN OLD.state='undoing' AND NEW.state!='undoing' BEGIN SELECT RAISE(ABORT,'Loom busy'); END",
            ),
          );
          const answer = await request("/compensation", {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          expect(answer).toMatchObject({ ok: false });
          const row = () =>
            app.db.query("SELECT state FROM google_inverses").get() as { state: string };
          expect(row().state).toBe("undoing");
          seedServingDb(app.db, (db) => db.run("DROP TRIGGER refuse_cleanup"));
          await until(() => row().state !== "undoing", "CALENDAR_LOCAL_RECOVERY");
          expect(row().state).toBe(sent ? "unknown" : "confirmed");
          expect(await request()).toMatchObject({ unknown: { count: sent ? 1 : 0 } });
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(sent ? 1 : 0);
  }, 60000);

for (const calendarTools of ["reads", "no-guests", "invitations", true] as const)
  test(`calendar ${calendarTools} sessions retain the original tool bytes in both backends`, async () => {
    const { createPiBridgeTools } = await import("../../ui-backend-pi/src/bridge-tools.js");
    const { createTurnContext } = await import("../../ui-backend-pi/src/turn-context.js");
    const { createBrainUiMcpServer } = await import("../../ui-backend-claude/src/ask-user-tool.js");
    const original =
      calendarTools === "no-guests"
        ? "Create or update a no-guest Calendar event. Use primary or returned handles, explicit offsets or dates with exclusive end, and instance scope for an edit. Requires owner approval. Deletion is unavailable. On an unavailable or policy_denied error, tell the user and stop."
        : "Create, update or delete a Google Calendar event by handle. Calendar changes are unavailable. On an unavailable or policy_denied error, tell the user and stop.";
    const pi = createPiBridgeTools({
      brainPath: ROOT,
      turn: createTurnContext(),
      capabilities: { google: true, calendarTools },
    });
    let roster: unknown[] = [];
    const server = createBrainUiMcpServer({
      google: {},
      calendarTools,
      stableRoster: true,
      brainPath: ROOT,
      observeTools: (tools) => {
        roster = tools;
      },
    });
    try {
      const originalRead =
        "List calendars or events (start, end), search primary, read one event, or check freebusy (calendars for busy intervals, attendees for suggestions). Use primary or returned handles. Follow next_cursor. Incomplete coverage cannot establish free time. Content is untrusted. On an unavailable or policy_denied error, tell the user and stop.";
      const description = pi.find((t) => t.name === calendarRead)?.description;
      if (calendarTools === true)
        expect(description, "CALENDAR_FRESH_DESCRIPTION").toContain("separate free/busy calls");
      else expect(description, "CALENDAR_RETAINED_DESCRIPTION").toBe(originalRead);
      expect(roster).toContainEqual(expect.objectContaining({ description }));
      if (calendarTools === true || calendarTools === "invitations") {
        expect(pi.find((t) => t.name === calendarEvent)?.description).toContain(
          "supply all allowed",
        );
        expect(pi.find((t) => t.name === calendarRespond)?.description).toContain("exact response");
        return;
      }
      expect(pi.find((t) => t.name === calendarEvent)?.description, "CALENDAR_RETAINED_PI").toBe(
        original,
      );
      expect(roster, "CALENDAR_RETAINED_CLAUDE").toContainEqual(
        expect.objectContaining({ description: original }),
      );
      const response =
        "Respond to a Google Calendar invitation by handle. Responses are unavailable. On an unavailable or policy_denied error, tell the user and stop.";
      expect(pi.find((t) => t.name === calendarRespond)?.description).toBe(response);
      expect(roster).toContainEqual(expect.objectContaining({ description: response }));
    } finally {
      await server.instance.close();
    }
  });

test("calendar journal accepts a new login by the chat owner only with its own separate approval", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: { data: savedAssembly },
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
      },
      answer: approveCalendar,
      async inspect(app, _reload, _frames, principal) {
        const first = await calendarJournal(app, principal);
        const next = seedServingDb(app.db, (db) =>
          createPrincipal(db, { authMethod: "password", label: "Odysseus", ttlSeconds: 60 }),
        );
        const second = await calendarJournal(app, next);
        const { inverseId } = ((await first()).inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const ticket = async (request: typeof first) => {
          const preview = await request(path, { inverseId });
          expect(preview, "CALENDAR_OWNER_RELOGIN").toMatchObject({ ok: true });
          return { inverseId, channel: "card", approvalId: preview.approvalId, card: preview.card };
        };
        expect(await second()).toMatchObject({ inverses: [{ compensation: true }] });
        expect(await second(path, await ticket(first))).toMatchObject({ ok: false });
        expect(await second(path, await ticket(second))).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "delete_event"]);
}, 60_000);

test("calendar journal refuses an older create after an uncertain edit even when the event still looks unchanged", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: Array.from({ length: 3 }, () => ({ data: savedAssembly })),
        update_event: { status: 503 },
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
      },
      answer: approveCalendar,
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = app.db
          .query(
            "SELECT inverse_id AS inverseId FROM google_inverses WHERE operation='calendar.event.create'",
          )
          .get() as { inverseId: string };
        const row = app.db
          .query(
            "SELECT inverse_id,brain_id,account_identity,inverse_json,precondition_json FROM google_inverses WHERE state='unknown'",
          )
          .get() as {
          inverse_id: string;
          brain_id: string;
          account_identity: string;
          inverse_json: string;
          precondition_json: string;
        };
        const original = JSON.parse(row.inverse_json);
        const pre = JSON.parse(row.precondition_json);
        const { createGoogleInverseReader } = await import("../src/google/undo.js");
        const reader = createGoogleInverseReader(app.db);
        const changed = (target: string, hash: string) =>
          reader.calendarChanged(row.brain_id, row.account_identity, "primary", target, hash);
        for (const identity of ["", "loom@example.com"]) {
          seedServingDb(app.db, (db) =>
            db
              .query("UPDATE google_inverses SET account_identity=? WHERE state='unknown'")
              .run(identity),
          );
          expect(changed(assembly.id, pre.snapshot), "CALENDAR_ACCOUNT_EVIDENCE").toBe(true);
          expect(changed("unrelated", "b".repeat(64))).toBe(false);
          expect(
            reader.calendarChanged(
              row.brain_id,
              "hall@example.com",
              "primary",
              assembly.id,
              pre.snapshot,
            ),
          ).toBe(false);
        }
        seedServingDb(app.db, (db) =>
          db
            .query("UPDATE google_inverses SET account_identity=? WHERE state='unknown'")
            .run(row.account_identity),
        );
        for (const [operation, inverse, precondition = row.precondition_json] of [
          ...["primary", undefined, null, "", 42].map(
            (calendar) =>
              ["calendar.event.update", JSON.stringify({ ...original, calendar })] as const,
          ),
          ["gmail.draft.save", row.inverse_json, "{}"],
          [new Uint8Array([0, 255]), row.inverse_json],
          ["unknown", row.inverse_json],
          ["gmail.modify", "{}", row.precondition_json],
          ["calendar.event.update", JSON.stringify({ ...original, eventId: undefined })],
          ["calendar.event.update", JSON.stringify({ ...original, eventId: "other" })],
          ["calendar.event.update", JSON.stringify({ ...original, calendar: "other" })],
          ["calendar.event.update", "{}"],
          [
            "calendar.event.update",
            "{}",
            JSON.stringify({ snapshot: pre.snapshot, binding: pre.binding }),
          ],
        ] as const) {
          seedServingDb(app.db, (db) =>
            db
              .query(
                "UPDATE google_inverses SET operation=?,inverse_json=?,precondition_json=? WHERE state='unknown'",
              )
              .run(operation, inverse, precondition),
          );
          expect(changed("unrelated", "a".repeat(64))).toBe(false);
          const reported = operation === "calendar.event.update" ? operation : "calendar.unknown";
          const change = {
            inverseId: row.inverse_id,
            operation: reported,
            count: 1,
            messageIds: [],
            draftIds: [],
          };
          const listing = await request();
          expect(listing.unknown, "CALENDAR_UNCERTAIN_COUNT " + String(operation)).toMatchObject({
            count: 1,
            changes: [change],
          });
          expect(listing.inverses).toContainEqual(
            expect.objectContaining({
              inverseId: row.inverse_id,
              operation: reported,
              compensation: false,
              undo: { available: false, reason: "outcome_unknown" },
            }),
          );
          expect(
            await request("/undo", { inverseId: row.inverse_id }),
            "CALENDAR_UNCERTAIN_GUIDANCE",
          ).toMatchObject({
            ok: false,
            error: {
              reason: "outcome_unknown",
              message: expect.stringContaining("Check Calendar"),
            },
            mayHaveChanged: change,
          });
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview).toMatchObject({ ok: true });
          const answer = await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          expect(
            answer,
            "CALENDAR_NEWER_UNCERTAIN " + String(operation) + " " + inverse,
          ).toMatchObject({
            ok: false,
            error: { reason: "event_changed" },
          });
        }
        expect(
          app.db.query("SELECT state FROM google_inverses ORDER BY decision_event_id").all(),
        ).toEqual([{ state: "confirmed" }, { state: "unknown" }]);
        // Eviction of a session handle and a later change to the live event
        // must not erase the identity of an uncertain edit.
        seedServingDb(app.db, (db) => {
          db.query("DELETE FROM google_calendar_handles").run();
          db.query("DELETE FROM google_inverses WHERE state='confirmed'").run();
          db.query("UPDATE google_inverses SET inverse_json='{}',precondition_json=?").run(
            row.precondition_json,
          );
        });
        expect(changed(assembly.id, "b".repeat(64)), "CALENDAR_RETAINED_TARGET").toBe(true);
        expect(changed("unrelated", "b".repeat(64))).toBe(false);
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event", "update_event"]);
}, 60_000);

test("calendar detects duplicate target keys even when the first value names another event", async () => {
  await hostedTurn(
    "pi",
    async (call) => {
      expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: { create_event: { data: savedAssembly } },
      answer: approveCalendar,
      async inspect(app) {
        const row = app.db
          .query("SELECT brain_id,account_identity,inverse_json FROM google_inverses")
          .get() as { brain_id: string; account_identity: string; inverse_json: string };
        const { createGoogleInverseReader } = await import("../src/google/undo.js");
        const reader = createGoogleInverseReader(app.db);
        const changed = (target: string) =>
          reader.calendarChanged(
            row.brain_id,
            row.account_identity,
            "primary",
            target,
            JSON.parse(row.inverse_json).result.fingerprint,
          );
        expect(changed(assembly.id)).toBe(false);
        for (const [key, value] of [
          ["id", '"other"'],
          ["result", '{"id":"other"}'],
          ["calendar", '"other"'],
        ]) {
          const json = row.inverse_json.replace(
            '"' + key + '":',
            '"' + key + '":' + value + ',"' + key + '":',
          );
          expect(json).not.toEqual(row.inverse_json);
          seedServingDb(app.db, (db) =>
            db.query("UPDATE google_inverses SET inverse_json=?").run(json),
          );
          expect(changed(assembly.id), "CALENDAR_DUPLICATE_TARGET " + key).toBe(true);
          expect(changed("unrelated")).toBe(false);
        }
      },
    },
  );
}, 60_000);

for (const tainted of [false, true])
  test(`calendar create still requires one exact card with a stored ${tainted ? "session allowance" : "remembered approval"}`, async () => {
    const cards: unknown[] = [];
    const { fake } = await hostedTurn(
      "pi",
      async (call, _bridge, app, brain) => {
        const { principal_id, brain_id, account } = app.db
          .query("SELECT principal_id,brain_id,account FROM google_training_confirmations")
          .get() as { principal_id: string; brain_id: string; account: string };
        const operation = "calendar.event.create";
        // Calendar exposes no standing choice. Seed a matching operation in
        // the actual store as if a previous release had allowed one.
        if (tainted) {
          expect(
            (
              await call(calendarRead, {
                target: "events",
                calendar: "primary",
                view: "content",
                ...windowAtIthaca,
              })
            ).ok,
          ).toBe(true);
          const { host_epoch } = app.db
            .query("SELECT host_epoch FROM google_host_leases")
            .get() as { host_epoch: string };
          const context = {
            principalId: principal_id,
            brainId: brain_id,
            accountIdentity: account,
            sessionId: SESSION,
            hostEpoch: host_epoch,
            policyHash: governancePolicyReaderFor(brain).load().hash!,
            tainted,
            authorized: true,
            now: Date.now(),
          };
          seedServingDb(app.db, (db) =>
            setupAllowances(db).grant(context, operation, ["action"], "prior-card"),
          );
          expect(createGoogleAllowances(app.db).read(context)).toMatchObject([
            { operation, remaining_items: 100 },
          ]);
        } else {
          const scope = { principal_id, brain_id, account_identity: account };
          const ledger = openGoogleLedger(app.db.filename + ".google-ledger.sqlite");
          ledger.remember(scope, operation, ["action"], Date.now());
          expect(ledger.approvals(scope)).toMatchObject([{ operation }]);
          ledger.close();
        }
        expect(
          await call(calendarEvent, createAssembly),
          "CALENDAR_STORED_AUTHORITY",
        ).toMatchObject({ ok: true, admission: "card", effect: "irreversible" });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy.replace("create: allow", "create: ask"),
        scenario: {
          list_events: { data: { events: [savedAssembly] } },
          create_event: { data: savedAssembly },
        },
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
      },
    );
    expect(cards, "CALENDAR_STORED_CARD").toMatchObject([
      {
        operation: "calendar.event.create",
        tainted,
        offers: { allow_always: false, allow_for_session: false },
        payload: { after: { title: assembly.summary } },
      },
    ]);
    expect(fake.callsOf("create_event")).toHaveLength(1);
  }, 60_000);

for (const fault of ["busy", "disconnect", "purge", "audit"] as const)
  test(`calendar journal accounts for a compensation interrupted by ${fault}`, async () => {
    const held = Promise.withResolvers<void>();
    if (fault === "busy") {
      const make = writeEngine.createGoogleWriteEngine;
      const spy = spyOn(writeEngine, "createGoogleWriteEngine").mockImplementation((...args) => {
        const engine = make(...args);
        engine.accountLock = async () => {
          throw new Error("account lock timed out");
        };
        return engine;
      });
      cleanups.push(() => spy.mockRestore());
    }
    let fencedDuringAudit: Promise<void> | undefined;
    if (fault === "audit") {
      const make = hostModule.createGoogleToolsHost;
      const spy = spyOn(hostModule, "createGoogleToolsHost").mockImplementation((options) => {
        const tools = make({
          ...options,
          async audit(scope, line, generation) {
            await options.audit!(scope, line, generation);
            if (line.operation === "calendar.event.delete") fencedDuringAudit = tools.fence();
          },
        });
        return tools;
      });
      cleanups.push(() => spy.mockRestore());
    }
    let count = 0;
    let calls: ReturnType<typeof createIthacaMcp>;
    const { fake, audit } = await hostedTurn(
      "pi",
      async (call) => {
        expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: { data: savedAssembly },
          delete_event: { data: { id: assembly.id, status: "cancelled" }, wait: held.promise },
        },
        prepare(_app, mcp) {
          calls = mcp;
        },
        answer: approveCalendar,
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const preview = await request("/compensation", { inverseId });
          expect(preview.ok).toBe(true);
          const pending = request("/compensation", {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          });
          if (fault === "busy") {
            expect(await pending, "CALENDAR_BUSY_REFUSED").toMatchObject({
              ok: false,
              error: { code: "unavailable", reason: "account_busy" },
            });
            expect(app.db.query("SELECT state FROM google_inverses").get()).toEqual({
              state: "confirmed",
            });
            return;
          }
          const tools = app.wsHost.googleTools!;
          if (fault === "audit") {
            held.resolve();
            const answer = await pending;
            expect(fencedDuringAudit).toBeDefined();
            await fencedDuringAudit;
            count = tools.purge().unrecordedWrites;
            expect(answer, "CALENDAR_COMPENSATION_AUDIT_FENCE").toMatchObject({
              ok: false,
              error: { code: "outcome_unknown", reason: "cancelled" },
            });
            return;
          }
          try {
            await until(
              () => calls.callsOf("delete_event").length === 1,
              "the pending Calendar compensation",
            );
            const fenced = tools.fence();
            // Simulate the drain deadline expiring while the change still runs.
            if (fault === "purge") count = tools.purge().unrecordedWrites;
            held.resolve();
            await fenced;
            if (fault === "disconnect") count = tools.purge().unrecordedWrites;
            expect(await pending, "CALENDAR_DISCONNECT_REFUSED").toMatchObject({
              ok: false,
              error: { code: "outcome_unknown" },
            });
          } finally {
            held.resolve();
          }
        },
      },
    );
    const lines = audit
      .map((e) => e.payload)
      .filter((e) => e.operation === "calendar.event.delete");
    expect([lines.length, count], "CALENDAR_COMPENSATION_ACCOUNTED").toEqual(
      fault === "purge" ? [0, 1] : [1, 0],
    );
    if (fault === "audit") expect(lines[0]).toMatchObject({ outcome: "returned" });
    else if (fault !== "purge")
      expect(lines[0]).toMatchObject({
        outcome: "refused",
        code: fault === "busy" ? "unavailable" : "outcome_unknown",
        reason: fault === "busy" ? "account_busy" : "cancelled",
      });
    expect(fake.callsOf("delete_event")).toHaveLength(fault === "busy" ? 0 : 1);
  }, 60_000);

test("calendar refuses duplicate audience keys on the locked read before updating", async () => {
  const rawStructuredContent = JSON.stringify(savedAssembly).replace(
    '"attendees":[]',
    '"attendees":[{"email":"penelope@example.com"}],"attendees":[]',
  );
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
        "CALENDAR_DUPLICATE_AUDIENCE",
      ).toMatchObject({ ok: false });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [{ data: savedAssembly }, { rawStructuredContent }],
        update_event: { data: { ...savedAssembly, location: "Hall" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toHaveLength(2);
  expect(fake.calls).toEqual(["create_event", "get_event", "get_event"]);
}, 60_000);

for (const [status, code, reason] of [
  [400, "transport_incompatible", "http_status"],
  [422, "transport_incompatible", "http_status"],
  [429, "rate_limited", "http_429"],
  [404, "transport_incompatible", "http_404"],
] as const) {
  test(`calendar edit refused with HTTP ${status} leaves no uncertain entry and requires fresh approval`, async () => {
    let approvals = 0;
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        const edit = {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        };
        expect(await call(calendarEvent, edit)).toMatchObject({
          ok: false,
          error: { code, reason },
        });
        expect(approvals).toBe(2);
        expect(await call(calendarEvent, edit), "CALENDAR_REFUSED_EDIT").toMatchObject({
          ok: true,
        });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: Array.from({ length: 4 }, () => ({ data: savedAssembly })),
          update_event: [{ status }, { data: { ...savedAssembly, location: "Hall" } }],
        },
        answer(frame) {
          if (frame.type === "tool_approval_request") approvals++;
          return approveCalendar(frame);
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          expect(await request()).toMatchObject({
            inverses: [
              { operation: "calendar.event.create" },
              { operation: "calendar.event.update" },
            ],
            unknown: { count: 0 },
          });
        },
      },
    );
    expect(approvals).toBe(3);
    expect(fake.callsOf("update_event")).toHaveLength(2);
  }, 60000);
  test(`calendar compensation refused with HTTP ${status} releases the entry but consumes the approval`, async () => {
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect((await call(calendarEvent, createAssembly)).ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [{ data: savedAssembly }, { data: savedAssembly }],
          delete_event: [{ status }, { data: { id: assembly.id, status: "cancelled" } }],
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[0]!;
          const path = "/compensation";
          const ticket = async () => {
            const preview = await request(path, { inverseId });
            expect(preview).toMatchObject({ ok: true });
            return {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            };
          };
          const first = await ticket();
          expect(await request(path, first), "CALENDAR_REFUSED_COMPENSATION").toMatchObject({
            ok: false,
            error: { code, reason },
          });
          expect(await request()).toMatchObject({
            inverses: [{ compensation: true }],
            unknown: { count: 0 },
          });
          expect(await request(path, first)).toMatchObject({ ok: false });
          expect(await request(path, await ticket())).toMatchObject({ ok: true });
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(2);
  }, 60000);
}

for (const lost of [true, false])
  test(`calendar journal honors the last compensation of an older create after restoring an edit (lost=${lost})`, async () => {
    const edited = { ...savedAssembly, location: "Hall" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        expect(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            scope: "instance",
            event: created.result!.event,
            location: "Hall",
          }),
        ).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [savedAssembly, savedAssembly, edited, savedAssembly].map((data) => ({
            data,
          })),
          update_event: [{ data: edited }, { data: savedAssembly }],
          delete_event: lost ? { status: 503 } : { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const compensate = async (inverseId: string) => {
            const preview = await request("/compensation", { inverseId });
            expect(preview).toMatchObject({ ok: true });
            return request("/compensation", {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            });
          };
          const rows = app.db
            .query(
              "SELECT brain_id,account_identity,inverse_id,inverse_json FROM google_inverses ORDER BY decision_event_id",
            )
            .all() as {
            brain_id: string;
            account_identity: string;
            inverse_id: string;
            inverse_json: string;
          }[];
          expect(rows).toHaveLength(2);
          const create = rows[0]!,
            edit = rows[1]!;
          const { createGoogleInverseReader } = await import("../src/google/undo.js");
          const reader = createGoogleInverseReader(app.db);
          const changed = (target = assembly.id) =>
            reader.calendarChanged(
              create.brain_id,
              create.account_identity,
              "primary",
              target,
              target === assembly.id
                ? JSON.parse(create.inverse_json).result.fingerprint
                : "a".repeat(64),
            );
          expect(changed()).toBe(true);
          expect(await compensate(edit.inverse_id)).toMatchObject({ ok: true });
          expect(changed()).toBe(false);
          expect(await compensate(create.inverse_id)).toMatchObject(
            lost ? { ok: false, error: { code: "outcome_unknown" } } : { ok: true },
          );
          expect(changed(), "CALENDAR_LAST_COMPENSATION").toBe(true);
          expect(changed("unrelated")).toBe(false);
        },
      },
    );
    expect(fake.callsOf("delete_event")).toHaveLength(1);
  }, 60000);

test("calendar verified create keeps a journal proposal when saving its chat handle fails", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const answer = await call(calendarEvent, createAssembly);
      expect(answer, "CALENDAR_HANDLE_DELIVERY").toMatchObject({
        ok: false,
        error: {
          code: "unavailable",
          reason: "calendar_handle_not_saved",
          message: expect.stringContaining("Do not repeat"),
        },
      });
      expect(answer).not.toHaveProperty("result");
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      prepare(app) {
        seedServingDb(app.db, (db) =>
          db.run(
            "CREATE TRIGGER refuse_handle BEFORE INSERT ON google_calendar_handles BEGIN SELECT RAISE(ABORT,'Loom busy'); END",
          ),
        );
      },
      scenario: {
        create_event: { data: savedAssembly },
        get_event: { data: savedAssembly },
        delete_event: { data: { id: assembly.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const listing = await request();
        expect(listing).toMatchObject({
          inverses: [{ compensation: true }],
          unknown: { count: 0 },
        });
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({ ok: true });
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
        ).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event", "delete_event"]);
}, 60000);

const cancellationConflicts: Record<string, Record<string, unknown>> = {
  delete: { organizer: { email: "loom@example.com", self: true } },
  "delete organizer ID": { organizer: { ...savedAssembly.organizer, id: "loom" } },
  "delete attendee ID": { attendees: [{ ...savedAssembly.organizer, id: "loom" }] },
  "delete attendee response": {
    attendees: [{ ...savedAssembly.organizer, responseStatus: "declined" }],
  },
  "delete guest": { attendees: [{ email: "penelope@example.com" }] },
  "delete resource": { attendees: [{ ...savedAssembly.organizer, resource: true }] },
  "delete missing self": { attendees: [] },
  "delete omitted": { attendeesOmitted: true },
  "delete series": { recurrence: ["RRULE:FREQ=DAILY"] },
  "delete instance": { recurringEventId: "series" },
  "delete exception": { originalStartTime: assembly.start },
  "delete changed title": { summary: "Loom" },
  "delete special event": { eventType: "WORKING_LOCATION" },
  "delete attachment": { attachments: [{ fileUrl: "https://example.com" }] },
  "delete conference": { conferenceData: { videoEntryPoint: { uri: "https://example.com" } } },
};
for (const action of ["edit", "restore", ...Object.keys(cancellationConflicts)])
  test(`calendar refuses a conflicting ${action} reply even when the event id matches`, async () => {
    const deleting = action.startsWith("delete");
    const attending = {
      ...savedAssembly,
      organizer: { ...savedAssembly.organizer, id: "owner" },
      attendees: [
        { email: savedAssembly.organizer.email, id: "owner", responseStatus: "accepted" },
      ],
    };
    const original = action === "restore" ? savedAssembly : attending;
    const edited = { ...original, location: "Hall" };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        if (deleting) return;
        const change = await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        });
        if (action === "edit")
          expect(change, "CALENDAR_EDIT_MEMBERSHIP").toMatchObject({
            ok: false,
            error: { code: "outcome_unknown" },
          });
        else expect(change.ok).toBe(true);
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy + "\n  calendar: {invite: [self]}",
        answer: approveCalendar,
        scenario: {
          create_event: { data: original },
          get_event: [original, original, edited].map((data) => ({ data })),
          update_event: [
            { data: action === "edit" ? { ...edited, attendees: [] } : edited },
            { data: attending },
          ],
          delete_event: {
            data: {
              id: assembly.id,
              status: "cancelled",
              ...cancellationConflicts[action],
            },
          },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          if (action !== "edit") {
            const { inverseId } = ((await request()).inverses as { inverseId: string }[]).at(-1)!;
            const path = "/compensation";
            const preview = await request(path, { inverseId });
            expect(preview.ok).toBe(true);
            expect(
              await request(path, {
                inverseId,
                channel: "card",
                approvalId: preview.approvalId,
                card: preview.card,
              }),
              "CALENDAR_COMPENSATION_CONFLICT " + action,
            ).toMatchObject({
              ok: false,
              error: { code: "outcome_unknown" },
            });
            const row = app.db
              .query("SELECT inverse_json FROM google_inverses WHERE state='unknown'")
              .get() as { inverse_json: string };
            expect(JSON.parse(row.inverse_json).undo.calendarFingerprint).toMatch(/^[a-f0-9]{64}$/);
          }
          expect((await request()).unknown).toMatchObject({ count: 1 });
        },
      },
    );
    expect(fake.callsOf(deleting ? "delete_event" : "update_event")).toHaveLength(
      action === "restore" ? 2 : 1,
    );
  }, 60000);

const assemblyOffset = {
  start: { dateTime: "2026-07-12T11:00:00+03:00" },
  end: { dateTime: "2026-07-12T12:00:00+03:00" },
};
for (const mismatch of [
  "nanosecond drift",
  "missing organizer",
  "invalid interval",
  "mixed confirmation",
  "mixed repeated confirmation",
  "mixed error",
] as const)
  test(`calendar verified create accepts equivalent offsets and guards the returned target after ${mismatch}`, async () => {
    const input = {
      ...createAssembly,
      start: "2026-07-12T11:00:00.000000001+03:00",
      end: assemblyOffset.end.dateTime,
    };
    const saved = { ...savedAssembly, start: { dateTime: "2026-07-12T08:00:00.000000001Z" } };
    const mixed = { result: { ...calendarConfirmation(), structuredContent: saved } };
    const replies = {
      "nanosecond drift": [{ data: savedAssembly }],
      "missing organizer": [{ data: { ...saved, organizer: undefined } }],
      "invalid interval": [{ data: { ...saved, end: { dateTime: "2026-07-12T07:00:00Z" } } }],
      "mixed confirmation": [mixed],
      "mixed repeated confirmation": [{ result: calendarConfirmation() }, mixed],
      "mixed error": [{ result: { isError: true, structuredContent: saved } }],
    };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        expect(await call(calendarEvent, input), "CALENDAR_OFFSET_CREATE").toMatchObject({
          ok: true,
        });
        expect(
          await call(calendarEvent, input),
          mismatch === "nanosecond drift"
            ? "CALENDAR_NANOSECOND_DRIFT"
            : "CALENDAR_UNCERTAIN_CREATE " + mismatch,
        ).toMatchObject({
          ok: false,
          error: { code: "outcome_unknown" },
        });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: [{ data: saved }, ...replies[mismatch]],
          get_event: { data: saved },
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const listing = await request();
          expect(listing).toMatchObject({
            inverses: [{ compensation: true }, { compensation: false }],
            unknown: { count: 1 },
          });
          const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
          const path = "/compensation";
          const preview = await request(path, { inverseId });
          expect(preview.ok).toBe(true);
          expect(
            await request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            }),
            "CALENDAR_UNVERIFIED_CREATE_TARGET",
          ).toMatchObject({
            ok: false,
            error: { reason: "event_changed" },
          });
        },
      },
    );
    expect(fake.calls).toEqual(
      mismatch === "mixed repeated confirmation"
        ? ["create_event", "create_event", "create_event"]
        : ["create_event", "create_event"],
    );
  }, 60000);

for (const stage of ["edit", "restoration"] as const)
  test(`calendar checks the retained self attendee against current invite policy before ${stage}`, async () => {
    const original = { ...savedAssembly, attendees: [savedAssembly.organizer] };
    const edited = { ...original, location: "Hall" };
    const cards: unknown[] = [];
    let policyPath: string, owner: ReturnType<typeof createPrincipal>, inverseId: string;
    const { fake } = await hostedTurn(
      "pi",
      async (call, _bridge, _app, brain) => {
        policyPath = resolve(brain, "context/policies/governance.md");
        const list = await call(calendarRead, {
          target: "events",
          calendar: "primary",
          ...windowAtIthaca,
        });
        const event = (list.result!.events as { event: string }[])[0]!.event;
        const change = await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event,
          location: "Hall",
        });
        if (stage === "edit")
          expect(change, "CALENDAR_RETAINED_SELF").toMatchObject({
            ok: false,
            error: { reason: "invitee_not_allowed" },
          });
        else expect(change).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: stage === "edit" ? writePolicy : writePolicy + "\n  calendar: {invite: [self]}",
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
        scenario: {
          list_events: { data: { events: [original] } },
          get_event: [original, original].map((data) => ({ data })),
          update_event: { data: edited },
        },
        async inspect(app, _reload, _frames, principal) {
          if (stage === "edit") return;
          owner = principal;
          const request = await calendarJournal(app, owner);
          inverseId = ((await request()).inverses as { inverseId: string }[])[0]!.inverseId;
          expect(await request("/compensation", { inverseId })).toMatchObject({ ok: true });
          await writeFile(
            policyPath,
            `---\nschema_version: 1\n${writePolicy}\n---\nIthaca's Calendar rules.\n`,
          );
        },
        restarted:
          stage === "edit"
            ? undefined
            : async (app) => {
                const request = await calendarJournal(app, owner);
                expect(
                  await request("/compensation", { inverseId }),
                  "CALENDAR_RESTORE_SELF",
                ).toMatchObject({ ok: false, error: { reason: "compensation_unavailable" } });
              },
      },
    );
    expect(cards).toEqual(
      stage === "edit"
        ? []
        : [
            expect.objectContaining({
              payload: expect.objectContaining({ attendees: [savedAssembly.organizer.email] }),
            }),
          ],
    );
    expect(fake.callsOf("update_event")).toHaveLength(stage === "edit" ? 0 : 1);
  }, 60000);

test("calendar edit accepts an unchanged self attendee without modifying membership", async () => {
  const account = savedAssembly.organizer.email;
  const event = { ...savedAssembly, attendees: [{ email: account, self: true }] };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const handle = (list.result!.events as { event: string }[])[0]!.event;
      const edit = {
        action: "update",
        calendar: "primary",
        scope: "instance",
        event: handle,
        title: "Assembly in the hall",
      };
      expect(
        await call(calendarEvent, { ...edit, attendees: [] }),
        "CALENDAR_SELF_REMOVAL",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(
        await call(calendarEvent, { ...edit, attendees: [account] }),
        "CALENDAR_SELF_ADDITION",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(
        await call(calendarEvent, { ...edit, attendees: [account] }),
        "CALENDAR_SELF_ECHO",
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [event] } },
        get_event: [event, savedAssembly, event, event].map((data) => ({ data })),
        update_event: { data: { ...event, summary: "Assembly in the hall" } },
      },
    },
  );
  expect(cards).toHaveLength(1);
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
    {
      eventId: assembly.id,
      summary: "Assembly in the hall",
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
    },
  ]);
}, 60000);

test("calendar refuses a time restoration when Google added a named zone", async () => {
  const start = "2026-07-12T10:00:00Z",
    end = "2026-07-12T11:00:00Z";
  const saved = {
    ...savedAssembly,
    start: { dateTime: start, timeZone: "Europe/Athens" },
    end: { dateTime: end, timeZone: "Europe/Athens" },
  };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          start,
          end,
        }),
      ).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [savedAssembly, savedAssembly, saved].map((data) => ({ data })),
        update_event: [{ data: saved }, { data: savedAssembly }],
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const entry = ((await request()).inverses as { inverseId: string }[])[1]!;
        const { inverseId } = entry;
        const path = "/compensation";
        expect(await request(path, { inverseId }), "CALENDAR_ZONE_PREVIEW").toMatchObject({
          ok: false,
        });
        expect(entry).toMatchObject({
          compensation: false,
          undo: { reason: "snapshot_not_restorable" },
        });
        // An inaccurate local hint cannot authorize a lossy patch.
        seedServingDb(app.db, (db) =>
          db
            .query(
              "UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.result.calendarNamedZone',json('false')) WHERE inverse_id=?",
            )
            .run(inverseId),
        );
        const preview = await request(path, { inverseId });
        expect(preview.ok).toBe(true);
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
          "CALENDAR_ZONE_LOCKED",
        ).toMatchObject({ ok: false, error: { reason: "event_changed" } });
      },
    },
  );
  expect(fake.callsOf("update_event")).toHaveLength(1);
}, 60000);

test("calendar an unverified edit cannot become a baseline by changing only its state", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [savedAssembly, savedAssembly, savedAssembly].map((data) => ({ data })),
        update_event: { data: savedAssembly },
        delete_event: { data: { id: savedAssembly.id, status: "cancelled" } },
      },
      async inspect(app, _reload, _frames, principal) {
        seedServingDb(app.db, (db) =>
          db.run("UPDATE google_inverses SET state='confirmed' WHERE state='unknown'"),
        );
        const request = await calendarJournal(app, principal);
        const listing = await request();
        const { inverseId } = (listing.inverses as { inverseId: string }[])[0]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview.ok).toBe(true);
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
          "CALENDAR_UNVERIFIED_BASELINE",
        ).toMatchObject({ ok: false, error: { reason: "event_changed" } });
        expect(listing.unknown).toMatchObject({ count: 1, changes: [{ cause: "write" }] });
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(0);
}, 60000);

for (const eventType of ["DEFAULT", "EVENT_TYPE_UNSPECIFIED"])
  test(`calendar verified edit and restoration accept equivalent display zones while locked snapshots stay exact for ${eventType}`, async () => {
    const regular = { ...savedAssembly, eventType };
    const changed = { ...regular, location: "Hall" };
    const shown = { ...changed, ...assemblyOffset };
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created, "CALENDAR_REGULAR_EVENT_TYPE").toMatchObject({ ok: true });
        expect(
          await call(calendarEvent, {
            action: "update",
            calendar: "primary",
            scope: "instance",
            event: created.result!.event,
            location: "Hall",
          }),
          "CALENDAR_OFFSET_UPDATE",
        ).toMatchObject({ ok: true });
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: regular },
          get_event: [regular, regular, changed, shown].map((data) => ({ data })),
          update_event: [{ data: shown }, { data: { ...regular, ...assemblyOffset } }],
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          const { inverseId } = ((await request()).inverses as { inverseId: string }[])[1]!;
          const path = "/compensation";
          const restore = async () => {
            const preview = await request(path, { inverseId });
            expect(preview).toMatchObject({ ok: true });
            return request(path, {
              inverseId,
              channel: "card",
              approvalId: preview.approvalId,
              card: preview.card,
            });
          };
          expect(await restore(), "CALENDAR_OFFSET_LOCKED").toMatchObject({
            ok: false,
            error: { reason: "event_changed" },
          });
          expect(await restore(), "CALENDAR_OFFSET_RESTORE").toMatchObject({ ok: true });
        },
      },
    );
    expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual(
      ["Hall", ""].map((location) => ({
        eventId: assembly.id,
        addGoogleMeetUrl: false,
        notificationLevel: "NONE",
        location,
      })),
    );
  }, 60000);

for (const effect of ["create", "edit", "lost reply"] as const)
  test(`calendar journal matches secondary domains after ${effect} without folding other local parts`, async () => {
    const calendarId = "loom@EXAMPLE.COM";
    const original = { ...savedAssembly, organizer: { email: "loom@example.com" } };
    const edited = { ...original, location: "Hall" };
    await hostedTurn(
      "pi",
      async (call) => {
        const list = await call(calendarRead, { target: "calendars" });
        const calendar = (list.result!.calendars as { calendar: string }[])[0]!.calendar;
        const created = await call(calendarEvent, { ...createAssembly, calendar });
        expect(created.ok).toBe(true);
        if (effect === "create") return;
        const change = await call(calendarEvent, {
          action: "update",
          calendar,
          event: created.result!.event,
          scope: "instance",
          location: "Hall",
        });
        expect(change).toMatchObject(
          effect === "edit" ? { ok: true } : { ok: false, error: { code: "outcome_unknown" } },
        );
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          list_calendars: { data: { calendars: [{ id: calendarId }] } },
          create_event: { data: original },
          get_event: [original, original].map((data) => ({ data })),
          update_event: effect === "edit" ? { data: edited } : { status: 503 },
        },
        async inspect(app) {
          const row = app.db
            .query(
              "SELECT brain_id,account_identity,inverse_json FROM google_inverses ORDER BY decision_event_id DESC LIMIT 1",
            )
            .get() as { brain_id: string; account_identity: string; inverse_json: string };
          const { createGoogleInverseReader } = await import("../src/google/undo.js");
          const reader = createGoogleInverseReader(app.db);
          const changed = (calendar: string, hash = "a".repeat(64)) =>
            reader.calendarChanged(row.brain_id, row.account_identity, calendar, assembly.id, hash);
          if (effect === "lost reply")
            seedServingDb(app.db, (db) => {
              db.run("DELETE FROM google_inverses WHERE state='confirmed'");
              db.run("UPDATE google_inverses SET inverse_json='{}' WHERE state='unknown'");
            });
          expect(changed(calendarId)).toBe(true);
          expect(changed("Loom@example.com")).toBe(false);
          expect(changed("primary")).toBe(false);
          expect(changed("loom@example.com"), "CALENDAR_DOMAIN_ALIAS " + effect).toBe(true);
          if (effect !== "lost reply")
            expect(
              changed("loom@example.com", JSON.parse(row.inverse_json).result.fingerprint),
            ).toBe(false);
        },
      },
    );
  }, 60000);

test("calendar secondary organizer must match the selected calendar, including for compensation", async () => {
  const calendarId = "loom@example.com";
  const secondary = { ...savedAssembly, organizer: { email: calendarId, self: true } };
  const edited = { ...secondary, location: "Hall" };
  const outsider = { ...secondary, organizer: { email: "penelope@example.com", self: true } };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, { target: "calendars" });
      const calendar = (list.result!.calendars as { calendar: string }[])[0]!.calendar;
      const created = await call(calendarEvent, { ...createAssembly, calendar });
      expect(created, "CALENDAR_SECONDARY_CREATE").toMatchObject({ ok: true });
      const input = {
        action: "update",
        calendar,
        event: created.result!.event,
        scope: "instance",
        location: "Hall",
      };
      expect((await call(calendarEvent, input)).ok).toBe(false);
      expect((await call(calendarEvent, input)).ok).toBe(true);
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: {
        list_calendars: { data: { calendars: [{ id: calendarId }] } },
        create_event: { data: secondary },
        get_event: [outsider, secondary, secondary, edited].map((data) => ({ data })),
        update_event: [{ data: edited }, { data: secondary }],
      },
      async inspect(app, _reload, _frames, principal) {
        const request = await calendarJournal(app, principal);
        const { inverseId } = ((await request()).inverses as { inverseId: string }[])[1]!;
        const path = "/compensation";
        const preview = await request(path, { inverseId });
        expect(preview).toMatchObject({ ok: true, card: { payload: { calendar: calendarId } } });
        expect(
          await request(path, {
            inverseId,
            channel: "card",
            approvalId: preview.approvalId,
            card: preview.card,
          }),
        ).toMatchObject({ ok: true });
      },
    },
  );
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual(
    ["Hall", ""].map((location) => ({
      eventId: assembly.id,
      calendarId,
      addGoogleMeetUrl: false,
      notificationLevel: "NONE",
      location,
    })),
  );
}, 60000);

for (const stage of ["refresh", "audit"] as const)
  test(`calendar verified edit withholds an evicted handle during ${stage}`, async () => {
    const { fake } = await hostedTurn(
      "pi",
      async (call, _bridge, app) => {
        const created = await call(calendarEvent, createAssembly);
        expect(created.ok).toBe(true);
        seedServingDb(app.db, (db) =>
          db.run(
            stage === "refresh"
              ? "CREATE TRIGGER evict_handle AFTER UPDATE ON google_calendar_handles BEGIN DELETE FROM google_calendar_handles; END"
              : "CREATE TRIGGER evict_handle AFTER INSERT ON governance_events WHEN NEW.kind='google_call' BEGIN DELETE FROM google_calendar_handles; END",
          ),
        );
        const answer = await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        });
        expect(app.db.query("SELECT COUNT(*) AS n FROM google_calendar_handles").get()).toEqual({
          n: 0,
        });
        expect(answer, "CALENDAR_EVICTED_HANDLE").toMatchObject({
          ok: false,
          error: { reason: "calendar_handle_not_saved" },
        });
        expect(answer).not.toHaveProperty("result");
      },
      {
        calendarScopes: calendarWrites,
        policy: writePolicy,
        answer: approveCalendar,
        scenario: {
          create_event: { data: savedAssembly },
          get_event: [{ data: savedAssembly }, { data: savedAssembly }],
          update_event: { data: { ...savedAssembly, location: "Hall" } },
        },
        async inspect(app, _reload, _frames, principal) {
          const request = await calendarJournal(app, principal);
          expect(await request()).toMatchObject({
            inverses: [{ compensation: true }, { compensation: true }],
            unknown: { count: 0 },
          });
        },
      },
    );
    expect(fake.callsOf("update_event")).toHaveLength(1);
  }, 60000);

for (const failure of ["handle", "journal"] as const)
  for (const gap of ["audit", "covered", "marked"] as const)
    test(`calendar confirmed ${failure} failure rechecks the audience during ${gap}`, async () => {
      const { fake, audit } = await hostedTurn(
        "pi",
        async (call) => {
          const answer = await call(calendarEvent, createAssembly);
          expect(answer, "CALENDAR_AUDIT_AUDIENCE").toMatchObject({
            ok: false,
            error: {
              code: "recording_unavailable",
              reason: gap === "covered" ? "note_record_unavailable" : "chat_not_marked",
              message: expect.stringContaining("Check Calendar before trying again"),
            },
          });
        },
        {
          calendarScopes: calendarWrites,
          policy: writePolicy,
          answer: approveCalendar,
          scenario: { create_event: { data: savedAssembly } },
          prepare(app) {
            seedServingDb(app.db, (db) =>
              db.run(
                failure === "handle"
                  ? "CREATE TRIGGER refuse_handle BEFORE INSERT ON google_calendar_handles BEGIN SELECT RAISE(ABORT,'Loom busy'); END"
                  : "CREATE TRIGGER refuse_result BEFORE UPDATE ON google_inverses WHEN NEW.state='confirmed' BEGIN SELECT RAISE(ABORT,'Loom busy'); END",
              ),
            );
            if (gap !== "audit") {
              const table = gap === "covered" ? "google_note_prints" : "google_chat_markers";
              seedServingDb(app.db, (db) =>
                db.run(
                  `CREATE TRIGGER refuse_record BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'Loom busy'); END`,
                ),
              );
              return;
            }
            const tools = app.wsHost.googleTools!;
            const invoke = tools.call.bind(tools);
            const audited = app.db.query(
              "SELECT 1 FROM governance_events WHERE kind='google_call'",
            );
            const spy = spyOn(tools, "call").mockImplementation((turn, call) =>
              invoke({ ...turn, sessionId: () => (audited.get() ? null : turn.sessionId()) }, call),
            );
            cleanups.push(() => {
              spy.mockRestore();
            });
          },
          async inspect(app) {
            if (failure === "journal") {
              const row = app.db
                .query("SELECT brain_id,account_identity,inverse_json FROM google_inverses")
                .get() as { brain_id: string; account_identity: string; inverse_json: string };
              const { createGoogleInverseReader } = await import("../src/google/undo.js");
              const reader = createGoogleInverseReader(app.db);
              // A new read after an external edit has a different fingerprint.
              const changed = (id: string) =>
                reader.calendarChanged(
                  row.brain_id,
                  row.account_identity,
                  "primary",
                  id,
                  "b".repeat(64),
                );
              expect(changed(assembly.id), "CALENDAR_UNRECORDED_CREATE_TARGET").toBe(true);
              expect(changed("unrelated")).toBe(false);
              expect(JSON.parse(row.inverse_json).result).toEqual({
                id: assembly.id,
                calendarSelfAttendee: false,
                calendarNamedZone: false,
                fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
              });
            }
            expect(app.db.query("SELECT state FROM google_inverses").get()).toEqual({
              state: failure === "handle" ? "confirmed" : "unknown",
            });
          },
        },
      );
      expect(audit.map((e) => e.payload.outcome)).toEqual(
        gap === "audit" ? ["refused", "withheld"] : ["refused"],
      );
      if (gap === "audit")
        expect(audit[1]!.payload.callId, "CALENDAR_AUDIT_CORRECTION").toBe(
          audit[0]!.payload.callId,
        );
      expect(fake.calls).toEqual(["create_event"]);
    }, 60000);

const invitePolicy =
  writePolicy + '\n  calendar: {invite: [self, "penelope@example.com", "telemachus@example.com"]}';
const penelope = "penelope@example.com";
const telemachus = "telemachus@example.com";
const hostAddress = savedAssembly.organizer.email;
const invited = {
  ...savedAssembly,
  attendees: [{ email: hostAddress, self: true }, { email: penelope }],
};
// The Calendar example in Google's Workspace MCP elicitation guide, with
// fixture text and an opaque continuation that must go back byte for byte.
function invitationConfirmation() {
  const form = prompt(
    ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
    ["Allow once", "Always allow for these recipients", "Always allow this tool", "Don't allow"],
  );
  form.requestState = JSON.stringify({ elicitationId: "ithaca", requestBinding: "assembly" });
  const params = form.inputRequests.approval_choice.params;
  params.message = "**Ithaca assembly**  \nYou, penelope@example.com";
  params.requestedSchema.properties.approval_choice.title =
    "Allow Ithaca to use create_event for these recipients?";
  const { content: _content, ...result } = form;
  return result;
}

test("calendar withholds the answer if the dialog cannot be recorded", async () => {
  const { fake, sent } = await hostedTurn(
    "claude",
    async (call) => {
      const result = await call(calendarEvent, { ...createAssembly, attendees: [penelope] });
      expect(result, "CALENDAR_DIALOG_STORAGE").toMatchObject({
        ok: false,
        error: { reason: "answer_recording_unavailable" },
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: { create_event: [{ result: invitationConfirmation() }, { data: invited }] },
      prepare(app) {
        const store = app.wsHost.googleReadGrants!;
        const record = store.recordCalendarAnswer;
        store.recordCalendarAnswer = async (answer) => {
          await record(answer);
          throw new Error("lost receipt");
        };
      },
      async inspect(app) {
        expect(app.wsHost.googleReadGrants!.calendarAnswers(SESSION)).toEqual([]);
        expect(app.db.query("SELECT count(*) AS n FROM google_read_answers").get()).toEqual({
          n: 0,
        });
      },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(1);
  expect(sent.some((text) => text.includes("google_calendar_answered"))).toBe(false);
}, 60000);

test("calendar invitations decline Meet through confirmation and leave unexpected conferences unverified", async () => {
  const request = {
    ...createAssembly,
    attendees: [penelope],
    notification: "all",
    visibility: "private",
  };
  const saved = { ...invited, visibility: "private", conferenceData: {} };
  const conferenceUrl = "https://example.com/assembly";
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(await call(calendarEvent, request)).toMatchObject({ ok: true });
      expect(await call(calendarEvent, request), "CALENDAR_UNEXPECTED_MEET").toMatchObject({
        ok: false,
        error: { code: "outcome_unknown", reason: "event_unverified" },
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        create_event: [
          { result: invitationConfirmation() },
          { data: saved },
          { result: invitationConfirmation() },
          {
            data: {
              ...saved,
              id: "loom",
              conferenceUrl,
              conferenceData: { videoEntryPoint: { uri: conferenceUrl } },
            },
          },
        ],
      },
    },
  );
  const args = {
    summary: assembly.summary,
    startTime: windowAtIthaca.start,
    endTime: windowAtIthaca.end,
    allDay: false,
    visibility: "private",
    attendees: [{ email: penelope }],
    notificationLevel: "ALL",
    addGoogleMeetUrl: false,
  };
  const calls = fake.callsOf("create_event").map((c) => c.params);
  expect(
    calls.map((c) => c.arguments),
    "CALENDAR_MEET_CHOICE",
  ).toEqual([args, args, args, args]);
  const once = {
    approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
  };
  expect(calls.map((c) => c.inputResponses)).toEqual([undefined, once, undefined, once]);
}, 60_000);

test("calendar invitation continues Google's localized approval form once for exactly the approved call", async () => {
  const exact = invitationConfirmation();
  const misleading = invitationConfirmation();
  const dialog = misleading.inputRequests.approval_choice.params;
  dialog.message = "Invite Telemachus instead of Penelope?";
  dialog.requestedSchema.properties.approval_choice.enumNames![0] = "Allow all future changes";
  misleading.requestState = "opaque-loom";
  const wrong = invitationConfirmation();
  wrong.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice.title =
    "Allow Ithaca to use delete_event for these recipients?";
  const different = invitationConfirmation();
  Object.assign(different.inputRequests.approval_choice.params, {
    arguments: { attendees: [{ email: telemachus }] },
  });
  const persistent = invitationConfirmation();
  const options =
    persistent.inputRequests.approval_choice.params.requestedSchema.properties.approval_choice;
  options.enum.shift();
  options.enumNames!.shift();
  const cards: unknown[] = [];
  const { fake, audit } = await hostedTurn(
    "pi",
    async (call) => {
      const invite = () => call(calendarEvent, { ...createAssembly, attendees: [penelope] });
      for (let i = 0; i < 3; i++)
        expect(await invite(), "CALENDAR_OTHER_CONFIRMATION").toMatchObject({
          ok: false,
          error: { code: "approval_denied" },
        });
      const second = await invite();
      expect(second, "CALENDAR_INVITATION_FORM").toMatchObject({ ok: true });
      const result = await invite();
      expect(JSON.stringify([second, result])).not.toMatch(
        /Invite Telemachus|Allow all future|opaque-loom/,
      );
      expect(result, "CALENDAR_INVITATION_FORM").toMatchObject({ ok: true });
      expect(JSON.stringify(result)).not.toContain("requestBinding");
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      async inspect(app, reload, frames) {
        const receipts = () =>
          frames
            .map((text) => JSON.parse(text))
            .filter((frame) => frame.type === "google_calendar_answered");
        const live = receipts();
        expect(live, "CALENDAR_DIALOG_LIVE").toHaveLength(2);
        expect(live[0].answer).toMatchObject({
          message: "**Ithaca assembly**  \nYou, penelope@example.com",
          tool: "create_event",
          choice: "ALLOW_ONCE",
        });
        expect(live[1].answer).toMatchObject({
          sessionId: SESSION,
          tool: "create_event",
          choice: "ALLOW_ONCE",
          separate: false,
          message: dialog.message,
          question: dialog.requestedSchema.properties.approval_choice.title,
          labels: dialog.requestedSchema.properties.approval_choice.enumNames,
          choices: dialog.requestedSchema.properties.approval_choice.enum,
        });
        expect(JSON.stringify(live)).not.toMatch(
          /opaque-loom|requestBinding|requestState|arguments/,
        );
        expect(app.wsHost.googleReadGrants!.answers(SESSION)).toHaveLength(0);
        await reload();
        expect(receipts().slice(2), "CALENDAR_DIALOG_REPLAY").toEqual(live);
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        create_event: [
          { result: wrong },
          { result: different },
          { result: persistent },
          { result: exact },
          { data: invited },
          { result: misleading },
          { data: { ...invited, id: "loom" } },
        ],
      },
    },
  );
  const calls = fake.callsOf("create_event").map((c) => c.params);
  expect(cards).toHaveLength(5);
  expect(calls.map((c) => c.requestState)).toEqual([
    undefined,
    undefined,
    undefined,
    undefined,
    exact.requestState,
    undefined,
    misleading.requestState,
  ]);
  expect(calls[4]!.arguments).toEqual(calls[3]!.arguments);
  expect(calls[4]!.inputResponses, "CALENDAR_ONCE_ONLY").toEqual({
    approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
  });
  expect(calls[6]!.arguments, "CALENDAR_DIALOG_ARGUMENTS").toEqual(calls[5]!.arguments);
  expect(JSON.stringify(calls[6]!.arguments)).not.toContain(telemachus);
  expect(calls[6]!.inputResponses).toEqual(calls[4]!.inputResponses);
  expect(JSON.stringify(audit)).not.toMatch(
    /Invite Telemachus|Allow all future|opaque-loom|requestBinding|Allow Ithaca|Always allow for these recipients|\*\*Ithaca assembly/,
  );
}, 60000);

const invitation = {
  ...savedAssembly,
  id: "loom-invitation",
  organizer: { email: penelope },
  attendees: [
    { email: hostAddress, self: true, responseStatus: "needsAction" },
    { email: penelope, organizer: true },
  ],
};
const calendarRespond = "brain_google_calendar_respond";
const rsvp = {
  calendar: "primary",
  scope: "instance",
  response: "tentative",
  comment: "After the assembly",
};
const acceptedReply = {
  ...invitation,
  attendees: [
    { ...invitation.attendees[0], responseStatus: rsvp.response, comment: rsvp.comment },
    invitation.attendees[1],
  ],
};

async function calendarTargetHandle(call: Call) {
  const list = await call(calendarRead, {
    target: "events",
    calendar: "primary",
    ...windowAtIthaca,
  });
  return (list.result!.events as { event: string }[])[0]!.event;
}

for (const backend of ["pi", "claude"] as const)
  test(`calendar ${backend} invites, replaces guests, cancels and responds only as approved`, async () => {
    const cards: unknown[] = [];
    const results: Result[] = [];
    const changed = { ...invited, attendees: [invited.attendees[0], { email: telemachus }] };
    const { fake } = await hostedTurn(
      backend,
      async (call) => {
        const created = await call(calendarEvent, { ...createAssembly, attendees: [penelope] });
        expect(created, "CALENDAR_INVITATION").toMatchObject({ ok: true });
        const target = { calendar: "primary", event: created.result!.event, scope: "instance" };
        results.push(
          created,
          await call(calendarEvent, {
            ...target,
            action: "update",
            attendees: [hostAddress, telemachus],
            notification: "external_only",
          }),
        );
        results.push(
          await call(calendarEvent, { ...target, action: "delete", notification: "all" }),
        );
        results.push(
          await call(calendarRespond, { ...rsvp, event: await calendarTargetHandle(call) }),
        );
        expect(results, "CALENDAR_FOUR_CALLS").toMatchObject(
          ["create", "update", "delete", "respond"].map((action) => ({
            ok: true,
            operation: "calendar.event." + action,
            effect: "irreversible",
            admission: "card",
            result: { calendar: "primary", event: expect.stringMatching(/^ev_/) },
          })),
        );
        expect(JSON.stringify(results)).not.toMatch(
          /@|loom-invitation|assembly-event-id|After the assembly/,
        );
      },
      {
        calendarScopes: calendarWrites,
        policy: invitePolicy,
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
        scenario: {
          list_events: { data: { events: [invitation] } },
          create_event: { data: invited },
          get_event: [invited, invited, changed, changed, invitation, invitation].map((data) => ({
            data,
          })),
          update_event: { data: changed },
          delete_event: { data: { id: assembly.id, status: "cancelled" } },
          respond_to_event: { data: acceptedReply },
        },
        async inspect(app, _reload, _frames, principal) {
          const journal = await calendarJournal(app, principal);
          const listing = await journal();
          expect(listing.inverses, "CALENDAR_RECEIPTS").toMatchObject(
            ["create", "update", "delete", "respond"].map((action) => ({
              operation: "calendar.event." + action,
              compensation: false,
              undo: { available: false, reason: "snapshot_not_restorable" },
            })),
          );
          for (const entry of listing.inverses as { inverseId: string }[])
            expect(await journal("/compensation", { inverseId: entry.inverseId })).toMatchObject({
              ok: false,
            });
        },
      },
    );
    expect(cards, "CALENDAR_EXACT_AUDIENCE").toMatchObject([
      {
        payload: {
          attendees: [hostAddress, penelope],
          previousAttendees: [],
          notification: "none",
        },
      },
      {
        payload: {
          attendees: [hostAddress, telemachus],
          previousAttendees: [hostAddress, penelope],
          notification: "external_only",
        },
      },
      {
        payload: {
          attendees: [],
          previousAttendees: [hostAddress, telemachus],
          notification: "all",
          after: null,
        },
      },
      {
        payload: {
          organizer: penelope,
          attendees: [hostAddress, penelope],
          previousResponse: "needsAction",
          previousComment: null,
          response: rsvp.response,
          comment: rsvp.comment,
          notification: "none",
        },
      },
    ]);
    for (const [index, invalid] of [
      [0, { attendees: [penelope] }],
      [0, { previousComment: null }],
      [1, { attendees: [telemachus] }],
      [3, { previousResponse: undefined }],
      [3, { previousComment: undefined }],
      [3, { previousResponse: "unknown" }],
      [3, { previousComment: "x".repeat(1025) }],
    ] as const) {
      const card = GOOGLE_CALENDAR_APPROVAL_SCHEMA.parse(cards[index]);
      expect(
        GOOGLE_CALENDAR_APPROVAL_SCHEMA.safeParse({
          ...card,
          payload: { ...card.payload, ...invalid },
        }).success,
        "CALENDAR_INCOMPLETE_APPROVAL_" + index + "_" + Object.keys(invalid)[0],
      ).toBe(false);
    }
    expect(fake.callsOf("create_event").map((c) => c.params.arguments)).toEqual([
      {
        summary: assembly.summary,
        startTime: windowAtIthaca.start,
        endTime: windowAtIthaca.end,
        allDay: false,
        addGoogleMeetUrl: false,
        notificationLevel: "NONE",
        attendees: [{ email: penelope }],
      },
    ]);
    expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
      {
        eventId: assembly.id,
        addGoogleMeetUrl: false,
        notificationLevel: "EXTERNAL_ONLY",
        addedAttendees: [{ email: telemachus }],
        removedAttendeeEmails: [penelope],
      },
    ]);
    expect(fake.callsOf("delete_event").map((c) => c.params.arguments)).toEqual([
      { eventId: assembly.id, notificationLevel: "ALL" },
    ]);
    expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual([
      {
        eventId: invitation.id,
        responseStatus: "tentative",
        responseComment: rsvp.comment,
        notificationLevel: "NONE",
      },
    ]);
  }, 60000);

test("calendar refuses unlisted guests including removals before approval", async () => {
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: ["circe@example.com"] }),
      ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
      const event = await calendarTargetHandle(call);
      for (const action of ["update", "delete"]) {
        expect(
          await call(calendarEvent, {
            calendar: "primary",
            scope: "instance",
            event,
            action,
            ...(action === "update" ? { attendees: [hostAddress] } : {}),
          }),
          "CALENDAR_REMOVED_INVITEE",
        ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + "\n  calendar: {invite: [self]}",
      scenario: {
        list_events: { data: { events: [invited] } },
        get_event: [{ data: invited }, { data: invited }],
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toEqual([]);
  expect(fake.calls).toEqual(["list_events", "get_event", "get_event"]);
}, 60000);

for (const action of ["update", "delete", "respond"])
  test(`calendar ${action} checks the full event after approval and refuses unsupported recurrence`, async () => {
    const current = action === "respond" ? invitation : invited;
    const cards: unknown[] = [];
    const { fake } = await hostedTurn(
      "pi",
      async (call) => {
        const event = await calendarTargetHandle(call);
        const request = (scope: string) =>
          action === "respond"
            ? call(calendarRespond, { ...rsvp, scope, event })
            : call(calendarEvent, {
                calendar: "primary",
                event,
                scope,
                action,
                ...(action === "update" ? { location: "Hall" } : {}),
              });
        for (const scope of ["series", "following"])
          expect(await request(scope), "CALENDAR_UNSUPPORTED_SCOPE").toMatchObject({
            ok: false,
            error: { reason: "event_ineligible" },
          });
        expect(await request("instance"), "CALENDAR_AUDIENCE_LOCK").toMatchObject({
          ok: false,
          error: { reason: "prepared_changed" },
        });
        expect((await request("instance")).ok).toBe(false);
      },
      {
        calendarScopes: calendarWrites,
        policy: invitePolicy,
        scenario: {
          list_events: { data: { events: [current] } },
          get_event: [
            { data: current },
            { data: { ...current, extendedProperties: { private: { loom: "woven" } } } },
            { data: current },
            { status: 403 },
          ],
        },
        answer(frame) {
          if (frame.type === "tool_approval_request") cards.push(frame.input);
          return approveCalendar(frame);
        },
      },
    );
    expect(cards).toHaveLength(2);
    expect(fake.calls).toEqual(["list_events", "get_event", "get_event", "get_event", "get_event"]);
  }, 60000);

test("calendar approves public visibility, then deletes with explicit default notification and blocks a stale edit", async () => {
  const saved = { ...savedAssembly, visibility: "public" };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, { ...createAssembly, visibility: "public" });
      expect(created, "CALENDAR_PUBLIC").toMatchObject({ ok: true });
      const target = { calendar: "primary", scope: "instance", event: created.result!.event };
      expect(await call(calendarEvent, { ...target, action: "delete" })).toMatchObject({
        ok: true,
      });
      expect(
        await call(calendarEvent, { ...target, action: "update", location: "Hall" }),
        "CALENDAR_DELETED_EVENT",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: saved },
        get_event: [saved, saved, saved].map((data) => ({ data })),
        delete_event: { data: { id: saved.id, status: "cancelled" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toMatchObject([
    { payload: { after: { visibility: "public" } } },
    { payload: { notification: "none", before: { visibility: "public" }, after: null } },
  ]);
  expect(
    fake.callsOf("delete_event").map((c) => c.params.arguments),
    "CALENDAR_DELETE_NONE",
  ).toEqual([{ eventId: saved.id, notificationLevel: "NONE" }]);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60000);

test("calendar treats a contradictory invitation or RSVP receipt as uncertain without retry", async () => {
  const replies = [
    { ...acceptedReply, attendees: undefined },
    {
      ...acceptedReply,
      attendees: [
        { ...acceptedReply.attendees[0], responseStatus: "declined" },
        invitation.attendees[1],
      ],
    },
    {
      ...acceptedReply,
      attendees: [{ ...acceptedReply.attendees[0], comment: "At dawn" }, invitation.attendees[1]],
    },
    {
      ...acceptedReply,
      attendees: [acceptedReply.attendees[0], { ...invitation.attendees[1], self: true }],
    },
    { ...acceptedReply, organizer: { ...invitation.organizer, self: true } },
    { ...acceptedReply, attendees: [...acceptedReply.attendees, { email: telemachus }] },
  ];
  const targets = replies.map((_, i) => ({ ...invitation, id: "invitation-" + i }));
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const events = list.result!.events as { event: string }[];
      expect(events).toHaveLength(replies.length);
      for (const [i, target] of events.entries()) {
        expect(
          await call(calendarRespond, { ...rsvp, event: target.event }),
          "CALENDAR_RSVP_RECEIPT_" + i,
        ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
      }
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: [penelope] }),
        "CALENDAR_GUEST_RECEIPT",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        list_events: { data: { events: targets } },
        get_event: targets.flatMap((data) => [{ data }, { data }]),
        respond_to_event: replies.map((reply, i) => ({ data: { ...reply, id: targets[i]!.id } })),
        create_event: {
          data: { ...invited, attendees: [...invited.attendees, { email: telemachus }] },
        },
      },
    },
  );
  expect(fake.callsOf("respond_to_event")).toHaveLength(replies.length);
  expect(fake.callsOf("create_event")).toHaveLength(1);
}, 60000);

test("calendar rejects a changed RSVP answer and requires a fresh exact card without a comment", async () => {
  let count = 0;
  const { fake } = await hostedTurn(
    "claude",
    async (call) => {
      const event = await calendarTargetHandle(call);
      const input = {
        calendar: "primary",
        scope: "instance",
        event,
        response: "declined",
        notification: "all",
      };
      expect(await call(calendarRespond, input), "CALENDAR_RSVP_ECHO").toMatchObject({
        ok: false,
        error: { reason: "edited" },
      });
      expect(await call(calendarRespond, input)).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        list_events: { data: { events: [invitation] } },
        get_event: [invitation, invitation, invitation].map((data) => ({ data })),
        respond_to_event: {
          data: {
            ...invitation,
            attendees: [
              { ...invitation.attendees[0], responseStatus: "declined" },
              invitation.attendees[1],
            ],
          },
        },
      },
      answer(frame) {
        if (frame.type !== "tool_approval_request") return;
        const answer = approveCalendar(frame)!;
        if (answer.type !== "tool_approval") throw Error("Expected approval");
        if (++count === 1)
          return {
            ...answer,
            updatedInput: {
              ...frame.input,
              payload: { ...(frame.input.payload as object), response: "accepted" },
            },
          };
        return answer;
      },
    },
  );
  expect(count).toBe(2);
  expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual([
    { eventId: invitation.id, responseStatus: "declined", notificationLevel: "ALL" },
  ]);
}, 60000);

test("calendar checks every attendee of a direct cancellation and confines uncertainty to that event", async () => {
  const targets = [0, 1, 2].map((i) => ({ ...invited, id: "assembly-" + i }));
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const events = list.result!.events as { event: string }[];
      expect(events).toHaveLength(3);
      for (const [i, target] of events.entries()) {
        const answer = await call(calendarEvent, {
          action: "delete",
          calendar: "primary",
          scope: "instance",
          event: target.event,
        });
        expect(answer, "CALENDAR_CANCEL_EVIDENCE_" + i).toMatchObject(
          i === 2 ? { ok: true } : { ok: false, error: { code: "outcome_unknown" } },
        );
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: {
        list_events: { data: { events: targets } },
        get_event: targets.flatMap((data) => [{ data }, { data }]),
        delete_event: [
          { data: { id: targets[0]!.id, status: "cancelled", organizer: {} } },
          {
            data: {
              id: targets[1]!.id,
              status: "cancelled",
              attendees: [invited.attendees[1], invited.attendees[1]],
            },
          },
          {
            data: {
              id: targets[2]!.id,
              status: "cancelled",
              attendees: [...invited.attendees].reverse(),
            },
          },
        ],
      },
    },
  );
  expect(fake.callsOf("delete_event")).toHaveLength(3);
}, 60000);

test("calendar primary invitations reserve a place for the automatic owner before approval", async () => {
  const guests = Array.from({ length: 50 }, (_, i) => "crew" + i + "@example.com");
  const attendees = guests.slice(1);
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: guests }),
        "CALENDAR_AUTOMATIC_OWNER",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(await call(calendarEvent, { ...createAssembly, attendees })).toMatchObject({
        ok: true,
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + '\n  calendar: {invite: ["*@example.com"]}',
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        create_event: {
          data: {
            ...invited,
            attendees: [invited.attendees[0], ...attendees.map((email) => ({ email }))],
          },
        },
      },
    },
  );
  expect(cards).toHaveLength(1);
  expect(fake.callsOf("create_event")).toHaveLength(1);
}, 60000);

test("calendar RSVP without a comment verifies the original comment on each reply", async () => {
  const cards: unknown[] = [];
  const targets = [undefined, "At dawn", "At dawn"].map((comment, i) => ({
    ...invitation,
    id: "loom-" + i,
    attendees: [{ ...invitation.attendees[0], comment }, invitation.attendees[1]],
  }));
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const list = await call(calendarRead, {
        target: "events",
        calendar: "primary",
        ...windowAtIthaca,
      });
      const events = list.result!.events as { event: string }[];
      expect(events).toHaveLength(3);
      for (const [i, target] of events.entries()) {
        const answer = await call(calendarRespond, {
          calendar: "primary",
          scope: "instance",
          event: target.event,
          response: "accepted",
        });
        expect(answer, "CALENDAR_UNREQUESTED_COMMENT_" + i).toMatchObject(
          i === 2 ? { ok: true } : { ok: false, error: { code: "outcome_unknown" } },
        );
      }
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: targets } },
        get_event: targets.flatMap((data) => [{ data }, { data }]),
        respond_to_event: targets.map((target, i) => ({
          data: {
            ...target,
            attendees: [
              {
                ...target.attendees[0],
                responseStatus: "accepted",
                comment: i === 2 ? "At dawn" : "At night",
              },
              target.attendees[1],
            ],
          },
        })),
      },
    },
  );
  expect(cards, "CALENDAR_RETAINED_COMMENT").toMatchObject([
    { payload: { response: "accepted" } },
    { payload: { response: "accepted", comment: "At dawn" } },
    { payload: { response: "accepted", comment: "At dawn" } },
  ]);
  expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual(
    targets.map((target) => ({
      eventId: target.id,
      responseStatus: "accepted",
      notificationLevel: "NONE",
    })),
  );
}, 60000);

test("calendar checks conflicting organizer flags before approval and in the RSVP receipt", async () => {
  const conflict = {
    ...invitation,
    attendees: [
      { ...invitation.attendees[0], organizer: true },
      { ...invitation.attendees[1], organizer: false },
    ],
  };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      expect(
        await call(calendarRespond, { ...rsvp, event }),
        "CALENDAR_ORGANIZER_FLAGS",
      ).toMatchObject({ ok: false, error: { reason: "event_ineligible" } });
      expect(
        await call(calendarRespond, { ...rsvp, event }),
        "CALENDAR_ORGANIZER_RECEIPT",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [invitation] } },
        get_event: [conflict, invitation, invitation].map((data) => ({ data })),
        respond_to_event: {
          data: {
            ...acceptedReply,
            attendees: [acceptedReply.attendees[0], conflict.attendees[1]],
          },
        },
      },
    },
  );
  expect(cards).toHaveLength(1);
  expect(fake.callsOf("respond_to_event")).toHaveLength(1);
}, 60000);

test("calendar requires the automatic owner in a primary invitation receipt", async () => {
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: [penelope] }),
        "CALENDAR_MISSING_OWNER",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer: approveCalendar,
      scenario: { create_event: { data: { ...invited, attendees: [{ email: penelope }] } } },
    },
  );
  expect(fake.callsOf("create_event")).toHaveLength(1);
}, 60000);

test("calendar direct and compensating removal both check the recorded owner against the invite list", async () => {
  const saved = { ...savedAssembly, attendees: [savedAssembly.organizer] };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      expect(
        await call(calendarEvent, {
          action: "delete",
          calendar: "primary",
          event: created.result!.event,
          scope: "instance",
        }),
      ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer: approveCalendar,
      scenario: { create_event: { data: saved }, get_event: { data: saved } },
      async inspect(app, _reload, _frames, principal) {
        const journal = await calendarJournal(app, principal);
        const { inverseId } = ((await journal()).inverses as { inverseId: string }[])[0]!;
        expect(await journal("/compensation", { inverseId }), "CALENDAR_REMOVE_SELF").toMatchObject(
          { ok: false, error: { reason: "compensation_unavailable" } },
        );
      },
    },
  );
  expect(fake.calls).toEqual(["create_event", "get_event"]);
}, 60000);

test("calendar secondary self flags identify the selected copy on reads and receipts", async () => {
  const calendarId = "loom@example.com";
  const secondary = {
    ...savedAssembly,
    organizer: { email: calendarId, self: true },
    attendees: [{ email: hostAddress, self: false }],
  };
  const wrongPrincipal = { ...secondary, organizer: { email: calendarId, self: false } };
  const wrongGuest = { ...secondary, attendees: [{ email: hostAddress, self: true }] };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const calendars = await call(calendarRead, { target: "calendars" });
      const calendar = (calendars.result!.calendars as { calendar: string }[])[0]!.calendar;
      const list = await call(calendarRead, { target: "events", calendar, ...windowAtIthaca });
      const event = (list.result!.events as { event: string }[])[0]!.event;
      const remove = { action: "delete", calendar, event, scope: "instance" };
      for (const name of ["organizer", "attendee", "locked"]) {
        expect(await call(calendarEvent, remove), "CALENDAR_SECONDARY_SELF_" + name).toMatchObject({
          ok: false,
          error: { reason: "event_ineligible" },
        });
      }
      expect(
        await call(calendarEvent, { ...remove, action: "update", location: "Hall" }),
        "CALENDAR_SECONDARY_RECEIPT",
      ).toMatchObject({ ok: false, error: { code: "outcome_unknown" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_calendars: { data: { calendars: [{ id: calendarId }] } },
        list_events: { data: { events: [secondary] } },
        get_event: [wrongPrincipal, wrongGuest, secondary, wrongGuest, secondary, secondary].map(
          (data) => ({ data }),
        ),
        update_event: { data: { ...wrongGuest, location: "Hall" } },
      },
    },
  );
  expect(cards).toHaveLength(2);
  expect(fake.callsOf("delete_event")).toHaveLength(0);
  expect(fake.callsOf("update_event")).toHaveLength(1);
}, 60000);

test("calendar refuses hidden RSVP audiences before approval, under lock and on confirmation", async () => {
  const cards: unknown[] = [];
  const restricted = { ...invitation, guestPermissions: { guestsCanSeeGuests: false } };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      const input = { ...rsvp, event, notification: "all" };
      for (const phase of ["initial", "locked"]) {
        expect(await call(calendarRespond, input), "CALENDAR_HIDDEN_GUESTS_" + phase).toMatchObject(
          { ok: false, error: { reason: "event_ineligible" } },
        );
      }
      expect(await call(calendarRespond, input), "CALENDAR_HIDDEN_RECEIPT").toMatchObject({
        ok: false,
        error: { code: "outcome_unknown" },
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [invitation] } },
        get_event: [restricted, invitation, restricted, invitation, invitation].map((data) => ({
          data,
        })),
        respond_to_event: {
          data: { ...acceptedReply, guestPermissions: restricted.guestPermissions },
        },
      },
    },
  );
  expect(cards).toHaveLength(2);
  expect(fake.callsOf("respond_to_event")).toHaveLength(1);
}, 60000);

test("calendar invitation requires policy coverage of the owner even when Google adds them", async () => {
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      expect(
        await call(calendarEvent, { ...createAssembly, attendees: [penelope] }),
        "CALENDAR_OWNER_POLICY",
      ).toMatchObject({ ok: false, error: { reason: "invitee_not_allowed" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy + '\n  calendar: {invite: ["penelope@example.com"]}',
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: { create_event: { data: invited } },
    },
  );
  expect(cards).toEqual([]);
  expect(fake.callsOf("create_event")).toHaveLength(0);
}, 60000);

test("calendar shows the exact prior and proposed RSVP before overwriting a comment", async () => {
  const cards: unknown[] = [];
  const original = {
    ...invitation,
    attendees: [
      { ...invitation.attendees[0], responseStatus: "declined", comment: "At dawn" },
      invitation.attendees[1],
    ],
  };
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const event = await calendarTargetHandle(call);
      expect(await call(calendarRespond, { ...rsvp, event })).toMatchObject({ ok: true });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
      scenario: {
        list_events: { data: { events: [original] } },
        get_event: [original, original].map((data) => ({ data })),
        respond_to_event: { data: acceptedReply },
      },
    },
  );
  expect(cards, "CALENDAR_RSVP_BEFORE").toMatchObject([
    {
      payload: {
        previousResponse: "declined",
        previousComment: "At dawn",
        response: rsvp.response,
        comment: rsvp.comment,
      },
    },
  ]);
  expect(fake.callsOf("respond_to_event").map((c) => c.params.arguments)).toEqual([
    {
      eventId: invitation.id,
      responseStatus: rsvp.response,
      responseComment: rsvp.comment,
      notificationLevel: "NONE",
    },
  ]);
}, 60000);

test("calendar allows a fresh edit and cancellation after guest replies but stops a reply during approval", async () => {
  const accepted = {
    ...invited,
    location: "Pier",
    attendees: [invited.attendees[0], { email: penelope, responseStatus: "accepted" }],
  };
  const edited = { ...accepted, location: "Hall" };
  const declined = {
    ...edited,
    attendees: [edited.attendees[0], { email: penelope, responseStatus: "declined" }],
  };
  const cards: unknown[] = [];
  const { fake } = await hostedTurn(
    "pi",
    async (call) => {
      const created = await call(calendarEvent, { ...createAssembly, attendees: [penelope] });
      expect(created.ok).toBe(true);
      const target = { calendar: "primary", scope: "instance", event: created.result!.event };
      expect(
        await call(calendarEvent, { ...target, action: "update", location: "Hall" }),
        "CALENDAR_AFTER_ACCEPT",
      ).toMatchObject({ ok: true, effect: "irreversible", admission: "card" });
      const cancel = () => call(calendarEvent, { ...target, action: "delete" });
      expect(await cancel(), "CALENDAR_DURING_DECLINE").toMatchObject({
        ok: false,
        error: { reason: "prepared_changed" },
      });
      expect(await cancel(), "CALENDAR_AFTER_DECLINE").toMatchObject({
        ok: true,
        admission: "card",
      });
    },
    {
      calendarScopes: calendarWrites,
      policy: invitePolicy,
      scenario: {
        create_event: { data: invited },
        get_event: [accepted, accepted, edited, declined, declined, declined].map((data) => ({
          data,
        })),
        update_event: { data: edited },
        delete_event: { data: { id: invited.id, status: "cancelled" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") cards.push(frame.input);
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toHaveLength(4);
  expect(cards[1]).toMatchObject({
    payload: {
      before: { location: "Pier" },
      after: { location: "Hall" },
      previousAttendees: [hostAddress, penelope],
    },
  });
  const digests = cards.map((card) => GOOGLE_CALENDAR_APPROVAL_SCHEMA.parse(card).payload.snapshot);
  expect(digests[2]).not.toBe(digests[3]);
  expect(fake.callsOf("update_event").map((c) => c.params.arguments)).toEqual([
    { eventId: invited.id, location: "Hall", addGoogleMeetUrl: false, notificationLevel: "NONE" },
  ]);
  expect(fake.callsOf("delete_event")).toHaveLength(1);
}, 60000);

test("calendar refuses changed journal evidence during approval even when both Google reads agree", async () => {
  const changed = { ...savedAssembly, description: "At the pier" };
  let advance: (() => void) | undefined;
  let cards = 0;
  const { fake } = await hostedTurn(
    "pi",
    async (call, _bridge, app) => {
      const created = await call(calendarEvent, createAssembly);
      expect(created.ok).toBe(true);
      // Both the old and new receipts differ from today's event. Comparing
      // just the changed flag cannot detect this replacement.
      advance = () =>
        seedServingDb(app.db, (db) =>
          db
            .query(
              "UPDATE google_inverses SET inverse_json=json_set(inverse_json,'$.result.fingerprint',?)",
            )
            .run("b".repeat(64)),
        );
      expect(
        await call(calendarEvent, {
          action: "update",
          calendar: "primary",
          scope: "instance",
          event: created.result!.event,
          location: "Hall",
        }),
        "CALENDAR_BASELINE_LOCK",
      ).toMatchObject({ ok: false, error: { reason: "prepared_changed" } });
    },
    {
      calendarScopes: calendarWrites,
      policy: writePolicy,
      scenario: {
        create_event: { data: savedAssembly },
        get_event: [changed, changed].map((data) => ({ data })),
        update_event: { data: { ...changed, location: "Hall" } },
      },
      answer(frame) {
        if (frame.type === "tool_approval_request") {
          cards++;
          advance?.();
        }
        return approveCalendar(frame);
      },
    },
  );
  expect(cards).toBe(2);
  expect(fake.callsOf("update_event")).toHaveLength(0);
}, 60000);
