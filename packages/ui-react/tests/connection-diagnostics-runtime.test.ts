/**
 * The connection evidence of #577 in real Chrome against the real host: the
 * mounted app, its own socket client and its own probe. Faults are real: the
 * host refuses the upgrade, cuts the socket without a close frame, withholds
 * its pongs, or stops listening, and Chrome goes offline. Hiding and freezing
 * the page go through the document's own events.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import { until } from "../../../tests/helpers/until";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import * as workerHost from "../../ui-server/src/agent/worker-host.js";
import type { ConnectionMetrics } from "../src/lib/connection-metrics.js";
import type { ConnectionLogSnapshot } from "../src/stores/connection-log.js";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";

const executablePath = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((path) => path && statSync(path, { throwIfNoEntry: false })?.isFile());
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("Connection-diagnostics runtime proof requires real Chrome");
if (!executablePath)
  console.warn(
    "SKIPPING connection-diagnostics runtime proof: no Chrome; connection evidence is unverified locally.",
  );

const repo = resolve(import.meta.dir, "../../..");
const hook = runtimeHookPhases("connection-diagnostics-runtime");
const SESSION = "odysseus-voyage";
const LETTER = "Penelope still weaves by day at Ithaca.";
/**
 * The conversation a test starts from the page itself, with a turn that runs until told. Each has
 * an id of its own: under one id the host would name its turns as it named an earlier test's.
 */
let winds = 0;
let WIND = "";
const transcripts = new Map<string, SessionHistoryMessage[]>([
  [
    SESSION,
    [
      { role: "user", content: "What news from home?", toolCalls: [] },
      { role: "assistant", content: LETTER, toolCalls: [] },
    ],
  ],
]);
type App = Awaited<ReturnType<typeof createApp>>;
type HostSocket = Bun.ServerWebSocket<
  App["websocket"] extends Bun.WebSocketHandler<infer Data> ? Data : never
>;
let browser: Browser | undefined;
let app: App | undefined;
let server: Bun.Server<HostSocket["data"]> | undefined;
let scratch: string | undefined;
let origin = "";
let port = 0;
const sockets = new Set<HostSocket>();
/** What the host does wrong right now. `history` holds back every replay until it settles. */
const fault: {
  refuse: boolean;
  silent: boolean;
  /** Accept each upgrade, then close it for the connection limit. */
  full?: boolean;
  /** Answer the probe with this status. */
  probe?: number;
  /** Answer the authenticated status with this body. */
  status?: unknown;
  history?: Promise<void>;
  /** Hold every replay back until it is let go on its own, by its place here. */
  steps?: Array<() => void>;
  /** Fail every read of a stored conversation. */
  unreadable?: boolean;
  /** Keep a turn's message out of the stored conversation until the turn ends. */
  unsaved?: boolean;
  /** Fail a turn at its end, and keep only its message. */
  storm?: boolean;
} = {
  refuse: false,
  silent: false,
};
/** Reads of a stored conversation that wait and that were answered, and the running turn's end. */
let waiting = 0;
let replays = 0;
let endTurn: (() => void) | undefined;
/** The running turn reports what it does, then says a little more. */
let work: (() => void) | undefined;
/** The running turn reports an error and goes on. */
let complain: (() => void) | undefined;
function hold() {
  const { promise, resolve } = Promise.withResolvers<void>();
  fault.history = promise;
  return () => {
    fault.history = undefined;
    resolve();
  };
}

function listen() {
  const { websocket: handlers, fetch } = app!;
  server = Bun.serve<HostSocket["data"]>({
    hostname: "127.0.0.1",
    port,
    fetch: (request, server) =>
      fault.refuse && request.headers.get("upgrade")
        ? new Response("The harbour is closed", { status: 503 })
        : fault.probe && new URL(request.url).pathname === "/api/vpn-check"
          ? Response.json({ error: "Not from here" }, { status: fault.probe })
          : fault.status && new URL(request.url).pathname === "/api/status"
            ? Response.json(fault.status)
            : fetch(request, server),
    websocket: {
      ...handlers,
      open(ws) {
        if (fault.full) return ws.close(4008, "Connection limit reached");
        sockets.add(ws);
        return handlers.open?.(ws);
      },
      message(ws, raw) {
        if (fault.silent && JSON.parse(String(raw)).type === "ping") return;
        return handlers.message(ws, raw as string);
      },
      close(ws, code, reason) {
        sockets.delete(ws);
        return handlers.close?.(ws, code, reason);
      },
    },
  });
  port = server.port!;
  origin = `http://127.0.0.1:${port}`;
}

beforeAll(async () => {
  if (!executablePath) return;
  const [out, err, code] = await runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook);
  if (code !== 0) throw new Error(`Diagnostics fixture build failed (${code}): ${out}\n${err}`);
  scratch = await mkdtemp(resolve(tmpdir(), "odysseus-diagnostics-"));
  const brain = resolve(scratch, "brain");
  await hook.phase("fixture-brain", () => createFixtureBrain(repo, brain));
  const assets = resolve(scratch, "client");
  await mkdir(assets);
  const bundle = Bun.spawn(
    [
      process.execPath,
      "-e",
      'const result = await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:{entry:"client.js",chunk:"[name]-[hash].js"},splitting:true}); if(!result.success){console.error(result.logs);process.exit(1);}',
      resolve(import.meta.dir, "fixtures/connection-diagnostics-client.tsx"),
      assets,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  const [bundleOut, bundleErr, bundleCode] = await hook.child("client-build", bundle);
  if (bundleCode !== 0)
    throw new Error(`Diagnostics client build failed (${bundleCode}): ${bundleOut}\n${bundleErr}`);
  await writeFile(
    resolve(assets, "index.html"),
    '<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
  );
  for (const [file, pkg] of [
    ["kit.css", "ui-kit"],
    ["app.css", "ui-react"],
  ])
    await writeFile(
      resolve(assets, file!),
      await readFile(resolve(repo, `packages/${pkg}/dist/styles.css`)),
    );
  const backend: AgentBackend = {
    id: "diagnostics-scripted",
    bridgeToolPrefix: "",
    capabilities: {
      resume: true,
      permissions: false,
      thinking: false,
      attachments: false,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "diagnostics-scripted", label: "Local fixture" }],
    listSessions: async () => [
      {
        id: SESSION,
        title: "The voyage home",
        createdAt: Date.parse("2026-07-12T08:00:00Z"),
        lastActiveAt: Date.parse("2026-07-12T09:00:00Z"),
        totalCostUsd: 0,
        numTurns: 1,
      },
    ],
    getHistory: async (sessionId) => {
      if (fault.history) {
        waiting++;
        await fault.history.finally(() => waiting--);
      }
      const { steps } = fault;
      if (steps) await new Promise<void>((go) => steps.push(go));
      if (fault.unreadable) throw new Error("The tablet is lost");
      replays++;
      const stored = transcripts.get(sessionId) ?? [];
      return structuredClone(fault.unsaved && endTurn ? stored.slice(0, -2) : stored);
    },
    async startTurn({ prompt, bridge, sessionId: resumed }) {
      if (!resumed) WIND = `odysseus-wind-${++winds}`;
      bridge.emit({ type: "session_info", sessionId: WIND, isNew: !resumed });
      const answer: SessionHistoryMessage = { role: "assistant", content: "", toolCalls: [] };
      transcripts.set(WIND, [
        ...(resumed ? transcripts.get(WIND)! : []),
        { role: "user", content: prompt.split("\n", 1)[0]!, toolCalls: [] },
        answer,
      ]);
      const say = (text: string) => {
        answer.content += text;
        bridge.emit({ type: "text_delta", sessionId: WIND, text });
      };
      const ended = new Promise<void>((done) => (endTurn = done));
      work = () => {
        bridge.emit({
          type: "status",
          status: "tool_executing",
          sessionId: WIND,
          detail: "Reading the winds",
        });
        say("East by north. ");
      };
      complain = () =>
        bridge.emit({
          type: "error",
          code: "BACKEND_ERROR",
          message: "The log line broke",
          sessionId: WIND,
        });
      say(resumed ? "The tide turns. " : "The wind turns. ");
      await ended;
      endTurn = work = complain = undefined;
      if (fault.storm) {
        transcripts.set(WIND, transcripts.get(WIND)!.slice(0, -1));
        bridge.emit({
          type: "result",
          sessionId: WIND,
          outcome: "error",
          durationMs: 0,
          numTurns: 1,
          isError: true,
          failure: { errorClass: "overloaded", message: "A storm off Scylla" },
        });
        return;
      }
      say(resumed ? "The harbour is near." : "Ithaca is in sight.");
      bridge.emit({
        type: "result",
        sessionId: WIND,
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      });
    },
  };
  app = await hook.phase("host-start", () =>
    createApp({
      config: testServerConfig({ brain, db: resolve(scratch!, "ui.db") }),
      staticRoot: assets,
      registry: createStaticBackendRegistry([backend], backend.id),
      observability: createRecordingObservability(),
    }),
  );
  listen();
  browser = await hook.phase("chrome-launch", () =>
    launchTestBrowser(chromium, {
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      timeout: 120_000,
    }),
  );
}, 240_000);

afterAll(() =>
  hook.phase("cleanup", async () => {
    await browser?.close();
    server?.stop(true);
    await app?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }),
);

type Seen = ConnectionLogSnapshot["events"][number];
type Probe = {
  log(): ConnectionLogSnapshot;
  metrics(): {
    metrics: ConnectionMetrics;
    totals: { counts: string; down: string; recovery: string };
    outages: string[][];
  };
  clear(): void;
  select(sessionId: string): void;
  activate(sessionId: string): void;
  settings(tab?: "devices" | "appearance"): void;
  dispose(): void;
  hide(hidden: boolean): void;
  copies(): string[];
  freeze(frozen: boolean): void;
};
const probe = <T>(page: Page, fn: (p: Probe) => T) =>
  page.evaluate(`(${fn.toString()})(window.__diagnostics)`) as Promise<T>;
const log = (page: Page) => probe(page, (p) => p.log());

/** Wait until the newest matching event after `seq` exists, and return it. */
async function event(page: Page, type: Seen["type"], after = 0): Promise<Seen> {
  const found = await page.waitForFunction(
    ({ type, after }) =>
      (window as unknown as { __diagnostics: Probe }).__diagnostics
        .log()
        .events.find((event) => event.type === type && event.seq > after),
    { type, after },
  );
  return (await found.jsonValue()) as Seen;
}
const last = async (page: Page) => (await log(page)).events.at(-1)?.seq ?? 0;

/**
 * Two frames of the page, then a request of the test's own. Once that is answered, whatever the
 * page asked for before it has been seen. Returns its URL.
 */
const mark = (page: Page) =>
  page.evaluate(async () => {
    for (let frame = 0; frame < 2; frame++) await new Promise(requestAnimationFrame);
    const url = new URL("/kit.css?mark", location.href).href;
    await (await fetch(url, { cache: "no-store" })).arrayBuffer();
    return url;
  });
/**
 * Follows every request of a page from its first. The result waits for the app's own reads: the
 * storage guidance, which the shell asks for only after its first frames and a chunk, then every
 * answer, until a mark finds that the page asked for nothing more.
 */
function traffic(page: Page) {
  const open = new Set<object>();
  let count = 0;
  let guidance = false;
  page.on("request", (request) => {
    count++;
    open.add(request);
    guidance ||= new URL(request.url()).pathname === "/api/storage/guidance";
  });
  page.on("requestfinished", (request) => open.delete(request));
  page.on("requestfailed", (request) => open.delete(request));
  // The app may leave the body of a refusal unread, and such a request never finishes.
  page.on("response", (response) => {
    if (!response.ok()) open.delete(response.request());
  });
  return async () => {
    await until(() => guidance, "the storage guidance asked for", 20_000);
    for (let expected = -1; expected !== count;) {
      await until(() => open.size === 0, "every request answered", 20_000);
      expected = count + 1;
      await mark(page);
    }
  };
}

/**
 * The app with an open socket and an answered probe, in a page of its own. `settled` waits until
 * the page has no request left to make by itself, for a test that then counts requests.
 */
async function withPage(
  run: (page: Page, settled: () => Promise<void>) => Promise<void>,
  options = {},
) {
  const context = await browser!.newContext(options);
  try {
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(watchdogMs(20_000));
    await context.setOffline(false);
    expect(await page.evaluate(() => navigator.onLine)).toBe(true);
    const settled = traffic(page);
    await page.goto(origin);
    await page.waitForFunction("window.__diagnostics");
    await event(page, "open");
    await event(page, "host");
    await run(page, settled);
  } finally {
    fault.refuse = fault.silent = fault.full = false;
    fault.probe = undefined;
    fault.status = undefined;
    fault.history = undefined;
    fault.unsaved = fault.unreadable = fault.storm = undefined;
    for (const go of fault.steps?.splice(0) ?? []) go();
    fault.steps = undefined;
    endTurn?.();
    endTurn = undefined;
    await context.close();
  }
}
/** Another client of this account, whose socket no fault touches. */
let ally: HostSocket | undefined;
/** Cut every socket the page holds, without a close frame. */
const cut = () => {
  for (const socket of [...sockets]) if (socket !== ally) socket.terminate();
};
/** Another client of this account, connected before the page loses its socket. */
async function anotherClient() {
  const before = new Set(sockets);
  const socket = new WebSocket(`${origin.replace("http", "ws")}/ws`);
  await until(() => socket.readyState === WebSocket.OPEN, "the other client", 20_000);
  ally = [...sockets].find((one) => !before.has(one))!;
  const send = (text: string) =>
    socket.send(JSON.stringify({ type: "chat_message", text, sessionId: WIND }));
  return {
    send,
    /** Ask in the wind conversation, and wait for the turn to run. */
    async ask(text: string) {
      send(text);
      await until(() => endTurn !== undefined, "the other client's turn", 20_000);
    },
    leave() {
      ally = undefined;
      socket.close();
    },
  };
}
/** How many replays the host has ended on the page's sockets from now on. */
function closings(page: Page) {
  let seen = 0;
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      if (/"detail":"Session (in progress|loaded)"/.test(String(payload))) seen++;
    }),
  );
  return (count: number) => until(() => seen >= count, `${count} replays ended`, 20_000);
}
/** Until the page has received an error with this code, from now on. */
function errors(page: Page) {
  const seen = new Set<string>();
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => {
      const frame = JSON.parse(String(payload)) as { type: string; code: string };
      if (frame.type === "error") seen.add(frame.code);
    }),
  );
  return (code: string) =>
    until(() => seen.has(code), `${code}, not only ${[...seen].join()}`, 20_000);
}
/**
 * From the next page load, the host does not learn that this page resumes its chat itself. As one
 * from before #6278, it then sends the history of the running turn unasked, beside the page's own.
 */
const beforeExplicitResume = (page: Page) =>
  page.addInitScript(() => {
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(String(url).replace(/[?&]explicitResume=1$/, ""), protocols);
      }
    };
  });
/**
 * Follows the page's digests from now on. The result waits until each has been read, so the
 * page has the proof of the rows it holds (#6277) before its next connection.
 */
async function proofs(page: Page) {
  await page.evaluate(() => {
    const real = crypto.subtle.digest.bind(crypto.subtle);
    const seen: Promise<unknown>[] = [];
    crypto.subtle.digest = (...args) => {
      const hash = real(...args);
      seen.push(hash);
      return hash;
    };
    Object.assign(window, {
      async __proven() {
        for (let count = -1; count !== seen.length;) {
          count = seen.length;
          await Promise.allSettled(seen);
          await new Promise((done) => setTimeout(done));
        }
        return seen.length;
      },
    });
  });
  return () => page.evaluate("window.__proven()");
}
/** The page loses its socket, and another client starts a turn before it is back. */
async function turnDuringOutage(page: Page, run: (from: number) => Promise<void>) {
  await openWind(page);
  const other = await anotherClient();
  try {
    const from = await last(page);
    fault.refuse = true;
    cut();
    await event(page, "closed", from);
    await other.ask("And the tide?");
    await run(from);
  } finally {
    other.leave();
  }
}
/** A finished conversation in view, started from the page. */
async function openWind(page: Page) {
  const composer = page.locator("textarea[data-composer]");
  await composer.fill("Which way does the wind blow?");
  await composer.press("Enter");
  await page.getByText("The wind turns.").waitFor();
  endTurn!();
  await page.getByText("Ithaca is in sight.").waitFor();
  await inSync(page);
}
/** The voyage opened from the page, and ready. */
async function openVoyage(page: Page) {
  await page.evaluate((id) => {
    const probe = (window as unknown as { __diagnostics: Probe }).__diagnostics;
    probe.activate(id);
    probe.select(id);
  }, SESSION);
  await page.getByText(LETTER).waitFor();
  await inSync(page);
}
const inSync = (page: Page) =>
  page.waitForFunction(
    () =>
      (window as unknown as { __diagnostics: Probe }).__diagnostics.log().live.session === "ready",
  );
const recovery = async (page: Page) =>
  (await probe(page, (p) => p.metrics())).metrics.outages.at(-1)?.recovery;
/** Until the host holds a replay back. */
const held = () => until(() => waiting > 0, "a replay asked for", 20_000);
const readies = async (page: Page, after: number) =>
  (await log(page)).events.filter(
    (e) => e.seq > after && e.type === "session" && e.state === "ready",
  );

describe.skipIf(!executablePath)("session readiness in the mounted app", () => {
  test("a delayed replay keeps the recovery open, and a lost one never ends it", () =>
    withPage(async (page) => {
      await openVoyage(page);
      const from = await last(page);
      let release = hold();
      try {
        cut();
        const opened = await event(page, "open", from);
        await held();
        // The host answers the probe and the socket is open; nothing is ready.
        expect(await log(page)).toMatchObject({
          host: { status: "connected" },
          live: { transport: "open", session: "resync" },
        });
        expect(await recovery(page)).toEqual({ state: "pending" });
        // The replay is lost with its socket: the host finishes it for nobody.
        cut();
        await event(page, "open", opened.seq);
        release();
        release = hold();
        await held();
        expect((await log(page)).live.session).toBe("resync");
        expect(await readies(page, from)).toEqual([]);
        release();
        await inSync(page);
        const ready = await readies(page, from);
        expect(ready).toHaveLength(1);
        const { metrics } = await probe(page, (p) => p.metrics());
        expect(metrics.disconnects).toBe(2);
        const losses = (await log(page)).events.filter((e) => e.seq > from && e.type === "closed");
        for (const [i, loss] of losses.entries())
          expect(metrics.outages[i]!.recovery).toMatchObject({
            state: "measured",
            ms: expect.closeTo(ready[0]!.mono - loss.mono, 3),
          });
      } finally {
        release();
      }
    }));

  test("a running turn is not ready at its reattach, only after the replay that follows its end", () =>
    withPage(async (page) => {
      const composer = page.locator("textarea[data-composer]");
      await composer.fill("Which way does the wind blow?");
      await composer.press("Enter");
      await page.getByText("The wind turns.").waitFor();
      const from = await last(page);
      const before = replays;
      cut();
      await event(page, "open", from);
      await until(() => replays > before, "the reattach's replay", 20_000);
      await page.getByText("The wind turns.").waitFor();
      const release = hold();
      try {
        endTurn!();
        await held();
        await page.getByText("Ithaca is in sight.").waitFor();
        expect((await log(page)).live.session).toBe("resync");
        expect(await recovery(page)).toEqual({ state: "pending" });
      } finally {
        release();
      }
      await inSync(page);
      expect(await readies(page, from)).toHaveLength(1);
      expect(await recovery(page)).toMatchObject({ state: "measured", atLeast: false });
    }));

  test("a turn begun during the outage is ready only after the replay that follows its end", () =>
    withPage((page) =>
      turnDuringOutage(page, async (from) => {
        fault.unsaved = true;
        const ended = closings(page);
        fault.refuse = false;
        // The snapshot of the running turn, and the answer to the page's resume.
        await ended(2);
        work!();
        await page.getByText("East by north.").waitFor();
        expect(await page.getByText("The tide turns.").count(), "said to nobody here").toBe(0);
        expect((await log(page)).live.session).toBe("resync");
        expect(await recovery(page)).toEqual({ state: "pending" });
        const release = hold();
        try {
          endTurn!();
          await held();
          await page.getByText("The harbour is near.").waitFor();
          expect(await readies(page, from)).toEqual([]);
        } finally {
          release();
        }
        await inSync(page);
        await page.getByText("The tide turns.").waitFor();
        await ended(3);
        const ready = await readies(page, from);
        expect(ready).toHaveLength(1);
        const loss = (await log(page)).events.find((e) => e.seq > from && e.type === "closed")!;
        expect(await recovery(page)).toMatchObject({
          state: "measured",
          ms: expect.closeTo(ready[0]!.mono - loss.mono, 3),
        });
      }),
    ));

  /** The histories the host reads at the reconnect: the page's own, and one sent unasked. */
  for (const reads of [1, 2])
    test(`a live status during the reconnect does not end ${reads > 1 ? "the snapshot or " : ""}the resume`, () =>
      withPage(async (page) => {
        if (reads > 1) {
          await beforeExplicitResume(page);
          await page.reload();
        }
        await turnDuringOutage(page, async (from) => {
          const steps: Array<() => void> = (fault.steps = []);
          const ended = closings(page);
          const reading = (count: number) =>
            until(() => steps.length >= count, `${count} reads held`, 20_000);
          fault.refuse = false;
          await reading(reads);
          work!();
          await page.getByText("East by north.").waitFor();
          endTurn!();
          await page.getByText("The harbour is near.").waitFor();
          // The host reads once more for its own record of the turn, and each replay waits
          // for that. The turn's end then makes it read again, each let go on its own.
          await reading(reads + 1);
          for (const go of steps.splice(0)) go();
          await reading(reads);
          expect((await log(page)).live.session).toBe("resync");
          expect(await readies(page, from)).toEqual([]);
          if (reads > 1) {
            steps.shift()!();
            await ended(1);
            await page.getByText("The tide turns.").waitFor();
            expect((await log(page)).live.session, "one of two").toBe("resync");
            expect(await readies(page, from)).toEqual([]);
          }
          steps.shift()!();
          await inSync(page);
          await page.getByText("The tide turns.").waitFor();
          expect(await readies(page, from)).toHaveLength(1);
          expect(await recovery(page)).toMatchObject({ state: "measured" });
        });
      }));

  test("a snapshot with nothing stored yet is over at the host's own closing status", () =>
    withPage(async (page) => {
      fault.unsaved = true;
      const composer = page.locator("textarea[data-composer]");
      await composer.fill("Which way does the wind blow?");
      await composer.press("Enter");
      await page.getByText("The wind turns.").waitFor();
      const from = await last(page);
      const ended = closings(page);
      cut();
      await event(page, "open", from);
      await ended(2);
      work!();
      await page.getByText("East by north.").waitFor();
      expect((await log(page)).live.session).toBe("resync");
      endTurn!();
      await inSync(page);
      expect(await readies(page, from)).toHaveLength(1);
    }));

  test("a failed reattach waits for nothing, and a later whole replay counts", () =>
    withPage(async (page) => {
      const composer = page.locator("textarea[data-composer]");
      await composer.fill("Which way does the wind blow?");
      await composer.press("Enter");
      await page.getByText("The wind turns.").waitFor();
      const from = await last(page);
      fault.refuse = true;
      cut();
      const closed = await event(page, "closed", from);
      // The turn ends for nobody here, and its conversation cannot be read.
      endTurn!();
      await until(() => endTurn === undefined, "the turn's end", 20_000);
      fault.unreadable = true;
      const failures = errors(page);
      fault.refuse = false;
      await failures("SESSION_LOAD_ERROR");
      await page.waitForFunction(
        () =>
          (window as unknown as { __diagnostics: Probe }).__diagnostics.log().live.session ===
          "none",
      );
      expect((await log(page)).live.transport).toBe("open");
      expect(await readies(page, closed.seq)).toEqual([]);
      expect(await recovery(page)).toEqual({ state: "unreported" });
      fault.unreadable = undefined;
      const again = await last(page);
      cut();
      await event(page, "closed", again);
      await inSync(page);
      await page.getByText("Ithaca is in sight.").waitFor();
      expect(await readies(page, from)).toHaveLength(1);
      expect(await recovery(page)).toMatchObject({ state: "measured" });
    }));

  test("a turn the host refuses to admit is over at the read that follows its error", () =>
    withPage(async (page) => {
      await openWind(page);
      const other = await anotherClient();
      const refused = Promise.withResolvers<never>();
      // The host's own gate before every turn: it is still deciding while the page reconnects.
      const gate = spyOn(workerHost, "requireWorkerHostRecorded").mockImplementation(
        () => refused.promise,
      );
      refused.promise.catch(() => {});
      try {
        const from = await last(page);
        fault.refuse = true;
        cut();
        await event(page, "closed", from);
        other.send("And the tide?");
        await until(() => gate.mock.calls.length > 0, "the turn's admission", 20_000);
        const ended = closings(page);
        const failures = errors(page);
        fault.refuse = false;
        // The snapshot of the turn being admitted, and the answer to the page's resume.
        await ended(2);
        expect((await log(page)).live.session).toBe("resync");
        expect(await recovery(page)).toEqual({ state: "pending" });
        const release = hold();
        try {
          refused.reject(new Error("No crew for this voyage"));
          await failures("BACKEND_ERROR");
          await held();
          expect(await readies(page, from)).toEqual([]);
        } finally {
          release();
        }
        await inSync(page);
        await ended(3);
        expect(await readies(page, from)).toHaveLength(1);
        expect(await recovery(page)).toMatchObject({ state: "measured" });
      } finally {
        refused.reject(new Error("The test is over"));
        gate.mockRestore();
        other.leave();
      }
    }));

  test("a partial answer and its error stay while its turn runs on, and are drawn once", () =>
    withPage(async (page) => {
      await openWind(page);
      fault.unsaved = true;
      const composer = page.locator("textarea[data-composer]");
      await composer.fill("And the tide?");
      await composer.press("Enter");
      const partial = page.getByText("The tide turns.");
      await partial.waitFor();
      const ended = closings(page);
      const failures = errors(page);
      const from = await last(page);
      cut();
      await event(page, "closed", from);
      await ended(2);
      complain!();
      await failures("BACKEND_ERROR");
      await ended(3);
      const sent = page.getByText("And the tide?", { exact: true });
      const error = page.getByText("The log line broke");
      const all = async () => [await sent.count(), await partial.count(), await error.count()];
      await error.waitFor();
      expect(await all()).toEqual([1, 1, 1]);
      endTurn!();
      await page.getByText("The harbour is near.").waitFor();
      await inSync(page);
      expect(await all()).toEqual([1, 1, 1]);
      expect(await page.getByText("The harbour is near.").count()).toBe(1);
    }));

  test("a message the host refuses to admit stays with its failure, and is not sent again", () =>
    withPage(async (page) => {
      await openWind(page);
      const stored = structuredClone(transcripts.get(WIND));
      const refused = Promise.withResolvers<never>();
      refused.promise.catch(() => {});
      let gate = spyOn(workerHost, "requireWorkerHostRecorded").mockImplementation(
        () => refused.promise,
      );
      try {
        const composer = page.locator("textarea[data-composer]");
        await composer.fill("Set sail for Scylla");
        await composer.press("Enter");
        await until(() => gate.mock.calls.length > 0, "the turn's admission", 20_000);
        const ended = closings(page);
        const failures = errors(page);
        const from = await last(page);
        cut();
        await event(page, "closed", from);
        await ended(2);
        refused.reject(new Error("No crew for this voyage"));
        await failures("BACKEND_ERROR");
        await ended(3);
        await inSync(page);
        const sent = page.getByText("Set sail for Scylla", { exact: true });
        const card = page.getByText("No crew for this voyage");
        const both = async () => [await sent.count(), await card.count()];
        expect(await both()).toEqual([1, 1]);
        // The same at every later reconnect: nothing the host says replaces it, and the copy
        // of the draft it still keeps is not drawn as a second message being sent.
        const again = await last(page);
        cut();
        await event(page, "closed", again);
        await inSync(page);
        await page.waitForFunction(() =>
          (window as unknown as { __diagnostics: Probe }).__diagnostics
            .copies()
            .includes("Set sail for Scylla"),
        );
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => setTimeout(done))),
        );
        expect(await both()).toEqual([1, 1]);
        expect(await page.locator("[data-outgoing-snapshot]").count()).toBe(0);
        expect(await page.getByText("Ithaca is in sight.").count()).toBe(1);
        expect(gate).toHaveBeenCalledTimes(1);
        expect(transcripts.get(WIND)).toEqual(stored);
        // The same words again, refused again after a turn that ran: two messages, two failures,
        // also once the host turns out to have kept the first of them without an answer.
        gate.mockRestore();
        await composer.fill("And the tide?");
        await composer.press("Enter");
        await page.getByText("The tide turns.").waitFor();
        endTurn!();
        await page.getByText("The harbour is near.").waitFor();
        await inSync(page);
        gate = spyOn(workerHost, "requireWorkerHostRecorded").mockRejectedValue(
          new Error("No crew for this voyage"),
        );
        await composer.fill("Set sail for Scylla");
        await composer.press("Enter");
        await card.nth(1).waitFor();
        const asked = page.getByText(/^(Set sail for Scylla|And the tide\?)$/);
        const twice = ["Set sail for Scylla", "And the tide?", "Set sail for Scylla"];
        const kept = transcripts.get(WIND)!;
        const first: SessionHistoryMessage = { role: "user", content: twice[0]!, toolCalls: [] };
        for (const host of [kept, kept.toSpliced(-2, 0, first)]) {
          transcripts.set(WIND, host);
          const from = await last(page);
          cut();
          await event(page, "closed", from);
          await inSync(page);
          expect([await asked.allTextContents(), await card.count()]).toEqual([twice, 2]);
        }
      } finally {
        refused.reject(new Error("The test is over"));
        gate.mockRestore();
      }
    }));

  for (const end of ["refused", "answered"])
    test(`a message sent after a failed one stays while the host admits it, and is ${end}`, () =>
      withPage(async (page) => {
        await openWind(page);
        const composer = page.locator("textarea[data-composer]");
        fault.storm = true;
        await composer.fill("Set sail for Scylla");
        await composer.press("Enter");
        await page.getByText("The tide turns.").waitFor();
        endTurn!();
        const storm = page.getByText("The provider is overloaded.", { exact: true });
        await storm.waitFor();
        fault.storm = undefined;
        const stored = structuredClone(transcripts.get(WIND)!);
        expect(stored.at(-1)).toMatchObject({ role: "user", content: "Set sail for Scylla" });
        const admission = Promise.withResolvers<void>();
        admission.promise.catch(() => {});
        const admit = workerHost.requireWorkerHostRecorded;
        const gate = spyOn(workerHost, "requireWorkerHostRecorded").mockImplementation(
          async (...args) => {
            await admission.promise;
            return admit(...args);
          },
        );
        try {
          await composer.fill("Avoid Charybdis");
          await composer.press("Enter");
          await until(() => gate.mock.calls.length > 0, "the turn's admission", 20_000);
          const ended = closings(page);
          const failures = errors(page);
          const refusal = page.getByText("No crew for this voyage");
          /** What the transcript shows of both turns, from the top. */
          const shown = page
            .locator("main")
            .getByText(
              /^(Set sail for Scylla|The tide turns\.( The harbour is near\.)?|The provider is overloaded\.|Avoid Charybdis|No crew for this voyage)$/,
            );
          const all = async () => (await shown.allTextContents()).map((text) => text.trim());
          const both = [
            "Set sail for Scylla",
            "The tide turns.",
            "The provider is overloaded.",
            "Avoid Charybdis",
          ];
          const again = async (replays: number) => {
            const from = await last(page);
            cut();
            await event(page, "closed", from);
            await ended(replays);
            await page.evaluate(
              () => new Promise((done) => requestAnimationFrame(() => setTimeout(done))),
            );
          };
          // Each time the snapshot of the turn being admitted, and the answer to the page's resume.
          for (const replays of [2, 4]) {
            await again(replays);
            expect(await all()).toEqual(both);
          }
          expect(transcripts.get(WIND), "the host has not stored the message").toEqual(stored);
          if (end === "refused") {
            admission.reject(new Error("No crew for this voyage"));
            await failures("BACKEND_ERROR");
            await refusal.waitFor();
          } else {
            admission.resolve();
            await until(() => endTurn !== undefined, "the admitted turn", 20_000);
            endTurn!();
            await page.getByText("The tide turns. The harbour is near.").waitFor();
          }
          await inSync(page);
          const over = [
            ...both,
            end === "refused" ? "No crew for this voyage" : "The tide turns. The harbour is near.",
          ];
          expect(await all()).toEqual(over);
          const from = await last(page);
          cut();
          await event(page, "closed", from);
          await inSync(page);
          expect(await all()).toEqual(over);
          // A backend can keep the failed message and the answered one after it as one row.
          const kept = transcripts.get(WIND)!;
          const at = kept.findIndex(({ content }) => content === "Avoid Charybdis");
          if (at > 0) {
            const one = `Set sail for Scylla\n\n${kept[at]!.content}`;
            transcripts.set(WIND, kept.toSpliced(at - 1, 2, { ...kept[at]!, content: one }));
            for (let n = 0; n < 2; n++) {
              const from = await last(page);
              cut();
              await event(page, "closed", from);
              await inSync(page);
              expect(await all()).toEqual(over);
            }
          }
          expect(await page.locator("[data-outgoing-snapshot]").count()).toBe(0);
          expect(gate, "the message is not sent again").toHaveBeenCalledTimes(1);
        } finally {
          admission.reject(new Error("The test is over"));
          gate.mockRestore();
        }
      }));

  test("a message whose receipt was lost is drawn once when its error follows the history that has it", () =>
    withPage(async (page) => {
      await openWind(page);
      const refused = Promise.withResolvers<never>();
      refused.promise.catch(() => {});
      const gate = spyOn(workerHost, "requireWorkerHostRecorded").mockImplementation(
        () => refused.promise,
      );
      try {
        const composer = page.locator("textarea[data-composer]");
        await composer.fill("Set sail for Scylla");
        await composer.press("Enter");
        await until(() => gate.mock.calls.length > 0, "the turn's admission", 20_000);
        transcripts.set(WIND, [
          ...transcripts.get(WIND)!,
          { role: "user", content: "Set sail for Scylla", toolCalls: [] },
        ]);
        const ended = closings(page);
        const failures = errors(page);
        const from = await last(page);
        cut();
        await event(page, "closed", from);
        await ended(2);
        refused.reject(new Error("No crew for this voyage"));
        await failures("BACKEND_ERROR");
        const card = page.getByText("No crew for this voyage");
        await card.waitFor();
        await inSync(page);
        const sent = page.locator("main").getByText("Set sail for Scylla", { exact: true });
        for (let n = 0; n < 3; n++) {
          expect([await sent.count(), await card.count()]).toEqual([1, 1]);
          const from = await last(page);
          cut();
          await event(page, "closed", from);
          await inSync(page);
        }
        expect(gate, "the message is not sent again").toHaveBeenCalledTimes(1);
      } finally {
        refused.reject(new Error("The test is over"));
        gate.mockRestore();
      }
    }));

  test("a chat's first message that failed and was not kept stays above the next one and its turn's follow-up", () =>
    withPage(async (page) => {
      const composer = page.locator("textarea[data-composer]");
      fault.storm = true;
      await composer.fill("Set sail for Scylla");
      await composer.press("Enter");
      await page.getByText("The wind turns.").waitFor();
      endTurn!();
      await page.getByText("The provider is overloaded.", { exact: true }).waitFor();
      fault.storm = undefined;
      transcripts.set(WIND, []);
      await composer.fill("Which way does the wind blow?");
      await composer.press("Enter");
      await page.getByText("The tide turns.").waitFor();
      // What another client asked meanwhile, which the running turn took.
      const faster: SessionHistoryMessage = { role: "user", content: "Faster!", toolCalls: [] };
      transcripts.set(WIND, [...transcripts.get(WIND)!, faster]);
      const order = [
        "Set sail for Scylla",
        "The provider is overloaded.",
        "Which way does the wind blow?",
        "Faster!",
      ];
      const rows = page
        .locator("main")
        .getByText(
          /^(Set sail for Scylla|The provider is overloaded\.|Which way does the wind blow\?|Faster!)$/,
        );
      const shown = async () => (await rows.allTextContents()).map((text) => text.trim());
      const ended = closings(page);
      const again = async () => {
        const from = await last(page);
        cut();
        await event(page, "closed", from);
      };
      await again();
      await ended(2);
      await page.getByText("Faster!").waitFor();
      expect(await shown()).toEqual(order);
      endTurn!();
      await inSync(page);
      for (let n = 0; n < 2; n++) {
        expect(await shown()).toEqual(order);
        await again();
        await inSync(page);
      }
    }));

  test("a refused message and another client's answered one with the same words are both drawn", () =>
    withPage(async (page) => {
      const proven = await proofs(page);
      await openWind(page);
      const gate = spyOn(workerHost, "requireWorkerHostRecorded").mockRejectedValue(
        new Error("No crew for this voyage"),
      );
      const other = await anotherClient();
      try {
        const composer = page.locator("textarea[data-composer]");
        await composer.fill("Set sail for Scylla");
        await composer.press("Enter");
        const card = page.getByText("No crew for this voyage");
        await card.waitFor();
        await inSync(page);
        gate.mockRestore();
        const sent = page.getByText("Set sail for Scylla", { exact: true });
        const answer = page.getByText("The tide turns. The harbour is near.");
        const all = async () => [await sent.count(), await card.count(), await answer.count()];
        /** Histories the host sent only the missing rows of (#6277). */
        let partial = 0;
        page.on("websocket", (socket) =>
          socket.on("framereceived", ({ payload }) => {
            const frame = JSON.parse(String(payload));
            if (frame.type === "session_history" && (frame.incremental || frame.unchanged))
              partial++;
          }),
        );
        const from = await last(page);
        fault.refuse = true;
        cut();
        await event(page, "closed", from);
        await other.ask("Set sail for Scylla");
        // The page meets the other turn while it runs, and again once it is stored.
        fault.refuse = false;
        await page.getByText("The tide turns.").waitFor();
        endTurn!();
        await answer.waitFor();
        await inSync(page);
        expect(await all()).toEqual([2, 1, 1]);
        // It has read the host's history now, and its next connection can prove those rows.
        expect(await proven(), "digests asked for").toBeGreaterThan(0);
        const before = partial;
        const again = await last(page);
        cut();
        await event(page, "closed", again);
        await inSync(page);
        expect(await all()).toEqual([2, 1, 1]);
        expect(partial, "the held rows are not sent again").toBeGreaterThan(before);
      } finally {
        gate.mockRestore();
        other.leave();
      }
    }));

  test("a page with no session in view reports none", () =>
    withPage(async (page) => {
      const from = await last(page);
      cut();
      await event(page, "open", from);
      await event(page, "host", 0);
      expect((await log(page)).live.session).toBe("none");
      expect(await recovery(page)).toEqual({ state: "unreported" });
    }));
});

describe.skipIf(!executablePath)("connection evidence in the mounted app", () => {
  test("a cut socket, refused upgrades and the next open stay separate events, apart from the answering probe", () =>
    withPage(async (page) => {
      const from = await last(page);
      fault.refuse = true;
      cut();
      const closed = await event(page, "closed", from);
      expect(closed).toMatchObject({ code: 1006 });
      expect(closed).not.toHaveProperty("unseen");
      const first = await event(page, "failed", closed.seq);
      const second = await event(page, "failed", first.seq);
      expect([first, second]).toMatchObject([{ code: 1006 }, { code: 1006 }]);
      expect(await log(page)).toMatchObject({
        host: { status: "connected" },
        live: { transport: expect.stringMatching(/closed|connecting/), down: true },
      });
      fault.refuse = false;
      await event(page, "open", second.seq);
      expect((await log(page)).events.filter((e) => e.type === "closed")).toHaveLength(1);
      expect((await log(page)).live.failures).toBe(0);
    }));

  test("Chrome's network hint is its own event and says nothing about the socket", () =>
    withPage(async (page) => {
      const from = await last(page);
      await page.context().setOffline(true);
      const offline = await event(page, "network", from);
      expect(offline).toMatchObject({ online: false });
      await page.context().setOffline(false);
      expect(await event(page, "network", offline.seq)).toMatchObject({ online: true });
    }));

  for (const background of ["hidden", "frozen"] as const) {
    const away = async (page: Page) => {
      if (background === "frozen") {
        await probe(page, (p) => p.freeze(true));
        return () => probe(page, (p) => p.freeze(false));
      }
      await probe(page, (p) => p.hide(true));
      return () => probe(page, (p) => p.hide(false));
    };
    const change = background === "hidden" ? "visibility" : "lifecycle";

    test(`${background}: a socket that proves nothing after the return has no known loss time`, () =>
      withPage(async (page) => {
        const from = await last(page);
        fault.silent = true;
        const back = await away(page);
        await back();
        const left = await event(page, change, from);
        const returned = await event(page, change, left.seq);
        // The client gives the socket up only once its probe goes unanswered,
        // seconds after the return: no fixed window would call that unseen.
        const closed = await event(page, "closed", returned.seq);
        expect(closed).toMatchObject({
          code: 4000,
          unseen: { from: left.at, resumedAt: returned.at },
        });
        expect((await log(page)).events.filter((e) => e.type === "alive")).toEqual([]);
      }));

    test(`${background}: a pong after the return makes a later loss a known time`, () =>
      withPage(async (page) => {
        const from = await last(page);
        const back = await away(page);
        await back();
        const alive = await event(page, "alive", from);
        expect(alive).toMatchObject({ via: expect.stringMatching(/pong|message/) });
        cut();
        const closed = await event(page, "closed", alive.seq);
        expect(closed).toMatchObject({ code: 1006 });
        expect(closed).not.toHaveProperty("unseen");
      }));
  }

  test("an outage with the page hidden in the middle keeps the hidden time out of the downtime", () =>
    withPage(async (page) => {
      const from = await last(page);
      fault.refuse = true;
      cut();
      const closed = await event(page, "closed", from);
      await event(page, "failed", closed.seq);
      const pause = (ms: number) =>
        page.evaluate((ms) => new Promise((done) => setTimeout(done, ms)), ms);
      await probe(page, (p) => p.hide(true));
      const hidden = await event(page, "visibility", closed.seq);
      await pause(2_100);
      await probe(page, (p) => p.hide(false));
      const shown = await event(page, "visibility", hidden.seq);
      await pause(1_100);
      fault.refuse = false;
      const opened = await event(page, "open", shown.seq);
      const { metrics, totals, outages } = await probe(page, (p) => p.metrics());
      const away = shown.mono - hidden.mono;
      const span = opened.mono - closed.mono;
      expect(metrics.disconnects).toBe(1);
      expect(metrics.failedAttempts).toBeGreaterThan(0);
      expect(metrics.background).toBeCloseTo(away, 3);
      expect(metrics.unobserved).toBeCloseTo(away, 3);
      expect(metrics.observed).toBeCloseTo(span - away, 3);
      expect(metrics.outages[0]!.span).toBeCloseTo(span, 3);
      expect(totals.down).toMatch(/^down \d+s observed · \d+s in background$/);
      expect(outages).toHaveLength(1);
    }));

  test("a host restart shows the probe and the socket failing and returning, each on its own", () =>
    withPage(async (page) => {
      const from = await last(page);
      server!.stop(true);
      try {
        const closed = await event(page, "closed", from);
        await event(page, "failed", closed.seq);
        // The probe asks on its own cadence; a return to the page asks now.
        await probe(page, (p) => p.hide(true));
        await probe(page, (p) => p.hide(false));
        expect(await event(page, "host", from)).toMatchObject({ status: "unreachable" });
      } finally {
        listen();
      }
      await event(page, "open", from);
      await page.waitForFunction(
        () =>
          (window as unknown as { __diagnostics: Probe }).__diagnostics.log().host?.status ===
          "connected",
      );
    }));

  test("the log stays in memory: nothing stored or requested, gone on reload, silent after dispose", () =>
    withPage(async (page, settled) => {
      const before = await log(page);
      expect(before.events.length).toBeGreaterThan(0);
      const stored = await page.evaluate(() =>
        JSON.stringify({ ...localStorage, ...sessionStorage }),
      );
      expect(stored).not.toContain('"mono"');
      await settled();
      const requests: string[] = [];
      page.on("request", (request) => requests.push(request.url()));
      const cleared = await probe(page, (p) => {
        p.clear();
        return p.log();
      });
      expect(cleared).toMatchObject({ events: [], cleared: true, live: { transport: "open" } });
      // Nothing but the test's own mark, two frames on: Clear asked for nothing, then or later.
      const own = await mark(page);
      expect(requests).toEqual([own]);
      await page.reload();
      await page.waitForFunction("window.__diagnostics");
      const opened = await event(page, "open");
      const reloaded = await log(page);
      expect(reloaded.cleared).toBe(false);
      expect(reloaded.since.at).toBeGreaterThan(before.since.at);
      expect(reloaded.events.filter((e) => e.type === "open")).toHaveLength(1);
      expect(opened.seq).toBeLessThanOrEqual(reloaded.events.length);
      const after = await probe(page, (p) => {
        p.dispose();
        const seq = p.log().events.at(-1)!.seq;
        p.hide(true);
        window.dispatchEvent(new Event("offline"));
        return [seq, p.log().events.at(-1)!.seq];
      });
      expect(after[1]).toBe(after[0]!);
    }));
});

describe.skipIf(!executablePath)("this device's connection in the mounted Settings", () => {
  const group = (page: Page) => page.locator("[data-connection-group]");
  const headline = (page: Page, text: string | RegExp) =>
    page.locator("[data-connection-summary]").filter({ hasText: text }).waitFor();
  const row = async (page: Page, name: string) =>
    (await page.locator(`[data-connection-row="${name}"]`).innerText()).replace(/\s+/g, " ").trim();
  const retry = async (page: Page) => {
    // The label reads "Checking…" while a probe runs.
    await group(page).getByRole("button", { name: "Retry now" }).click();
  };
  /** The voyage in sync, with Settings open on the group. */
  async function openGroup(page: Page) {
    await openVoyage(page);
    await probe(page, (p) => p.settings());
    await headline(page, /^Connected · session in sync$/);
  }

  test("refused upgrades, the catch-up and the return each say only what is shown", () =>
    withPage(
      async (page) => {
        await openGroup(page);
        const from = await last(page);
        fault.refuse = true;
        cut();
        const closed = await event(page, "closed", from);
        await event(page, "failed", closed.seq);
        // The probe's last answer is older than the loss, so it proves nothing yet.
        await headline(page, "Disconnected · cause not known");
        await retry(page);
        await headline(page, "The host answers, but the live connection doesn't open");
        expect(await row(page, "host")).toMatch(/^reachable · last checked \d+s ago$/);
        expect(await row(page, "live")).toMatch(/1006/);
        expect(await row(page, "session")).toBe("not observed");
        const release = hold();
        try {
          fault.refuse = false;
          await event(page, "open", closed.seq);
          await held();
          await headline(page, "Reconnected · catching up on the session");
          expect(await row(page, "live")).toBe("open");
          expect(await row(page, "session")).toBe("resynchronising…");
          expect(await group(page).innerText()).not.toMatch(/back after|in sync/);
        } finally {
          release();
        }
        await headline(page, /^Connected · session in sync · back after \d/);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
      },
      { viewport: { width: 320, height: 800 } },
    ));

  test("the connection limit is named from its close code, and ends with a retry", () =>
    withPage(async (page) => {
      await openGroup(page);
      fault.full = true;
      cut();
      await headline(page, "The host is at its connection limit");
      expect(await row(page, "live")).toMatch(/4008/);
      fault.full = false;
      await retry(page);
      await headline(page, /^Connected · session in sync · back after/);
    }));

  test("a stopped host has no known cause, and a browser that says offline is quoted", () =>
    withPage(async (page) => {
      await openGroup(page);
      server!.stop(true);
      try {
        await headline(page, "Disconnected · cause not known");
        await retry(page);
        await page.waitForFunction(() =>
          document
            .querySelector('[data-connection-row="host"]')
            ?.textContent?.startsWith("unreachable"),
        );
        await page.context().setOffline(true);
        await headline(page, "This device is offline");
        expect(await row(page, "network")).toBe("says offline");
      } finally {
        listen();
        await page.context().setOffline(false);
      }
      await headline(page, /^Connected · session in sync · back after/);
    }));

  test("a refusing host is quoted with nothing to press, and a lapsed sign-in opens the sign-in screen", () =>
    withPage(async (page) => {
      await openGroup(page);
      fault.refuse = true;
      fault.probe = 403;
      cut();
      await headline(page, "Disconnected · cause not known");
      await retry(page);
      await headline(page, "The host refused this device's network");
      expect(await row(page, "host")).toMatch(/^refused \(403\)/);
      await group(page)
        .getByText("Ask whoever runs the host whether this network is allowed.")
        .waitFor();
      expect(
        await group(page)
          .getByRole("button", { name: /Retry|Checking/ })
          .count(),
      ).toBe(0);
      fault.probe = 401;
      await page.locator('input[type="password"]').waitFor();
      expect((await log(page)).host?.status).toBe("unauthorized");
      expect(await group(page).count()).toBe(0);
    }));

  // A time of an earlier UTC day has its date, so a run across midnight shows both forms.
  test("example B: a loss while the tab was away has no known time, and its recovery is a lower bound", () =>
    withPage(async (page) => {
      await openGroup(page);
      const from = await last(page);
      await probe(page, (p) => p.hide(true));
      fault.refuse = true;
      cut();
      const closed = await event(page, "closed", from);
      await event(page, "failed", closed.seq);
      await probe(page, (p) => p.hide(false));
      await event(page, "failed", (await last(page)) - 1);
      fault.refuse = false;
      await headline(page, /^Connected · session in sync · back after ≥ \d+s/);
      const totals = await page.locator("[data-connection-totals]").innerText();
      expect(totals.replace(/\s+/g, " ")).toMatch(
        /down \d+s observed .*· 1 loss not observed recovery last ≥ \d+s .*lost while in background \((?:\d\d-\d\d )?\d\d:\d\d:\d\d–(?:\d\d-\d\d )?\d\d:\d\d:\d\d\) .*span unknown/,
      );
      expect((await probe(page, (p) => p.metrics())).metrics.observed).toBeLessThan(60_000);
      await group(page)
        .getByRole("button", { name: /^Recent events/ })
        .click();
      await group(page).getByText("not observed (tab in background)").waitFor();
    }));
});

describe.skipIf(!executablePath)("the evidence outlives its events", () => {
  /** The headline, both evidence rows and the kept events, after each of the page's own events. */
  type Told = { headline: string; network: string; live: string; events: string };
  const told = () => {
    const text = (selector: string) =>
      document.querySelector(selector)!.textContent!.replace(/\s+/g, " ").trim();
    return {
      headline: text("[data-connection-summary]"),
      network: text('[data-connection-row="network"]'),
      live: text('[data-connection-row="live"]'),
      events: text("[data-connection-group] button[aria-expanded]"),
    };
  };
  const clear = (page: Page) =>
    page.getByRole("button", { name: "Clear connection counts and events" }).click();
  const reviewed = async (page: Page) => {
    await page.getByRole("button", { name: "Copy report" }).click();
    const text = await page.locator("[data-connection-report] textarea").inputValue();
    await page.keyboard.press("Escape");
    await page.locator("[data-connection-report]").waitFor({ state: "detached" });
    return text;
  };
  const settings = async (page: Page) => {
    await openVoyage(page);
    await probe(page, (p) => p.settings());
    await page
      .locator("[data-connection-summary]")
      .filter({ hasText: /^Connected · session in sync$/ })
      .waitFor();
  };

  test("a socket that proved nothing after the return stays unconfirmed", () =>
    withPage(async (page) => {
      await settings(page);
      // Held, not answered: neither a pong nor a message may prove the socket.
      fault.silent = true;
      await page.evaluate(`window.__told = ${told}`);
      // The silent socket is given up 5 s after the return. Every reading is taken in the page,
      // so that no round trip to a loaded browser counts against it.
      const { seen, report } = await page.evaluate(async () => {
        const { __diagnostics, __told } = window as unknown as {
          __diagnostics: Probe;
          __told: () => Told;
        };
        const drawn = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
        const press = (name: string) =>
          [...document.querySelectorAll<HTMLElement>("[data-connection-group] [data-bk-button]")]
            .find((one) => (one.ariaLabel ?? one.textContent) === name)!
            .click();
        const read = async () => {
          await drawn();
          return __told();
        };
        __diagnostics.hide(true);
        __diagnostics.hide(false);
        const seen = [await read()];
        press("Clear connection counts and events");
        seen.push(await read());
        press("Copy report");
        await drawn();
        const report = document.querySelector<HTMLTextAreaElement>(
          "[data-connection-report] textarea",
        )!.value;
        // More page events than the ring keeps.
        for (let i = 0; i < 110; i++)
          for (const type of ["offline", "online"]) window.dispatchEvent(new Event(type));
        seen.push(await read());
        return { seen, report };
      });
      const open = "Live connection open · not confirmed since this tab came back";
      expect((await log(page)).events.filter((e) => e.type === "alive")).toEqual([]);
      expect((await log(page)).dropped).toBeGreaterThan(0);
      for (const [i, one] of seen.entries())
        expect(one, `reading ${i}`).toMatchObject({
          headline: open,
          live: "open · not confirmed since this tab came back",
        });
      expect(seen[1]!.events).toBe("Recent events (0)");
      expect(report).toMatch(/live connection\s+open · not confirmed since this tab came back/);
    }));

  test("a device the browser calls offline stays offline", () =>
    withPage(async (page) => {
      await settings(page);
      server!.stop(true);
      try {
        await page.context().setOffline(true);
        const offline = page
          .locator("[data-connection-summary]")
          .filter({ hasText: "This device is offline" });
        await offline.waitFor();
        await clear(page);
        const cleared = await last(page);
        const receipt = page.getByText("Counts reset");
        await receipt.waitFor();
        // The page goes on trying to reach the stopped host, and what that brings is
        // counted from here: the receipt and the browser's word outlast it.
        await probe(page, (p) => p.hide(true));
        await probe(page, (p) => p.hide(false));
        await event(page, "failed", cleared);
        await receipt.waitFor();
        await offline.waitFor();
        expect(await reviewed(page)).toMatch(/browser network\s+says offline/);
        await page.evaluate(() => {
          const { hide } = (window as unknown as { __diagnostics: Probe }).__diagnostics;
          for (let i = 0; i < 110; i++) for (const hidden of [true, false]) hide(hidden);
        });
        const { events, dropped } = await log(page);
        expect(dropped).toBeGreaterThan(0);
        expect(events.filter((e) => e.type === "network")).toEqual([]);
        expect(await page.evaluate(told)).toMatchObject({
          headline: "This device is offline",
          network: "says offline",
        });
      } finally {
        listen();
        await page.context().setOffline(false);
      }
    }));
});

describe.skipIf(!executablePath)("Details on the connection banner", () => {
  const details = (page: Page) => page.getByRole("button", { name: "Connection details" });
  /** Focus on the group's summary, with the group's start in view under Settings' own header. */
  const landed = async (page: Page) => {
    await page.waitForFunction(() => document.activeElement?.matches("[data-connection-summary]"));
    const { top, bottom } = await page
      .locator("[data-connection-summary]")
      .evaluate((node) => node.getBoundingClientRect().toJSON());
    expect(top).toBeGreaterThanOrEqual(0);
    expect(bottom).toBeLessThanOrEqual(page.viewportSize()!.height);
    expect(await page.locator("[data-connection-row]").count()).toBe(4);
    // A host at its limit accepts each retry before it closes it, so the page is connected for a moment.
    await page.waitForFunction(
      () =>
        !/Connected|Reconnected|in sync/.test(
          document.querySelector<HTMLElement>("[data-connection-summary]")!.innerText,
        ),
    );
  };
  const focused = (page: Page, selector: string) =>
    page.waitForFunction((s) => document.activeElement?.matches(s), selector);
  /** The pane's own button, and Escape on a phone's drawer, which has none. */
  const close = (page: Page) =>
    page.viewportSize()!.width < 900
      ? page.keyboard.press("Escape")
      : page.getByRole("button", { name: "Close", exact: true }).first().click();
  const faults: Record<string, { on(): void; off(): void; message: string }> = {
    refused: {
      on: () => void (fault.refuse = true),
      off: () => void (fault.refuse = false),
      message: "Server refused the live connection",
    },
    capacity: {
      on: () => void (fault.full = true),
      off: () => void (fault.full = false),
      message: "Server connection limit reached",
    },
    forbidden: {
      on: () => void ((fault.refuse = true), (fault.probe = 403)),
      off: () => void ((fault.refuse = false), (fault.probe = undefined)),
      message: "VPN required — reconnect Tailscale",
    },
    unreachable: {
      on: () => void server!.stop(true),
      off: listen,
      message: "Connection lost — reconnecting…",
    },
  };
  for (const [name, width, theme] of [
    ["refused", 320, "light"],
    ["capacity", 1280, "dark"],
    ["forbidden", 1280, "light"],
    ["unreachable", 320, "dark"],
  ] as const)
    test(`the ${name} banner lands on the group and gives focus back at ${width} ${theme}`, () =>
      withPage(
        async (page) => {
          await openVoyage(page);
          // Settings loads once while the host answers, as an installed app has it.
          await probe(page, (p) => p.settings());
          await page.locator("[data-connection-summary]").waitFor();
          await close(page);
          await page.locator("[data-connection-summary]").waitFor({ state: "hidden" });
          await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
          const wrong = faults[name]!;
          let on = true;
          wrong.on();
          try {
            cut();
            await page.getByRole("status").filter({ hasText: wrong.message }).waitFor();

            // A tap, then a close: back to the control that opened it.
            await details(page).click();
            await landed(page);
            await close(page);
            await focused(page, "[data-connection-details]");

            // The keyboard does the same, over Settings already open elsewhere.
            await probe(page, (p) => p.settings("appearance"));
            await page.getByText("applies on this device only").waitFor();
            await details(page).focus();
            await page.keyboard.press("Enter");
            await landed(page);

            // Pressed again from the same pane, it lands again.
            await details(page).click();
            await landed(page);

            // The connection returns and takes the banner with it.
            wrong.off();
            on = false;
            await details(page).waitFor({ state: "detached" });
            await close(page);
            await focused(page, 'nav[aria-label="Primary"] *');
          } finally {
            if (on) wrong.off();
          }
        },
        { viewport: { width, height: 800 } },
      ));
});

describe.skipIf(!executablePath)("the connection report", () => {
  /** Text a host could send, none of which may leave with a report. */
  const planted = {
    url: "https://penelope:olive-tree@ithaca.example/ws?token=scylla#charybdis",
    path: "/srv/ithaca/oikos/letters.md",
    key: "Bearer scylla-charybdis",
    message: "The suitors are eating the stores.",
  };
  for (const [width, theme] of [
    [320, "light"],
    [1280, "dark"],
  ] as const)
    test(`example B is reviewed, copied and saved as the same bytes, with nothing planted, at ${width} ${theme}`, () =>
      withPage(
        async (page, settled) => {
          await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
          await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
          fault.status = {
            software: { release: planted.url, sourceCommit: planted.path, path: planted.path },
            version: planted.key,
            cronJobs: [{ name: "loom", lastStderr: planted.message }],
          };
          await openVoyage(page);
          await probe(page, (p) => p.settings());
          await page.locator("[data-connection-summary]").waitFor();
          const from = await last(page);
          for (const socket of sockets) {
            socket.send(
              JSON.stringify({ type: "error", code: planted.url, message: planted.message }),
            );
            socket.send(
              JSON.stringify({
                type: "error",
                code: "PARSE_ERROR",
                message: `${planted.path} ${planted.key}`,
              }),
            );
          }
          // The planted code came first, and the log names it only as another one.
          await page.waitForFunction(() =>
            (window as unknown as { __diagnostics: Probe }).__diagnostics
              .log()
              .events.some((e) => e.type === "error" && e.code === "PARSE_ERROR"),
          );
          // Example B: lost in the background, found on the return.
          await probe(page, (p) => p.hide(true));
          fault.refuse = true;
          for (const socket of [...sockets]) socket.close(4001, planted.key);
          const closed = await event(page, "closed", from);
          await event(page, "failed", closed.seq);
          await probe(page, (p) => p.hide(false));
          await event(page, "failed", await last(page));
          fault.refuse = false;
          await event(page, "open", closed.seq);
          await inSync(page);

          // The return asks for the probe and the storage guidance again.
          await settled();
          const requests: string[] = [];
          page.on("request", (request) => requests.push(request.url()));
          const opener = page.getByRole("button", { name: "Copy report", exact: true });
          await opener.click();
          const sheet = page.locator("[data-connection-report]");
          const reviewed = await sheet.getByRole("textbox").inputValue();
          await sheet.getByRole("button", { name: "Copy", exact: true }).click();
          await sheet.getByText("Report copied").waitFor();
          const saving = page.waitForEvent("download");
          await sheet.getByRole("button", { name: "Download .txt" }).click();
          const download = await saving;
          const name = download.suggestedFilename();
          await sheet.getByText(`Report saved as ${name}`).waitFor();
          const saved = await readFile((await download.path())!, "utf8");
          const copied = await page.evaluate(() => navigator.clipboard.readText());

          expect(copied).toBe(reviewed);
          expect(saved).toBe(reviewed);
          expect(name).toBe(`brain-connection-${reviewed.slice(26, 36)}.txt`);
          expect(requests.filter((url) => !url.startsWith("blob:"))).toEqual([]);
          expect(reviewed).toMatch(
            /\n {2}down \d+s observed( · \d+s in background)? · 1 loss not observed\n {2}recovery \(to session ready\) last ≥ \d+s/,
          );
          expect(reviewed).toMatch(
            /\n {2}last loss · lost while in background \((?:\d\d-\d\d )?[\d:]{8}–(?:\d\d-\d\d )?[\d:]{8}\) .* · span unknown · /,
          );
          expect(reviewed).toMatch(/ socket closed · close 4001 · noticed in background\n/);
          expect(reviewed).toMatch(
            / tab hidden → (?:\d\d-\d\d )?[\d:]{8} visible \(not observed\)\n/,
          );
          expect(reviewed).toMatch(/\nErrors seen \(codes only\): .*PARSE_ERROR ×1/);
          expect(reviewed).toMatch(/OTHER ×\d/);
          expect(reviewed).toContain(" · host not reported\n");
          expect(reviewed).toMatch(/\nBrowser: Chromium \d+ · desktop\n/);
          expect(reviewed).not.toContain("/");
          for (const secret of [
            ...Object.values(planted),
            LETTER,
            SESSION,
            origin,
            "127.0.0.1",
            "scylla",
            "ithaca",
          ])
            expect(reviewed.toLowerCase()).not.toContain(secret.toLowerCase());

          await page.keyboard.press("Escape");
          await sheet.waitFor({ state: "detached" });
          await page.waitForFunction(
            () => document.activeElement?.textContent?.trim() === "Copy report",
          );
        },
        { viewport: { width, height: 800 } },
      ));
});
