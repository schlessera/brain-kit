/** One browser origin spans several account databases in these two suites. */
import { expect } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { createFixtureApp as createApp } from "../../../ui-server/tests/helpers/native-app-fixture.js";
import { testServerConfig } from "../../../ui-server/tests/helpers/test-config.js";
import { png } from "../../../ui-server/tests/helpers/markup-images.js";

export const PASSWORD = "the bow only Odysseus can string";
export const SESSION = "odysseus-ithaca";
export const SECOND_SESSION = "odysseus-pylos";
export const DRAFT = "Penelope weaves the shroud by day and unpicks it by night";

// A long conversation, so the transcript scrolls and its place means something.
export const transcript: SessionHistoryMessage[] = Array.from({ length: 24 }, (_, i) => ({
  role: i % 2 === 0 ? "user" : "assistant",
  content:
    i % 2 === 0
      ? `Question ${i / 2 + 1}: which harbour after Aeolus' island?`
      : `Answer ${(i + 1) / 2}. ${"The winds were loosed from the bag, and the ships were driven back past every headland they had rounded. ".repeat(6)}`,
  toolCalls: [],
}));

export async function writeAccountAssets(repo: string, assets: string, scratch: string) {
  await writeFile(
    resolve(assets, "index.html"),
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
  );
  for (const [file, pkg] of [
    ["kit.css", "ui-kit"],
    ["app.css", "ui-react"],
  ]) {
    await writeFile(
      resolve(assets, file!),
      await readFile(resolve(repo, `packages/${pkg}/dist/styles.css`)),
    );
  }
  await writeFile(
    resolve(scratch, "shroud.png"),
    png(64, 64, { alpha: false, fill: [200, 180, 120], level: 6 }),
  );
}

/** Signs in from the page itself, so the browser keeps the cookie as it would after the login form. */
export async function signInToHost(page: Page, origin: string) {
  if (!page.url().startsWith(origin)) await page.goto(`${origin}/api/health`);
  const status = await page.evaluate(
    async (password) =>
      (
        await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ password }),
        })
      ).status,
    PASSWORD,
  );
  expect(status).toBe(200);
}

export type Host = {
  app: Awaited<ReturnType<typeof createApp>>;
  server: ReturnType<typeof Bun.serve>;
};

type Websocket = Host["app"]["websocket"];
type SocketData = Parameters<NonNullable<Websocket["open"]>>[0]["data"];

export async function startAccountHost(options: {
  brain: string;
  assets: string;
  db: string;
  port: number;
  passwordHash: string;
  cookieSecret: string;
  sessions: readonly string[];
  sessionTitle?: () => string;
  listedAt?: number;
  history?: SessionHistoryMessage[];
  /** In place of the turn that ends at once in the chat it was sent to. */
  startTurn?: AgentBackend["startTurn"];
  afterFetch?: (req: Request, response: Response) => Promise<Response>;
  /** What one suite adds to the scripted backend. */
  extendBackend?: (backend: AgentBackend) => AgentBackend;
  /** Runs before the host sees a request, so a suite can hold it. */
  beforeFetch?: (req: Request) => Promise<void> | void;
  /** Wraps the host's socket handlers, so a suite can count or drop connections. */
  extendWebsocket?: (websocket: Websocket) => Bun.WebSocketHandler<SocketData>;
}): Promise<Host> {
  const { brain, db, assets, port, passwordHash, cookieSecret, sessions } = options;
  const { beforeFetch, afterFetch } = options;
  const scripted: AgentBackend = {
    id: "local-scripted",
    bridgeToolPrefix: "",
    capabilities: {
      resume: true,
      permissions: false,
      thinking: false,
      attachments: true,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "local-scripted", label: "Local fixture" }],
    listSessions: async () =>
      sessions.map((id) => ({
        id,
        title: id === SESSION ? (options.sessionTitle?.() ?? "Winds of Aeolus") : "The harbour at Pylos",
        createdAt: 1,
        lastActiveAt: options.listedAt ?? Date.now(),
        totalCostUsd: 0,
        numTurns: 12,
      })),
    getHistory: async () => structuredClone(options.history ?? transcript),
    async startTurn(turn) {
      if (options.startTurn) return options.startTurn(turn);
      const { bridge, sessionId } = turn;
      bridge.emit({ type: "session_info", sessionId: sessionId ?? SESSION, isNew: false });
      bridge.emit({
        type: "result",
        sessionId: sessionId ?? SESSION,
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      });
    },
  };
  const backend = options.extendBackend?.(scripted) ?? scripted;
  const app = await createApp({
    config: testServerConfig(
      { brain, db },
      {
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: passwordHash,
        COOKIE_SECRET: cookieSecret,
      },
    ),
    staticRoot: assets,
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    turnTimeoutMs: 60_000,
  });
  // The same port every time: one origin, so one IndexedDB, as one browser sees one host replaced by another.
  try {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      fetch:
        beforeFetch || afterFetch
          ? async (req, server) => {
              await beforeFetch?.(req);
              const response = await app.fetch(req, server);
              return response && afterFetch ? afterFetch(req, response) : response;
            }
          : app.fetch,
      websocket: options.extendWebsocket?.(app.websocket) ?? app.websocket,
    });
    return { app, server };
  } catch (error) {
    await app.close();
    throw error;
  }
}

export async function stopHost(h: Host | undefined) {
  if (!h) return;
  h.server.stop(true);
  h.app.cancelActiveTurns();
  await h.app.close();
}
