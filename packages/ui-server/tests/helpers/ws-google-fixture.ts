/**
 * Shared offline harness for the `ws-google-*.test.ts` suites (#4207; split from
 * `ws-google.test.ts` so hosted shards balance across workers without a tail).
 *
 * Uses the loopback fake MCP server from `packages/common/tests/support` via
 * `createApp`'s internal test seam and passes an isolated `googleOverrides.hostEnv`
 * instead of mutating `process.env.BRAIN_UI_GOOGLE_HOME`.
 */
import { prompt, type Step } from "../../../common/tests/support/google-mcp.js";
import type { ClientMessage, ServerMessage } from "@schlessera/brain-ui-sdk/protocol";
import { testPasswordHash } from "../../../../tests/helpers/test-password";
import { createAppAttachmentRoot } from "./native-app-fixture.js";
import { createNativeJournalFixture } from "./native-journal-fixture.js";
import { withCachedOrdinaryHostProbe } from "./boot-probe-cache.js";
import { seedTestUiDb } from "./seed-ui-db.js";
import { withSqliteWriterPoolForTest } from "../../src/db/write-worker.js";
import { expect } from "bun:test";
import { generateSignedCookie } from "hono/cookie";
import {
  googleTrainingRecipientKey,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { googleBrainId } from "@schlessera/brain-common/internal/google-ledger";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BackendBridge } from "@schlessera/brain-ui-sdk/server";
import * as sdk from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../../scripts/captures/core-fixture.js";
import { createApp } from "../../src/app.js";
import { testServerConfig } from "./test-config";
import { until } from "../../../../tests/helpers/until";
import { createStaticBackendRegistry } from "../../src/agent/backend.js";
import { createRecordingObservability } from "../../src/observability/index.js";
import { createWsHandlers } from "../../src/ws/connection.js";
import { resendPendingInteractive } from "../../src/ws/resend.js";
import type { WSContext } from "../../src/ws/clients.js";
import { makeFakeBackend } from "./fake-backend.js";
import { createPrincipal } from "../../src/db/principals.js";
import { queryGovernanceEvents } from "../../src/governance/events.js";
import {
  calendarCatalog,
  createIthacaMcp,
  GOOGLE_TEST_KEY,
  googleTokenFetch,
  seedGoogleToken,
  ithacaPolicy,
} from "../fixtures/google-host-fixture.js";
import { seedServingDb } from "./serving-seed.js";

export const ROOT = resolve(import.meta.dir, "../../../..");
export const SESSION = "sess-ithaca-gmail";
export const COOKIE_SECRET = "odysseus-gmail-cookie-secret-0123456789";

export type Result = {
  ok: boolean;
  tool: string;
  result?: Record<string, unknown>;
  error?: { code: string; reason: string | null; message: string };
};
export type Call = (tool: string, input: unknown) => Promise<Result>;

/**
 * The model provider each fake backend names for its turns (#5127): the exact origin its relay would forward
 * to. Its billing is unknown, as a backend with no billing classification reads.
 */
export const RECIPIENTS = {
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

/** A Google home outside every temp area (the repository's own tmp directory), mode 0700. */
function makeGoogleHome(): { home: string; cleanup: () => void } {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  // tmp-path: google/home.ts refuses Google homes inside os.tmpdir().
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-gmail-home-")));
  const home = join(root, "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  return {
    home,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * The turn script replaces the remote model. Calendar calls must still go
 * through each backend's actual registration, argument handling and reply.
 */
async function registeredCalendarCalls(
  backend: "pi" | "claude",
  brainPath: string,
  bridge: BackendBridge,
  localCleanups: Array<() => void | Promise<void>>,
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
    const { createPiBridgeTools } = await import("../../../ui-backend-pi/src/bridge-tools.js");
    const { createTurnContext } = await import("../../../ui-backend-pi/src/turn-context.js");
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
    const { createBrainUiMcpServer } =
      await import("../../../ui-backend-claude/src/ask-user-tool.js");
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
    localCleanups.push(() => client.close());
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

export async function hostedTurn(
  backendId: "pi" | "claude",
  script: (
    call: Call,
    bridge: BackendBridge,
    app: Awaited<ReturnType<typeof createApp>>,
    brain: string,
    googleHomePath: string,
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
      googleHomePath: string,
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
  const localCleanups: Array<() => void | Promise<void>> = [];
  // tmp-path: hostedTurn owns and removes this root in its own finally block.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "odysseus-host-gmail-")));
  const brain = resolve(root, "brain");
  const googleHomeDir = makeGoogleHome();
  localCleanups.push(googleHomeDir.cleanup);
  const fake = createIthacaMcp(
    options.scenario,
    undefined,
    options.calendarScopes ? calendarCatalog() : undefined,
  );
  localCleanups.push(() => fake.stop());

  let native: ReturnType<typeof createNativeJournalFixture> | undefined;
  let broker: ReturnType<ReturnType<typeof createNativeJournalFixture>["serve"]> | undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    await createFixtureBrain(ROOT, brain);
    await mkdir(resolve(brain, "context/policies"), { recursive: true });
    await writeFile(
      resolve(brain, "context/policies/governance.md"),
      `---\nschema_version: 1\n${options.policy ?? ithacaPolicy()}\n---\nIthaca's Gmail rules.\n`,
    );
    const hostEnv: NodeJS.ProcessEnv = {
      BRAIN_UI_GOOGLE_HOME: googleHomeDir.home,
      BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
    };
    await seedGoogleToken(googleHomeDir.home, options.calendarScopes, options.connectedEmail);
    let started = false,
      finished = false,
      scriptError: unknown,
      sequence = 0;
    const backend = makeFakeBackend({
      id: backendId,
      startTurn: async ({ bridge, inferenceRelayOrigin }) => {
        await bridge.inputSafety!.ready(backendId, 1);
        // As a first-party backend's relay does once it has started: the training gate's recipient origin and billing (#5550).
        inferenceRelayOrigin?.(RECIPIENTS[backendId].origin, RECIPIENTS[backendId].billing);
        bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
        started = true;
        try {
          const calendar = options.calendarScopes
            ? await registeredCalendarCalls(backendId, brain, bridge, localCleanups)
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
          await script(call, bridge, app!, brain, googleHomeDir.home);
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
    // Boot reconciliation must not create a directory during the first turn's copy (#6680).
    createAppAttachmentRoot(brain);
    native = createNativeJournalFixture(brain, root);
    broker = native.serve();
    const dbPath = resolve(root, "ui.db");
    seedTestUiDb(dbPath);
    const passwordHash = await testPasswordHash("the bow only Odysseus can string");
    const open = () =>
      withCachedOrdinaryHostProbe(() =>
        withSqliteWriterPoolForTest(() =>
          createApp({
            config: testServerConfig(
              { brain, db: dbPath },
              {
                BRAIN_UI_NATIVE_BRAIN_SOCKET: broker!.socketPath,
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
            googleOverrides: { fetch: googleTokenFetch, hostEnv },
            googleMcpFetch: fake.fetch,
          } as Parameters<typeof createApp>[0]),
        ),
      );
    app = await open();
    const sent: string[] = [];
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
    const requestId = "gmail-request";
    let refusal: Error | undefined;
    const handlers = createWsHandlers(app.wsHost, principal),
      ws = {
        send: (text: string) => {
          sent.push(text);
          const frame = JSON.parse(text) as ServerMessage;
          // A refused startup never enters the backend's finally block.
          if (!started && frame.type === "error" && frame.requestId === requestId)
            refusal ??= new Error(`${frame.code}: ${frame.message}`);
          const answer = options.answer?.(frame, () =>
            resendPendingInteractive(app!.wsHost, ws, principal.id),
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
          requestId,
        }),
      } as MessageEvent,
      ws,
    );
    await until(
      () => (finished || refusal !== undefined) && !app!.isTurnActive(),
      () => sent,
      45_000,
    );
    if (scriptError) throw scriptError;
    if (refusal) throw refusal;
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
      googleHomeDir.home,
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
    await app?.close();
    broker?.close();
    await native?.close();
    for (const cleanup of localCleanups.splice(0).reverse()) await cleanup();
    rmSync(root, { recursive: true, force: true });
  }
}

export const googleTaints = (db: Awaited<ReturnType<typeof createApp>>["db"]) =>
  queryGovernanceEvents(db, { kinds: ["taint"], limit: 20 }).filter(
    (event) => event.payload.source === "google_result",
  );

export const calendarScopes = [
  "calendar.calendarlist.readonly",
  "calendar.events.readonly",
  "calendar.events.freebusy",
].map((s) => "https://www.googleapis.com/auth/" + s);
export const calendarPolicy = ithacaPolicy().replace("[gmail]", "[calendar]");
export const calendarRead = "brain_google_calendar_read";
export const windowAtIthaca = { start: "2026-07-12T08:00:00Z", end: "2026-07-12T09:00:00Z" };
export const assembly = {
  id: "assembly-event-id",
  summary: "Ithaca assembly",
  start: { dateTime: windowAtIthaca.start },
  end: { dateTime: windowAtIthaca.end },
};
export const calendarEvent = "brain_google_calendar_event";
export const calendarWrites = [
  ...calendarScopes,
  "https://www.googleapis.com/auth/calendar.events",
];
export const writePolicy =
  calendarPolicy + "\n  operations: {calendar.event.create: allow, calendar.event.update: allow}";
export const createAssembly = {
  calendar: "primary",
  action: "create",
  title: assembly.summary,
  ...windowAtIthaca,
};
export const savedAssembly = {
  ...assembly,
  updated: "2026-07-12T07:00:00Z",
  organizer: { email: "odysseus@example.com" },
  attendees: [],
  eventType: "DEFAULT",
  status: "confirmed",
  visibility: "default",
};
export const ownerAssembly = {
  ...savedAssembly,
  organizer: { email: "odysseus@EXAMPLE.COM", self: true },
  creator: { email: "odysseus@example.com", self: true },
  attendees: undefined,
  conferenceData: {},
};
export const invitePolicy =
  writePolicy + '\n  calendar: {invite: [self, "penelope@example.com", "telemachus@example.com"]}';
export const penelope = "penelope@example.com";
export const telemachus = "telemachus@example.com";
export const hostAddress = savedAssembly.organizer.email;
export const invited = {
  ...savedAssembly,
  attendees: [{ email: hostAddress, self: true }, { email: penelope }],
};

export function approveCalendar(frame: ServerMessage): ClientMessage | undefined {
  if (frame.type === "tool_approval_request")
    return {
      type: "tool_approval",
      toolUseId: frame.toolUseId,
      turnId: frame.turnId,
      channel: "card",
      updatedInput: frame.input,
    };
}

export function calendarConfirmation() {
  const exact = prompt();
  const params = exact.inputRequests.approval_choice.params;
  Reflect.deleteProperty(params, "message");
  Reflect.deleteProperty(params.requestedSchema.properties.approval_choice, "title");
  return exact;
}

// The Calendar example in Google's Workspace MCP elicitation guide, with
// fixture text and an opaque continuation that must go back byte for byte.
export function invitationConfirmation() {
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

export const ROUTED = `${ithacaPolicy()}\nproviders: [{ paths: [journal/**], allow: [anthropic] }]`;
export const calendarRespond = "brain_google_calendar_respond";

export async function calendarTargetHandle(call: Call) {
  const list = await call(calendarRead, {
    target: "events",
    calendar: "primary",
    ...windowAtIthaca,
  });
  return (list.result!.events as { event: string }[])[0]!.event;
}

export async function calendarJournal(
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
