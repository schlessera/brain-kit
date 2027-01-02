/**
 * An account does nothing before trust (#3136): the Google routes of a real
 * local server, over a fake token endpoint and a fake MCP server that count
 * what reaches them. A trusted local server and a hosted one are the controls.
 *
 * Keyless and offline; every account, message and key here is made up.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { McpMessage } from "@schlessera/brain-common/internal/google-mcp";
import { structuredGmailMessageResult } from "@schlessera/brain-common/internal/google-operations";
import type { GoogleSettingsRead } from "@schlessera/brain-ui-sdk/protocol";

import { createStaticBackendRegistry } from "../src/agent/backend";
import { createApp, type BrainUiApp, type CreateAppOptions } from "../src/app";
import {
  createIthacaMcp,
  GOOGLE_TEST_KEY,
  googleTokenFetch,
  HALL_REPLY,
  ithacaMail,
  seedGoogleToken,
} from "./fixtures/google-host-fixture";
import { makeFakeBackend } from "./helpers/fake-backend";
import { createFixtureApp } from "./helpers/native-app-fixture";
import { seedServingDb } from "./helpers/serving-seed";
import { testServerConfig } from "./helpers/test-config";

const ODYSSEUS = "odysseus@example.com";
const SESSION = "sess-ithaca-gmail";
const BODY = `/api/sessions/${SESSION}/google/gmail/messages/${HALL_REPLY}/body`;
const CHECK = "/api/google/endpoints/check";
const CONFIRM = "/api/google/training-confirmations/confirm";
const POLICY = `---
schema_version: 1
google:
  enabled: true
  account: ${ODYSSEUS}
  services: [gmail, calendar]
---
Ithaca's Google rules.
`;
/** What each repository that is not trusted now answers in place of the account's work. */
const refusal = (reason: "pre_trust" | "identity_changed") => ({
  error: "capability_unavailable",
  capabilityId: "repository_code",
  reason,
  message: expect.any(String),
  remedy: "restart_with_trust",
});

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporary(parent: string): string {
  mkdirSync(parent, { recursive: true });
  const path = realpathSync(mkdtempSync(join(parent, "odysseus-google-trust-")));
  cleanups.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}
function repository(root: string, name: string): string {
  const brain = join(root, name);
  mkdirSync(join(brain, "context/policies"), { recursive: true });
  writeFileSync(join(brain, "context/policies/governance.md"), POLICY);
  return brain;
}

/** A server over a repository whose policy turns Google on, with a connected account and one recorded Gmail read. */
async function serve(kind: "untrusted" | "trusted" | "hosted") {
  const root = temporary(tmpdir()),
    brain = repository(root, "ithaca");
  mkdirSync(join(root, "state"));
  // google/home.ts refuses a home inside a temp area.
  const home = join(temporary(resolve(import.meta.dir, "../../../tmp")), "google-home");
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  await seedGoogleToken(home);

  const mcp = createIthacaMcp();
  cleanups.push(() => mcp.stop());
  const sent = { tokens: 0, requests: 0 };
  const hook: { onRequest?: () => void; onHistory?: () => void } = {};
  const reply = ithacaMail()[`get_message ${HALL_REPLY}`]!.data as McpMessage;
  const backend = makeFakeBackend({
    id: "claude",
    histories: {
      [SESSION]: [
        { role: "user", content: "What did Telemachus write?", toolCalls: [] },
        {
          role: "assistant",
          content: "He sails for Pylos.",
          toolCalls: [
            {
              id: "read-reply",
              name: "mcp__brain-ui__brain_google_gmail_read",
              input: { target: "message", id: HALL_REPLY, view: "content" },
              output: JSON.stringify({
                ok: true,
                tool: "brain_google_gmail_read",
                result: { kind: "message", ...structuredGmailMessageResult(reply, {}) },
              }),
              isError: false,
            },
          ],
        },
      ],
    },
  });
  const readHistory = backend.getHistory.bind(backend);
  backend.getHistory = async (sessionId) => {
    hook.onHistory?.();
    return readHistory(sessionId);
  };
  const options: CreateAppOptions = {
    config: testServerConfig(
      { brain, db: join(root, "state/ui.db") },
      kind === "hosted"
        ? {}
        : {
            BRAIN_UI_MODE: "local",
            ...(kind === "trusted" ? { BRAIN_UI_LOCAL_TRUST: brain } : {}),
          },
    ),
    registry: createStaticBackendRegistry([backend], backend.id),
    googleOverrides: {
      fetch: async () => {
        sent.tokens++;
        return googleTokenFetch();
      },
      hostEnv: { BRAIN_UI_GOOGLE_HOME: home, BRAIN_UI_GOOGLE_TOKEN_KEY: GOOGLE_TEST_KEY },
    },
    googleMcpFetch: (url, init) => {
      sent.requests++;
      hook.onRequest?.();
      return mcp.fetch(url, init);
    },
  };
  const app: BrainUiApp = await (kind === "hosted"
    ? createFixtureApp(options)
    : createApp(options));
  cleanups.push(() => app.close());
  seedServingDb(app.db, (db) =>
    db
      .query(
        "INSERT INTO sessions (id,title,created_at,last_active_at,backend_id) VALUES (?,'Pylos',1,1,'claude')",
      )
      .run(SESSION),
  );
  const get = (path: string) => app.fetch(new Request(`http://localhost${path}`));
  /** `onBody` runs once the route reads the body, after everything that decides on the request alone. */
  const post = (path: string, body: unknown, onBody?: () => void) =>
    app.fetch(
      new Request(`http://localhost${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
          host: "localhost",
        },
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              onBody?.();
              controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
      }),
    );
  return {
    app,
    brain,
    root,
    sent,
    hook,
    get,
    post,
    async status() {
      const response = await get("/api/google/status");
      expect(response.status).toBe(200);
      return (await response.json()) as GoogleSettingsRead;
    },
    /** The check a status read starts has answered. */
    async settled() {
      for (;;) {
        const read = await this.status();
        if (!read.checking) return read;
        await Bun.sleep(5);
      }
    },
    confirm: (onBody?: () => void) =>
      post(
        CONFIRM,
        { recipient: { kind: "voice", provider: "gpt-live" }, account: ODYSSEUS },
        onBody,
      ),
    async confirmations() {
      const response = await get("/api/google/training-confirmations");
      return ((await response.json()) as { confirmations: unknown[] }).confirmations.length;
    },
    /** Another repository takes the brain's place, with the same policy. */
    replace() {
      const other = repository(root, "impostor");
      renameSync(brain, `${brain}-moved`);
      renameSync(other, brain);
    },
  };
}
const answer = async (response: Response) => ({
  status: response.status,
  cache: response.headers.get("cache-control"),
  body: (await response.json()) as unknown,
});
const refused = (reason: "pre_trust" | "identity_changed") => ({
  status: 503,
  cache: "private, no-store",
  body: refusal(reason),
});
const UNCHECKED = [
  ["gmail", "unchecked", null],
  ["calendar", "unchecked", null],
];
const states = (read: GoogleSettingsRead) =>
  read.endpoints.map(({ service, state, checkedAt }) => [service, state, checkedAt]);

describe("before the repository is trusted", () => {
  test("the status read shows the account and the policy file, says why nothing is checked, and sends nothing", async () => {
    const server = await serve("untrusted");
    // Twice: the first read of a process is the one that owes every endpoint a check.
    const first = await server.status(),
      later = await server.settled();
    expect(server.sent, "NOTHING_SENT_BEFORE_TRUST").toEqual({ tokens: 0, requests: 0 });
    for (const read of [first, later]) {
      expect(read.checking, "NO_CHECK_BEFORE_TRUST").toBe(false);
      expect(read.refusal, "STATUS_SAYS_WHY").toEqual(refusal("pre_trust") as never);
      expect(states(read)).toEqual(UNCHECKED);
      expect(read.account).toMatchObject({ state: "available", email: ODYSSEUS });
      expect(read.policy).toMatchObject({ valid: true, enabled: true, account: ODYSSEUS });
    }
  });

  test("the account is checked on its own, never against the account the repository names", async () => {
    const server = await serve("untrusted");
    writeFileSync(
      join(server.brain, "context/policies/governance.md"),
      POLICY.replace(ODYSSEUS, "antinous@example.com"),
    );
    const read = await server.status();
    expect(read.account, "HOST_ACCOUNT_ONLY").toMatchObject({
      state: "available",
      reason: null,
      email: ODYSSEUS,
    });
    expect(server.sent).toEqual({ tokens: 0, requests: 0 });
  });

  test.each([
    ["an endpoint check", (server, reached) => server.post(CHECK, {}, reached)],
    [
      "a recorded message's body",
      (server, reached) => {
        server.hook.onHistory = reached;
        return server.get(BODY);
      },
    ],
    ["a voice confirmation", (server, reached) => server.confirm(reached)],
  ] satisfies [
    string,
    (
      server: Awaited<ReturnType<typeof serve>>,
      reached: () => void,
    ) => Response | Promise<Response>,
  ][])("%s is refused before any effect", async (_name, ask) => {
    const server = await serve("untrusted");
    let reached = 0;
    const response = await ask(server, () => void reached++);
    expect(reached, "REFUSED_BEFORE_THE_ROUTE_READS").toBe(0);
    expect(
      { ...server.sent, confirmations: await server.confirmations() },
      "NO_EFFECT_BEFORE_TRUST",
    ).toEqual({ tokens: 0, requests: 0, confirmations: 0 });
    expect(await answer(response), "REFUSED_BEFORE_TRUST").toEqual(refused("pre_trust"));
  });

  test("what the owner takes back stays open: withdrawing, revoking and the disconnect", async () => {
    const server = await serve("untrusted");
    const withdrawn = await server.post("/api/google/training-confirmations/withdraw", {
      id: "nothing",
    });
    expect(withdrawn.status).toBe(200);
    for (const path of ["/api/google/approvals", "/api/google/disconnect"])
      expect((await server.get(path)).status, path).toBe(200);
    expect(server.sent).toEqual({ tokens: 0, requests: 0 });
    expect(
      (await server.post("/api/google/disconnect", { reviewed: [], keep: [] })).status,
      "THE_OWNER_CAN_ALWAYS_DISCONNECT",
    ).toBe(200);
  });
});

describe.each([["trusted"], ["hosted"]] as const)("a %s server", (kind) => {
  test("starts the check a status read owes, checks again, serves the body and takes the confirmation", async () => {
    const server = await serve(kind);
    const first = await server.status();
    expect(first.checking, "THE_READ_STARTS_THE_CHECK").toBe(true);
    expect("refusal" in first).toBe(false);
    const read = await server.settled();
    expect(states(read).map(([service, state]) => [service, state])).toEqual([
      ["gmail", "answered"],
      ["calendar", "answered"],
    ]);
    expect(server.sent.requests).toBe(2);

    const checked = await answer(await server.post(CHECK, {}));
    expect(checked).toMatchObject({
      status: 200,
      body: { endpoints: [{ state: "answered" }, { state: "answered" }] },
    });
    expect(server.sent.requests).toBe(4);
    expect(await answer(await server.get(BODY))).toMatchObject({
      status: 200,
      body: { message_id: HALL_REPLY, body_text: "I will sail for Pylos." },
    });
    expect((await server.confirm()).status).toBe(200);
    expect(await server.confirmations()).toBe(1);
  });
});

describe("when another directory takes the trusted repository's place", () => {
  test("the status withholds what was found for the old one, and nothing more is sent", async () => {
    const server = await serve("trusted");
    await server.settled();
    const before = { ...server.sent };
    server.replace();

    const read = await server.status();
    expect(read.refusal, "STATUS_SAYS_WHY").toEqual(refusal("identity_changed") as never);
    expect(states(read), "OLD_RESULTS_WITHHELD").toEqual(UNCHECKED);
    expect(read.checking).toBe(false);
    for (const response of [
      await server.post(CHECK, {}),
      await server.get(BODY),
      await server.confirm(),
    ])
      expect(await answer(response)).toEqual(refused("identity_changed"));
    expect(await server.confirmations()).toBe(0);
    expect(server.sent).toEqual(before);
  });

  test("a request admitted before the change has no effect after it", async () => {
    for (const ask of [
      (server) => server.post(CHECK, {}, server.replace),
      (server) => server.confirm(server.replace),
      (server) => {
        server.hook.onHistory = server.replace;
        return server.get(BODY);
      },
    ] satisfies ((server: Awaited<ReturnType<typeof serve>>) => Response | Promise<Response>)[]) {
      const server = await serve("trusted");
      const response = await ask(server);
      expect(
        { ...server.sent, confirmations: await server.confirmations() },
        "NO_EFFECT_AFTER_THE_CHANGE",
      ).toEqual({ tokens: 0, requests: 0, confirmations: 0 });
      expect(await answer(response)).toEqual(refused("identity_changed"));
    }
  });

  test("a check already running sends no further request and keeps nothing it found", async () => {
    const server = await serve("trusted");
    server.hook.onRequest = () => {
      server.hook.onRequest = undefined;
      server.replace();
    };
    const response = await server.post(CHECK, {});
    expect(server.sent.requests, "NO_FURTHER_REQUEST").toBe(1);
    expect(await answer(response), "RUNNING_CHECK_STOPS").toEqual(refused("identity_changed"));
  });

  test("a check a status read started stops the same way", async () => {
    const server = await serve("trusted");
    server.hook.onRequest = () => {
      server.hook.onRequest = undefined;
      server.replace();
    };
    expect((await server.status()).checking).toBe(true);
    const read = await server.settled();
    expect(server.sent.requests, "NO_FURTHER_REQUEST").toBe(1);
    expect(read.refusal).toMatchObject({ reason: "identity_changed" });
  });
});
