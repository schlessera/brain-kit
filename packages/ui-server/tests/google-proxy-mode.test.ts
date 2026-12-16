/**
 * No Google owner under `AUTH_MODE=proxy` (#5604): each upstream user is its
 * own account (`accountScope`, `packages/ui-server/src/middleware/account-partition.ts`),
 * so `googlePrincipalKind` names none of them the owner, and the host has no
 * owner identity to bind a Google connection to.
 *
 * Through `createApp` over a connected Google home, a policy that turns Gmail
 * on, the loopback MCP fake and a counting token endpoint, so that only Google
 * authority stands between a request and Google: no route and no WebSocket
 * frame grants an upstream user Google authority or reaches Google, whatever
 * its name. Every owner route answers 403 and `/api/status` carries no
 * `google` field. The Gmail body route checks its ids and the chat before its
 * authority, so it may answer 400 or 404 first, and never succeeds. Over the
 * WebSocket, a turn's Google tool calls refuse `not_owner`, an answer to a
 * Google card in the user's own turn is ignored, and a resume replays no
 * Google read answer. Google's MCP server and token endpoint receive nothing.
 * The Google tools' rule itself is pinned by `GOOGLE_PRINCIPAL`
 * (`google-tools-host.test.ts`). Keyless, offline, Odysseus fixtures only.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  structuredGmailMessageResult,
  type GoogleError,
} from "@schlessera/brain-common/internal/google-operations";
import type { McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import { googleBrainId } from "@schlessera/brain-common/internal/google-ledger";
import {
  googleTrainingRecipientKey,
  type GoogleReadAnswered,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { createStaticBackendRegistry } from "../src/agent/backend.js";
import { ambientPrincipalId, resolvePrincipal } from "../src/db/principals.js";
import { createRecordingObservability } from "../src/observability/index.js";
import { createWsHandlers } from "../src/ws/connection.js";
import type { WSContext } from "../src/ws/clients.js";
import { until } from "../../../tests/helpers/until";
import { makeFakeBackend } from "./helpers/fake-backend.js";
import { createFixtureApp } from "./helpers/native-app-fixture.js";
import { seedServingDb } from "./helpers/serving-seed.js";
import { testServerConfig } from "./helpers/test-config.js";
import {
  createIthacaMcp,
  GOOGLE_TEST_KEY,
  googleTokenFetch,
  HALL,
  HALL_REPLY,
  ithacaMail,
  ithacaPolicy,
  seedGoogleToken,
} from "./fixtures/google-host-fixture.js";

const ROOT = resolve(import.meta.dir, "../../..");
const SESSION = "sess-ithaca-proxy";
const CARD = "proxy-google-card";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A reversible Gmail write's card, as the write engine raises one. */
const MODIFY_CARD = {
  operation: "gmail.modify",
  effect: "reversible",
  tainted: false,
  entities: ["INBOX"],
  offers: { allow_always: true, allow_for_session: false },
  payload: { message_ids: [HALL_REPLY], add_label_ids: [], remove_label_ids: ["INBOX"] },
};
/** A recorded Gmail read that returned HALL_REPLY: what the body route serves a message for. */
const READ_INPUT = { target: "message" as const, id: HALL_REPLY, view: "structured" as const };
const READ_OUTPUT = JSON.stringify({
  ok: true,
  tool: "brain_google_gmail_read",
  result: {
    kind: "message",
    ...structuredGmailMessageResult(
      ithacaMail()[`get_message ${HALL_REPLY}`]!.data as McpMessage,
      {},
    ),
  },
});

type GoogleAnswer = { ok: boolean; error?: Pick<GoogleError, "code" | "reason"> };
/** The turn's model provider, confirmed for the account below, so the training gate (#5127) lets a call through. */
const RECIPIENT = {
  kind: "model",
  backend: "claude",
  origin: "https://api.anthropic.com",
  billing: "subscription",
  vendor: "anthropic",
} satisfies GoogleTrainingModelRecipient;

/**
 * A proxy-mode app whose Google credential and policy are ready, so that only
 * Google authority stands between a request and Google. Its one backend's turn
 * calls the Google tools, records a Gmail read in the chat's history, and
 * raises a Google card that waits until `release` is called.
 */
async function proxyApp() {
  mkdirSync(join(ROOT, "tmp"), { recursive: true });
  const root = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-proxy-")));
  const homeRoot = realpathSync(mkdtempSync(join(ROOT, "tmp/odysseus-google-proxy-home-")));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(homeRoot, { recursive: true, force: true });
  });
  const brain = join(root, "brain"),
    home = join(homeRoot, "google-home");
  mkdirSync(join(brain, "context/policies"), { recursive: true });
  writeFileSync(
    join(brain, "context/policies/governance.md"),
    `---\nschema_version: 1\n${ithacaPolicy()}\n---\nIthaca's Gmail rules.\n`,
  );
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  await seedGoogleToken(home);
  const names = ["BRAIN_UI_GOOGLE_HOME", "BRAIN_UI_GOOGLE_TOKEN_KEY"] as const;
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, {
    BRAIN_UI_GOOGLE_HOME: home,
    BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY,
  });
  cleanups.push(() => {
    for (const name of names)
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
  });
  const fake = createIthacaMcp();
  cleanups.push(() => fake.stop());
  let refreshes = 0;
  const histories: Record<string, SessionHistoryMessage[]> = {};
  const tools: GoogleAnswer[] = [];
  let card: Promise<unknown> | undefined,
    release!: () => void,
    finished = false;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const backend = makeFakeBackend({
    id: "claude",
    histories,
    startTurn: async ({ bridge, inferenceRelayOrigin }) => {
      await bridge.inputSafety!.ready("claude", 1);
      inferenceRelayOrigin?.(RECIPIENT.origin, RECIPIENT.billing);
      bridge.emit({ type: "session_info", sessionId: SESSION, isNew: true });
      try {
        tools.push(
          (await bridge.google!({
            tool: "brain_google_gmail_search",
            input: { query: "from:penelope", view: "structured" },
          })) as GoogleAnswer,
          (await bridge.google!({
            tool: "brain_google_gmail_read",
            input: READ_INPUT,
          })) as GoogleAnswer,
        );
        histories[SESSION] = [
          { role: "user", content: "What did Telemachus write?", toolCalls: [] },
          {
            role: "assistant",
            content: "Telemachus sailed for Pylos.",
            toolCalls: [
              {
                id: "read-reply",
                name: "mcp__brain-ui__brain_google_gmail_read",
                input: READ_INPUT,
                output: READ_OUTPUT,
                isError: false,
              },
            ],
          },
        ];
        card = bridge.requestPermission({
          toolName: "gmail_modify",
          input: MODIFY_CARD,
          kind: "google",
          toolUseId: CARD,
        });
        await released;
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
  backend.inferenceOrigin = async () => RECIPIENT.origin;
  const wired = await createFixtureApp({
    config: testServerConfig(
      { brain, db: join(root, "ui.db") },
      { AUTH_MODE: "proxy", TRUST_PROXY: "1", PROXY_AUTH_HEADER: "x-forwarded-user" },
    ),
    observability: createRecordingObservability(),
    registry: createStaticBackendRegistry([backend], backend.id),
    googleOverrides: {
      fetch: async () => {
        refreshes++;
        return googleTokenFetch();
      },
    },
    googleMcpFetch: fake.fetch,
  });
  cleanups.push(() => wired.close());
  // A failed assertion leaves the turn waiting on its card: release it before the app closes.
  cleanups.push(() => release());
  // Nothing has asked Google for anything yet.
  expect([fake.requests.length, refreshes], "PROXY_GOOGLE_READY_QUIET").toEqual([0, 0]);
  return {
    wired,
    /** Confirms the turn's provider for the account, as the principal's own choice: every gate but authority passes. */
    confirmTraining: (principalId: string) =>
      seedServingDb(wired.db, (seeding) =>
        seeding
          .query(
            `INSERT INTO google_training_confirmations (id,brain_id,recipient_key,recipient_json,account,principal_id,confirmed_at)
      VALUES (?,?,?,?,?,?,?)`,
          )
          .run(
            "training-ithaca",
            googleBrainId(brain),
            googleTrainingRecipientKey(RECIPIENT),
            JSON.stringify(RECIPIENT),
            "odysseus@example.com",
            principalId,
            Date.now(),
          ),
      ),
    tools,
    card: () => card,
    release,
    finished: () => finished,
    sent: () => fake.requests.length + refreshes,
    request: (user: string, method: "GET" | "POST", path: string, body?: unknown) =>
      wired.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            "x-forwarded-user": user,
            ...(method === "POST" ? { "content-type": "application/json" } : {}),
          },
          ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
        }),
      ),
  };
}

/** Every Google route of the owner: Settings' reads and actions, disconnect, approvals, grants, undo. */
const OWNER_ROUTES: [method: "GET" | "POST", path: string, body?: unknown][] = [
  ["GET", "/api/google/status"],
  ["POST", "/api/google/endpoints/check", {}],
  ["POST", "/api/google/policy", { edit: { modes: { read: "ask" } }, baseHash: null }],
  ["POST", "/api/google/policy/ithaca-turn/loom-request", { approve: true }],
  ["GET", "/api/google/training-confirmations"],
  ["POST", "/api/google/training-confirmations/withdraw", { id: "loom" }],
  [
    "POST",
    "/api/google/training-confirmations/confirm",
    { recipient: { kind: "voice", provider: "gpt-live" }, account: "odysseus@example.com" },
  ],
  ["GET", "/api/google/approvals"],
  ["POST", "/api/google/approvals/revoke", { id: "loom" }],
  ["GET", "/api/google/disconnect"],
  ["POST", "/api/google/disconnect", { reviewed: [], keep: [] }],
  ["GET", `/api/sessions/${SESSION}/google/allowances`],
  ["POST", `/api/sessions/${SESSION}/google/allowances/revoke`, { id: "loom" }],
  ["GET", `/api/sessions/${SESSION}/google/read-grants`],
  ["POST", `/api/sessions/${SESSION}/google/read-grants/end`, { id: "loom" }],
  ["GET", `/api/sessions/${SESSION}/google/inverses`],
  ["POST", `/api/sessions/${SESSION}/google/inverses/undo`, { id: "loom" }],
  ["POST", `/api/sessions/${SESSION}/google/inverses/compensation`, { inverseId: "loom" }],
];
const body = (session: string, message: string) =>
  `/api/sessions/${session}/google/gmail/messages/${message}/body`;

describe("AUTH_MODE=proxy", () => {
  test("no route and no WebSocket frame grants an upstream user Google authority or reaches Google", async () => {
    const app = await proxyApp();
    // The would-be owner's name proves nothing: an upstream user is only itself.
    for (const user of ["odysseus", "penelope"]) {
      const status = await app.request(user, "GET", "/api/status");
      expect(status.status, `PROXY_STATUS_ANSWERS ${user}`).toBe(200);
      expect(
        "google" in ((await status.json()) as Record<string, unknown>),
        `PROXY_STATUS_NO_GOOGLE ${user}`,
      ).toBe(false);
    }
    const odysseus = resolvePrincipal(app.wired.db, ambientPrincipalId("proxy", "odysseus"));
    if (!odysseus) throw new Error("PROXY_PRINCIPAL_RESOLVED");
    app.confirmTraining(odysseus.id);

    // Odysseus's own chat, over the WebSocket: a turn calls the Google tools and raises a Google card.
    const frames: Record<string, unknown>[] = [];
    const handlers = createWsHandlers(app.wired.wsHost, odysseus),
      ws = {
        send: (text: string) => frames.push(JSON.parse(text) as Record<string, unknown>),
        close() {},
        readyState: 1,
      } as WSContext;
    await handlers.onOpen(undefined as never, ws);
    await handlers.onMessage(
      {
        data: JSON.stringify({
          type: "chat_message",
          text: "What did Telemachus write?",
          requestId: "proxy-request",
        }),
      } as MessageEvent,
      ws,
    );
    await until(
      () => app.wired.wsHost.coordinator.pendingApprovals.has(CARD),
      () => frames,
      30_000,
    );
    expect(app.sent(), "PROXY_TURN_REACHES_NO_GOOGLE").toBe(0);
    expect(app.tools, "PROXY_TOOLS_REFUSE_NOT_OWNER").toMatchObject([
      { ok: false, error: { code: "policy_denied", reason: "not_owner" } },
      { ok: false, error: { code: "policy_denied", reason: "not_owner" } },
    ]);
    const request = frames.find(
      (frame) => frame.type === "tool_approval_request" && frame.toolUseId === CARD,
    ) as { turnId: string } | undefined;
    if (!request) throw new Error("PROXY_CARD_SHOWN");
    let decided = false;
    void app.card()!.then(() => {
      decided = true;
    });
    const emits = spyOn(app.wired.wsHost.log, "emit");
    try {
      for (const answer of [
        { type: "tool_approval", channel: "card" },
        { type: "tool_denial", channel: "card", message: "No." },
      ])
        await handlers.onMessage(
          {
            data: JSON.stringify({ ...answer, toolUseId: CARD, turnId: request.turnId }),
          } as MessageEvent,
          ws,
        );
      expect(
        emits.mock.calls
          .map(([record]) => String(record.body))
          .filter((line) => line.includes("from a non-owner ignored")),
        "PROXY_GOOGLE_CARD_ANSWER_IGNORED",
      ).toEqual([
        "google card answer from a non-owner ignored",
        "google card denial from a non-owner ignored",
      ]);
    } finally {
      emits.mockRestore();
    }
    expect(
      [decided, app.wired.wsHost.coordinator.pendingApprovals.has(CARD)],
      "PROXY_GOOGLE_CARD_STAYS_PENDING",
    ).toEqual([false, true]);
    app.release();
    await until(
      () => app.finished() && !app.wired.isTurnActive(),
      () => frames,
      30_000,
    );

    // The chat's Gmail details: ids and the chat are checked before authority, and nothing succeeds.
    const details: [user: string, path: string, status: number, code: string][] = [
      ["odysseus", body("ithaca!", HALL_REPLY), 400, "invalid_input"],
      ["odysseus", body(SESSION, "not-a-gmail-id"), 400, "invalid_input"],
      ["penelope", body(SESSION, HALL_REPLY), 403, "forbidden"],
      // No Gmail result in the chat returned it: refused before the authority check.
      ["odysseus", body(SESSION, HALL), 404, "not_found"],
      // The chat's own recorded result: only Google authority refuses it.
      ["odysseus", body(SESSION, HALL_REPLY), 403, "policy_denied"],
    ];
    for (const [user, path, status, code] of details) {
      const response = await app.request(user, "GET", path);
      const answer = (await response.json().catch(() => null)) as {
        error?: { code?: string };
      } | null;
      expect(
        [response.status, answer?.error?.code],
        `PROXY_GMAIL_BODY_REFUSED ${user} ${path}`,
      ).toEqual([status, code]);
    }

    // A Google read answer kept for the chat is replayed to nobody here.
    const store = app.wired.wsHost.googleReadGrants!;
    const answer: GoogleReadAnswered = {
      id: "answered-loom",
      sessionId: SESSION,
      turnId: request.turnId,
      at: Date.now(),
      operation: "gmail.search",
      tool: "search_threads",
      choice: "ALLOW_ONCE",
      answeredBy: { kind: "search" },
      approval: {
        request: "read",
        operation: "gmail.search",
        tool: "search_threads",
        arguments: { query: "from:penelope" },
        choices: ["ALLOW_ONCE"],
        message: "Penelope waits at the loom",
        sessionGrant: false,
      },
    };
    await store.recordAnswer(answer);
    await store.selectAnswer(SESSION, answer.id);
    store.serveAnswer(answer.id);
    expect(
      store.answers(SESSION).map((kept) => kept.id),
      "PROXY_READ_ANSWER_KEPT",
    ).toEqual([answer.id]);
    const before = frames.length;
    await handlers.onMessage(
      { data: JSON.stringify({ type: "session_resume", sessionId: SESSION }) } as MessageEvent,
      ws,
    );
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
      30_000,
    );
    expect(
      frames.slice(before).filter((frame) => frame.type === "google_read_answered"),
      "PROXY_RESUME_REPLAYS_NO_GOOGLE_ANSWER",
    ).toEqual([]);
    const history = await app.request("odysseus", "GET", `/api/sessions/${SESSION}`);
    expect(history.status, "PROXY_HISTORY_ANSWERS").toBe(200);
    expect(
      ((await history.json()) as { googleReadAnswers?: unknown[] }).googleReadAnswers ?? [],
      "PROXY_HISTORY_NO_GOOGLE_ANSWER",
    ).toEqual([]);
    handlers.onClose({ code: 1000 } as CloseEvent, ws);

    // Every owner route refuses each upstream user, the chat's own included.
    for (const user of ["odysseus", "penelope"])
      for (const [method, path, payload] of OWNER_ROUTES) {
        const response = await app.request(user, method, path, payload);
        expect(response.status, `PROXY_GOOGLE_REFUSED ${user} ${method} ${path}`).toBe(403);
      }
    expect(app.sent(), "PROXY_GOOGLE_RECEIVED_NOTHING").toBe(0);
  }, 90_000);
});
