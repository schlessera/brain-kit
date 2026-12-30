import { carriedFrames } from "./fixtures/client-frames.ts";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
/**
 * Answer delivery (#910) in real Chrome, on the public ChatPage, against the
 * real host (`createApp`, its WebSocket, SQLite catalog and dispatch) with a
 * scripted backend that asks each of the four ask kinds.
 *
 * The page keeps its answers where production does: IndexedDB, coordinated
 * across tabs with Web Locks. The network between the page and the host is
 * Playwright's WebSocket route, which lets a test refuse connections, cut
 * one without closing it (a blackhole), drop a receipt in flight, or rewrite
 * the host's hello as an older or differently authenticated host would send
 * it. Nothing leaves 127.0.0.1.
 *
 * The phone PWA check reserved on #910 is not this: suspended timers and an
 * operating system's background policy are not reproduced here.
 */
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
  type WebSocketRoute,
} from "playwright";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import { until } from "../../../tests/helpers/until";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import type { AgentBackend, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/server";
import { askUserFormSpec } from "@schlessera/brain-ui-sdk/internal/client";
import { installPausedLivenessClock } from "./fixtures/liveness-clock";
import { installReceiptWatchdogObserver } from "./fixtures/receipt-watchdog-observer";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";

const candidates = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
const executablePath = candidates.find(
  (path) => path && statSync(path, { throwIfNoEntry: false })?.isFile(),
);
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("Answer delivery runtime proof requires real Chrome");
if (!executablePath)
  console.warn(
    "SKIPPING answer delivery runtime proof: no Chrome; delivery recovery is unverified locally.",
  );

type Kind = "ask_user" | "ask_user_list" | "ask_user_rank" | "ask_user_form";
const KINDS: Kind[] = ["ask_user", "ask_user_list", "ask_user_rank", "ask_user_form"];
const SHIPPED_PREFIX = "mcp__brain-ui__";
/** What this backend declares and spells its bridge tools with; one case swaps it. */
let toolPrefix = SHIPPED_PREFIX;
const HARBOUR = "Ithaca — Ἰθάκη";
const NOTE = "Timber and rope, σχεδία for the raft";
const EXPECTED_RESULTS = {
  ask_user: { answers: { "Which harbour first?": HARBOUR } },
  ask_user_list: { answers: { rope: "Pack" } },
  ask_user_rank: { order: ["rope", "timber"], unchanged: true },
  ask_user_form: { answers: { note: NOTE } },
};
const INPUT: Record<Kind, Record<string, unknown>> = {
  ask_user: {
    questions: [
      {
        question: "Which harbour first?",
        header: "Harbour",
        multiSelect: false,
        options: [
          { label: HARBOUR, description: "Home" },
          { label: "Pylos", description: "Nestor’s court" },
        ],
      },
    ],
  },
  ask_user_list: {
    prompt: "Choose raft supplies",
    items: [{ id: "rope", label: "Rope" }],
    scale: [{ label: "Pack" }, { label: "Leave" }],
    allowSkip: false,
    notes: false,
  },
  ask_user_rank: {
    prompt: "Order raft supplies",
    items: [
      { id: "rope", label: "Rope" },
      { id: "timber", label: "Timber" },
    ],
  },
  ask_user_form: {
    prompt: "Record raft supplies",
    nodes: [{ id: "note", kind: "text", prompt: "Supply note", required: true }],
  },
};

const ASK_VARIANTS: Record<string, Record<string, unknown>> = {
  "ask_user:multi": {
    questions: [
      { ...(INPUT.ask_user.questions as Array<Record<string, unknown>>)[0], multiSelect: true },
    ],
  },
  "ask_user:group": {
    questions: [
      ...(INPUT.ask_user.questions as unknown[]),
      {
        question: "Which supplies?",
        header: "Supplies",
        multiSelect: false,
        options: [{ label: "Rope", description: "For the raft" }],
      },
    ],
  },
};

let browser: Browser | undefined;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let scratch: string | undefined;
let origin = "";
let sequence = 0;
/** Every settlement the backend's tools received, by request id. */
const settlements = new Map<string, unknown[]>();
const histories = new Map<string, SessionHistoryMessage[]>();
// Only the regression case holds a completed backend in the host running set.
let resultGate: { arrived: () => void; released: Promise<void> } | undefined;

const hook = runtimeHookPhases("answer-delivery-runtime");

beforeAll(async () => {
  if (!executablePath) return;
  const repo = resolve(import.meta.dir, "../../..");
  // Unit shards start without dist. Generate the real package styles (and
  // their exported token dependency), as the sibling styled runtime fixtures
  // do, instead of depending on another test having built them first.
  const [buildOut, buildErr, buildCode] = await runtimePackageBuild(
    repo,
    ["ui-react", "ui-server", "core"],
    hook,
  );
  if (buildCode !== 0)
    throw new Error(
      `Answer delivery fixture build failed (${buildCode}): ${buildOut}\n${buildErr}`,
    );
  scratch = await mkdtemp(resolve(tmpdir(), "odysseus-answer-delivery-"));
  const brain = resolve(scratch, "brain");
  await hook.phase("fixture-brain", () => createFixtureBrain(repo, brain));
  const assets = resolve(scratch, "client");
  await mkdir(assets);
  // Bundled from source (the `bun` export condition), so what runs is this
  // checkout's code, not a stale dist.
  const bundle = await hook.phase("client-build", () =>
    Bun.build({
      entrypoints: [resolve(import.meta.dir, "fixtures/answer-delivery-client.ts")],
      target: "browser",
      conditions: ["bun"],
      outdir: assets,
      naming: "client.js",
    }),
  );
  if (!bundle.success)
    throw new Error(`Answer delivery client build failed: ${bundle.logs.join("\n")}`);
  await writeFile(
    resolve(assets, "index.html"),
    '<!doctype html><html data-theme="dark"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
  );
  const backend: AgentBackend = {
    id: "answers-scripted",
    get bridgeToolPrefix() {
      return toolPrefix;
    },
    capabilities: {
      resume: true,
      permissions: false,
      thinking: false,
      attachments: false,
      askUser: true,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "answers-scripted", label: "Local fixture" }],
    listSessions: async () => [],
    getHistory: async (sessionId) => histories.get(sessionId) ?? [],
    async startTurn({ prompt: contextPrompt, bridge }) {
      // Route the fixture command independently of appended host budget context.
      const prompt = contextPrompt.split("\n", 1)[0]!;
      const kind = prompt.split(":", 1)[0] as Kind;
      const input = ASK_VARIANTS[prompt] ?? INPUT[kind];
      const n = ++sequence;
      const sessionId = `odysseus-answers-${n}`;
      const requestId = `toolu_${kind}_${n}`;
      bridge.emit({ type: "session_info", sessionId, isNew: true });
      bridge.emit({
        type: "tool_use_start",
        sessionId,
        toolUseId: requestId,
        toolName: toolPrefix + kind,
      });
      bridge.emit({
        type: "tool_use_complete",
        sessionId,
        toolUseId: requestId,
        toolName: toolPrefix + kind,
        input,
      });
      const call = {
        id: requestId,
        name: toolPrefix + kind,
        input,
      } as SessionHistoryMessage["toolCalls"][number];
      histories.set(sessionId, [
        { role: "user", content: prompt, toolCalls: [] },
        {
          role: "assistant",
          content: "",
          toolCalls: [call],
          parts: [{ kind: "tool", toolIndex: 0 }],
        },
      ]);
      const settled = settlements.get(requestId) ?? [];
      settlements.set(requestId, settled);
      let result: unknown;
      try {
        result =
          kind === "ask_user"
            ? await bridge.askUser!(requestId, input.questions as never)
            : kind === "ask_user_list"
              ? await bridge.askUserList!(requestId, INPUT.ask_user_list as never)
              : kind === "ask_user_rank"
                ? await bridge.askUserRank!(requestId, INPUT.ask_user_rank as never)
                : await bridge.askUserForm!(
                    requestId,
                    askUserFormSpec(INPUT.ask_user_form as never),
                  );
      } catch (error) {
        bridge.emit({
          type: "tool_result",
          sessionId,
          toolUseId: requestId,
          output: (error as Error).message,
          isError: true,
        });
        bridge.emit({
          type: "result",
          sessionId,
          outcome: "cancelled",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
        return;
      }
      settled.push(result);
      const output = JSON.stringify(result);
      histories.set(sessionId, [
        { role: "user", content: prompt, toolCalls: [] },
        {
          role: "assistant",
          content: `Completed ${kind}`,
          toolCalls: [{ ...call, output }],
          parts: [
            { kind: "tool", toolIndex: 0 },
            { kind: "text", text: `Completed ${kind}` },
          ],
        },
      ]);
      bridge.emit({ type: "tool_result", sessionId, toolUseId: requestId, output, isError: false });
      bridge.emit({ type: "text_delta", sessionId, text: `Completed ${kind}` });
      bridge.emit({
        type: "result",
        sessionId,
        outcome: "success",
        durationMs: 0,
        numTurns: 1,
        isError: false,
      });
      const gate = resultGate;
      if (gate) {
        gate.arrived();
        await gate.released;
      }
    },
  };
  app = await hook.phase("host-start", () =>
    createApp({
      config: testServerConfig({ brain, db: resolve(scratch!, "ui.db") }),
      staticRoot: assets,
      registry: createStaticBackendRegistry([backend], backend.id),
      observability: createRecordingObservability(),
      turnTimeoutMs: 120_000,
    }),
  );
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: app.fetch,
    websocket: app.websocket,
  });
  origin = `http://127.0.0.1:${server.port}`;
  browser = await hook.phase("chrome-launch", () =>
    launchTestBrowser(chromium, {
      executablePath,
      headless: true,
      chromiumSandbox: true,
      args: ["--disable-dev-shm-usage"],
      timeout: 120_000,
    }),
  );
  console.error("[answer-delivery-browser]", browser.version());
}, 180_000);

afterEach(() => {
  app?.cancelActiveTurns();
});

afterAll(() =>
  hook.phase("cleanup", async () => {
    await browser?.close();
    server?.stop(true);
    app?.cancelActiveTurns();
    await app?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }),
);

type Mode = "pass" | "refuse";

/** The network between one browser context and the host. */
interface Net {
  mode: Mode;
  /** Server frames are dropped while this returns true. */
  dropServerFrame: (frame: { type?: string }) => boolean;
  /** Rewrites a server frame on its way to the page. */
  rewrite: (frame: Record<string, unknown>) => Record<string, unknown>;
  connections: number;
  live: Set<{ route: WebSocketRoute; blackholed: boolean }>;
  /** Close every open connection, as a dropped network would. */
  cut(): void;
  /** Stop forwarding on every open connection without closing it. */
  blackhole(): void;
  frames: Array<{
    dir: "up" | "down";
    type: string;
    at: number;
    requestId?: string;
    submissionId?: string;
    sessionId?: string;
  }>;
}

const networks = new WeakMap<BrowserContext, Net>();

async function newContext(
  hasTouch = false,
  own?: (context: BrowserContext) => void,
): Promise<{ context: BrowserContext; net: Net }> {
  const context = await browser!.newContext({
    viewport: { width: 390, height: 900 },
    reducedMotion: "reduce",
    hasTouch,
  });
  own?.(context);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const net: Net = {
    mode: "pass",
    dropServerFrame: () => false,
    rewrite: (f) => f,
    connections: 0,
    live: new Set(),
    frames: [],
    cut() {
      for (const c of [...this.live]) {
        this.live.delete(c);
        void c.route.close({ code: 4001, reason: "offline" });
      }
    },
    blackhole() {
      for (const c of this.live) c.blackholed = true;
    },
  };
  await context.routeWebSocket(/\/ws(\?.*)?$/, (route) => {
    if (net.mode === "refuse") {
      void route.close({ code: 4001, reason: "offline" });
      return;
    }
    net.connections++;
    const entry = { route, blackholed: false };
    net.live.add(entry);
    const upstream = route.connectToServer();
    route.onMessage((message) => {
      if (entry.blackholed) return;
      try {
        for (const { type, requestId, submissionId } of carriedFrames<Net["frames"][number]>(
          message,
        ))
          net.frames.push({ dir: "up", type, requestId, submissionId, at: Date.now() });
      } catch {
        /* a frame that is not JSON is forwarded unrecorded */
      }
      upstream.send(message);
    });
    upstream.onMessage((message) => {
      if (entry.blackholed) return;
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(message));
      } catch {
        route.send(message);
        return;
      }
      net.frames.push({
        dir: "down",
        type: String(frame.type),
        at: Date.now(),
        ...(typeof frame.sessionId === "string" ? { sessionId: frame.sessionId } : {}),
      });
      if (net.dropServerFrame(frame)) return;
      route.send(JSON.stringify(net.rewrite(frame)));
    });
    route.onClose(() => net.live.delete(entry));
  });
  networks.set(context, net);
  return { context, net };
}

async function openPage(context: BrowserContext, holdPrincipalRead = false): Promise<Page> {
  const page = await context.newPage();
  await page.goto(holdPrincipalRead ? `${origin}/?holdPrincipalRead` : origin);
  await page.waitForFunction("window.__answers?.connected()");
  return page;
}

async function ask(page: Page, kind: Kind, command: string = kind): Promise<string> {
  const composer = page.locator("textarea.bk-composer");
  await composer.fill(command);
  // Connected transport can precede the validated draft-profile response.
  await page.waitForFunction(() => {
    const send = document.querySelector<HTMLElement>('[role="button"][aria-label="Send"]');
    const ready =
      send !== null &&
      send.getAttribute("aria-disabled") !== "true" &&
      send.getClientRects().length > 0;
    const control = (window as unknown as { __sendControl?: { waiting: boolean } }).__sendControl;
    if (!ready && control) control.waiting = true;
    return ready;
  });
  const before = await page.evaluate<string[]>("window.__answers.activeCardRequestIds()");
  await composer.press("Enter");
  const request = await page.waitForFunction((previous) => {
    const ids = (window as unknown as { __answers: { activeCardRequestIds(): string[] } }).__answers
      .activeCardRequestIds()
      .filter((id) => !previous.includes(id));
    return ids.length === 1 ? ids[0] : false;
  }, before);
  const requestId = (await request.jsonValue()) as string;
  await request.dispose();
  // Read the backend counter only after the new active card has arrived.
  expect(requestId).toBe(`toolu_${kind}_${sequence}`);
  return requestId;
}

/** Answer the visible card as a user would, with a nonempty (multibyte where possible) answer. */
async function answer(page: Page, kind: Kind): Promise<void> {
  if (kind === "ask_user") {
    await page.getByText(HARBOUR, { exact: true }).click();
    await page.getByText("Submit", { exact: true }).click();
  } else if (kind === "ask_user_list") {
    await page.getByRole("radio", { name: "Pack, Rope", exact: true }).click();
    await page.getByRole("button", { name: "Submit 1", exact: true }).click();
  } else if (kind === "ask_user_rank") {
    await page.getByRole("button", { name: "Keep this order", exact: true }).click();
  } else {
    await page.getByRole("textbox", { name: "Supply note", exact: true }).fill(NOTE);
    await page.getByRole("button", { name: "Submit", exact: true }).click();
  }
}

async function waitForState(page: Page, requestId: string, wanted: string, timeout = 20_000) {
  try {
    await page.waitForFunction(
      ([id, s]) =>
        (
          window as unknown as { __answers: { deliveries(): Record<string, { state: string }> } }
        ).__answers.deliveries()[id!]?.state === s,
      [requestId, wanted],
      { timeout },
    );
  } catch (error) {
    const pages = page.context().pages();
    const tabs = await Promise.all(
      pages.map(async (tab, index) => ({
        tab: index,
        snapshot: await tab
          .evaluate(() =>
            (
              window as unknown as { __answers: { snapshot(): Promise<unknown> } }
            ).__answers.snapshot(),
          )
          .catch((e: Error) => ({ snapshotError: e.message })),
      })),
    );
    const net = networks.get(page.context());
    console.error(
      "[answer-state-timeout]",
      JSON.stringify({
        requestId,
        wanted,
        requestedTab: pages.indexOf(page),
        tabs,
        settlements: settlements.get(requestId)?.length,
        network: net && {
          mode: net.mode,
          frames: net.frames,
          live: net.live.size,
          connections: net.connections,
        },
      }),
    );
    throw error;
  }
}

/** The online case's steps on an open page; returns the case's request id. */
async function answerOnline(page: Page, kind: Kind): Promise<string> {
  const requestId = await ask(page, kind);
  await answer(page, kind);
  await waitForState(page, requestId, "answered");
  await page.getByText(`Completed ${kind}`, { exact: true }).first().waitFor();
  expect(settlements.get(requestId)).toHaveLength(1);
  expect(settlements.get(requestId)![0]).toMatchObject(EXPECTED_RESULTS[kind]);
  expect(await page.locator('[data-answer-delivery="answered"] h4').textContent()).toBe("ANSWERED");
  // This session holds exactly its own exchange; a replayed foreign session
  // may hold another in its own buffer (#3834).
  expect(await page.evaluate<string[]>("window.__answers.activeCardRequestIds()")).toEqual([
    requestId,
  ]);
  return requestId;
}

const online = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

describe.skipIf(!executablePath)("answer delivery in a real browser", () => {
  for (const [source, theme] of [
    ["composer", "dark"],
    ["Other", "light"],
  ] as const) {
    test(`1051: oversized ${source} stays editable at 320px in ${theme}`, async () => {
      const { context, net } = await newContext(true);
      try {
        const page = await openPage(context);
        for (const css of ["../../ui-kit/dist/styles.css", "../dist/styles.css"]) {
          await page.addStyleTag({ content: await Bun.file(resolve(import.meta.dir, css)).text() });
        }
        await page.setViewportSize({ width: 320, height: 900 });
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(
          await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
        ).toBe(theme);
        const id = await ask(page, "ask_user");
        if (source === "Other") await page.getByRole("radio", { name: /Other/ }).click();
        const field =
          source === "composer"
            ? page.locator("textarea.bk-composer")
            : page.getByRole("textbox", { name: "Your own answer", exact: true });
        const submit = page.getByRole("button", { name: "Submit", exact: true });
        // While the question's turn runs, the composer button is Stop.
        const send = () => (source === "composer" ? field.press("Enter") : submit.tap());
        const limit = "x".repeat(20_000);
        await field.fill(limit + "!");
        const readAnnouncements = await page.evaluateHandle(() => {
          const words: string[] = [];
          const observer = new MutationObserver((records) => {
            for (const record of records) {
              const node = record.target.parentElement;
              const live = (record.target instanceof Element ? record.target : node)?.closest(
                '[data-answer-delivery="tooLong"] [role="status"]',
              );
              if (live) words.push(live.textContent ?? "");
            }
          });
          observer.observe(document.body, { childList: true, characterData: true, subtree: true });
          return () => {
            observer.disconnect();
            return words;
          };
        });
        const before = net.frames.length;
        await send();
        await waitForState(page, id, "tooLong");
        const footer = page.locator('[data-answer-delivery="tooLong"]');
        const tag = "CAN'T SEND · ANSWER TOO LONG";
        const body =
          "The host accepts up to 20,000 characters in one answer, so nothing was sent. Shorten it and submit again.";
        expect(await footer.locator("h4").textContent()).toBe(tag);
        expect(await footer.locator("p:not([role])").textContent()).toBe(body);
        expect(await footer.getByRole("button").count()).toBe(0);
        const meta = footer.getByText("20,001 / 20,000 characters", { exact: true });
        expect(
          await meta.evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return range.getClientRects().length;
          }),
        ).toBe(1);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
          true,
        );
        expect(await field.inputValue()).toBe(limit + "!");
        expect(
          await (source === "composer" ? field : footer.locator("h4")).evaluate(
            (el) => el === document.activeElement,
          ),
        ).toBe(true);
        expect(await (source === "composer" ? field : submit).isEnabled()).toBe(true);
        expect(await page.evaluate("window.__answers.snapshot()")).toMatchObject({
          held: [],
          persisted: [],
        });
        expect(
          net.frames
            .slice(before)
            .filter(
              (f) =>
                f.dir === "up" &&
                ["ask_user_response", "ask_answer_status", "chat_message"].includes(f.type),
            ),
        ).toEqual([]);
        await field.fill("  " + limit + "\u{1f30a} ");
        await footer.getByText("20,002 / 20,000 characters", { exact: true }).waitFor();
        expect(await readAnnouncements.evaluate((read) => read())).toEqual([`${tag}. ${body}`]);
        await field.fill(limit);
        await footer.waitFor({ state: "detached" });
        await send();
        await waitForState(page, id, "answered");
        const states = await page.evaluate<string[]>(
          "window.__answers.snapshot().then(s => s.transitions.flatMap(t => t.states?.map(d => d.state) ?? []))",
        );
        expect(states).toContain("saving");
        expect(states).toContain("awaiting");
        expect(settlements.get(id)).toEqual([{ answers: { "Which harbour first?": limit } }]);
      } finally {
        await context.close();
      }
    });
  }

  // Theme selects only colour tokens and `color-scheme`; no Other card
  // geometry, focus or settlement path branches on it. The paired cells keep
  // both painted themes and both widths (touch tap at 320px, Space at 1280px).
  // `Conversation/Answer theme` owns the consumer card's paint in both themes
  // (docs/process/theme-parity.md#answer-and-journal-coverage-runtime-cells).
  for (const [width, theme] of [
    [320, "dark"],
    [1280, "light"],
  ] as const) {
    test(`1887: Other has explicit current-text Submit at ${width}px in ${theme}`, async () => {
      const { context, net } = await newContext(width === 320);
      try {
        const page = await openPage(context);
        // The delivery harness is otherwise deliberately unstyled. These
        // layout cases need the real built consumer and kit stylesheets.
        for (const css of ["../../ui-kit/dist/styles.css", "../dist/styles.css"]) {
          await page.addStyleTag({ content: await Bun.file(resolve(import.meta.dir, css)).text() });
        }
        await page.setViewportSize({ width, height: 900 });
        await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
        expect(
          await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
          "OTHER_LAYOUT_USES_REAL_THEME",
        ).toBe(theme);
        const id = await ask(page, "ask_user");
        await page.getByRole("radio", { name: /Other/ }).click();
        const field = page.getByRole("textbox", { name: "Your own answer", exact: true });
        const submit = page.getByRole("button", { name: "Submit", exact: true });
        await field.fill("Scheria — Σχερίη");
        expect(await submit.count(), "OTHER_CUSTOM_TEXT_HAS_EXPLICIT_SUBMIT").toBe(1);
        await field.fill("   ");
        expect(await submit.getAttribute("aria-disabled"), "BLANK_OTHER_SUBMIT_DISABLED").toBe(
          "true",
        );
        await field.press("Enter");
        expect(
          net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response"),
        ).toHaveLength(0);
        await field.fill("Scheria — Σχερίη");
        // Editing survives switching away and back; the predefined choice
        // replaces Other in a single-select without submitting either draft.
        await page.getByRole("radio", { name: new RegExp(HARBOUR) }).click();
        expect(await field.count()).toBe(0);
        await page.getByRole("radio", { name: /Other/ }).click();
        expect(await field.inputValue()).toBe("Scheria — Σχερίη");
        await field.fill("Aeaea — Αἰαίη");
        await field.focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        expect(
          await submit.evaluate((el) => el === document.activeElement),
          "OTHER_SUBMIT_KEYBOARD_REACHABLE",
        ).toBe(true);
        expect(
          await submit.evaluate((el) => el.getBoundingClientRect().height),
          "OTHER_SUBMIT_TOUCH_HEIGHT",
        ).toBeGreaterThanOrEqual(44);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
          "OTHER_CARD_NO_OVERFLOW",
        ).toBe(true);
        if (width === 320) await submit.tap();
        else await submit.press("Space");
        await waitForState(page, id, "answered");
        expect(settlements.get(id), "OTHER_CURRENT_TEXT_SETTLES_ORIGINAL_REQUEST_ONCE").toEqual([
          { answers: { "Which harbour first?": "Aeaea — Αἰαίη" } },
        ]);
        expect(
          net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response"),
        ).toHaveLength(1);
      } finally {
        await context.close();
      }
    });
  }

  test("1887: multi-select Other retains predefined picks and refuses composing Enter", async () => {
    const { context, net } = await newContext();
    try {
      const page = await openPage(context);
      const id = await ask(page, "ask_user", "ask_user:multi");
      await page.getByRole("checkbox", { name: new RegExp(HARBOUR) }).click();
      await page.getByRole("checkbox", { name: /Other/ }).click();
      const field = page.getByRole("textbox", { name: "Your own answer", exact: true });
      await field.fill("Scheria — Σχερίη");
      await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
      expect(
        net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response"),
        "COMPOSING_ENTER_DOES_NOT_SUBMIT",
      ).toHaveLength(0);
      await page.getByRole("button", { name: "Submit", exact: true }).click();
      await waitForState(page, id, "answered");
      expect(settlements.get(id)).toEqual([
        { answers: { "Which harbour first?": `${HARBOUR}, Scheria — Σχερίη` } },
      ]);
    } finally {
      await context.close();
    }
  });

  test("1887: Other Enter still submits a single answer once", async () => {
    const { context, net } = await newContext();
    try {
      const page = await openPage(context);
      const id = await ask(page, "ask_user");
      await page.getByRole("radio", { name: /Other/ }).click();
      const field = page.getByRole("textbox", { name: "Your own answer", exact: true });
      await field.fill("Scheria — Σχερίη");
      await field.press("Enter");
      await waitForState(page, id, "answered");
      expect(settlements.get(id)).toEqual([
        { answers: { "Which harbour first?": "Scheria — Σχερίη" } },
      ]);
      expect(
        net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response"),
      ).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  test("1051: grouped keyboard Submit announces success only after admission", async () => {
    const { context, net } = await newContext();
    try {
      const page = await openPage(context);
      const id = await ask(page, "ask_user", "ask_user:group");
      await page.getByRole("radio", { name: /Other/ }).first().press("Space");
      const field = page.getByRole("textbox", { name: "Your own answer, Harbour", exact: true });
      const limit = "x".repeat(20_000);
      await field.fill(limit + "!");
      const submit = page.getByRole("button", { name: "Submit", exact: true });
      const live = page.locator("[data-group-live]");
      // Watch from before the last answer. The card says it is ready in a later
      // render than that answer, so a watch begun after it may or may not hear it.
      const announcements = await live.evaluateHandle((region) => {
        const words: string[] = [];
        new MutationObserver(() => words.push(region.textContent ?? "")).observe(region, {
          childList: true,
          characterData: true,
          subtree: true,
        });
        return words;
      });
      const ready = "All 2 answered. Submit is ready.";
      await page.getByRole("radio", { name: /Rope/ }).press("Enter");
      await page.waitForFunction((words) => words.length > 0, announcements);
      expect(await announcements.jsonValue(), "READY_BEFORE_THE_PRESS").toEqual([ready]);
      await submit.press("Space");
      await waitForState(page, id, "tooLong");
      const footer = page.locator('[data-answer-delivery="tooLong"]');
      expect(await footer.locator("h4").textContent()).toBe("CAN'T SEND · ANSWER TOO LONG");
      expect(await footer.locator("h4").evaluate((el) => el === document.activeElement)).toBe(true);
      expect(await announcements.jsonValue(), "NO_REJECTED_SUBMISSION").toEqual([ready]);
      expect(await field.inputValue()).toBe(limit + "!");
      expect(net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response")).toEqual(
        [],
      );
      await field.fill(limit);
      await footer.waitFor({ state: "detached" });
      await submit.press("Enter");
      await waitForState(page, id, "answered");
      expect(await announcements.jsonValue(), "ONE_ADMITTED_SUBMISSION").toEqual([
        ready,
        "All 2 answered. Submitted.",
      ]);
      expect(settlements.get(id)).toEqual([
        { answers: { "Which harbour first?": limit, "Which supplies?": "Rope" } },
      ]);
    } finally {
      await context.close();
    }
  });

  test("1051: a refused typed answer returns ahead of text typed while its admission waited", async () => {
    const { context, net } = await newContext();
    // The device refuses the first answer's write, once its turn comes.
    await context.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
        const page = window as unknown as { __noRoom?: boolean };
        const item = args[0] as { submissionId?: string } | null;
        if (page.__noRoom && item?.submissionId)
          throw new DOMException("No room in the hold.", "QuotaExceededError");
        return put.apply(this, args);
      };
    });
    try {
      const page = await openPage(context);
      const id = await ask(page, "ask_user");
      // Another holder of the lock every tab admits under: a real wait.
      await page.evaluate(async () => {
        const held = Promise.withResolvers<void>();
        const taken = Promise.withResolvers<void>();
        void navigator.locks.request("odysseus-answers:answers:admission", () => {
          taken.resolve();
          return held.promise;
        });
        await taken.promise;
        Object.assign(window, { __noRoom: true, __letGo: () => held.resolve() });
      });
      const composer = page.locator("textarea.bk-composer");
      await composer.fill("  Pylos,\n  then Sparta ");
      await composer.press("Enter");
      await waitForState(page, id, "saving");
      expect(await composer.inputValue(), "THE_ANSWER_LEFT_THE_FIELD").toBe("");
      await page.keyboard.type("Ask Nestor ");
      await page.evaluate("window.__letGo()");
      await waitForState(page, id, "notSaved");
      const both = "  Pylos,\n  then Sparta \n\nAsk Nestor ";
      await page.waitForFunction(
        (wrong) =>
          document.querySelector<HTMLTextAreaElement>("textarea.bk-composer")!.value !== wrong,
        "Ask Nestor ",
      );
      expect(await composer.inputValue(), "BOTH_TEXTS_KEPT").toBe(both);
      expect(net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response")).toEqual(
        [],
      );
      // The reader is still in the field: more keys and one Enter send it all.
      await page.evaluate("window.__noRoom = false");
      await page.keyboard.type("first");
      await page.keyboard.press("Enter");
      await waitForState(page, id, "answered");
      expect(settlements.get(id)).toEqual([
        { answers: { "Which harbour first?": `${both}first`.trim() } },
      ]);
      expect(await composer.inputValue()).toBe("");
    } finally {
      await context.close();
    }
  });

  test("1887: grouped Other draft submits with the sibling answer without Enter", async () => {
    const { context } = await newContext();
    try {
      const page = await openPage(context);
      const id = await ask(page, "ask_user", "ask_user:group");
      await page.getByRole("radio", { name: /Other/ }).first().click();
      await page
        .getByRole("textbox", { name: "Your own answer, Harbour", exact: true })
        .fill("Scheria — Σχερίη");
      await page.getByRole("radio", { name: /Rope/ }).click();
      await page.getByRole("button", { name: "Submit", exact: true }).click();
      await waitForState(page, id, "answered");
      expect(settlements.get(id)).toEqual([
        { answers: { "Which harbour first?": "Scheria — Σχερίη", "Which supplies?": "Rope" } },
      ]);
    } finally {
      await context.close();
    }
  });

  test("a first send waits for actual draft-profile facts, independently of connected transport", async () => {
    const { context, net } = await newContext();
    const requested = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    await context.route("**/api/drafts/*/profile", async (route) => {
      const response = await route.fetch();
      requested.resolve();
      await release.promise;
      await route.fulfill({ response }).catch(() => {});
    });
    let asking: Promise<string> | undefined;
    try {
      const page = await openPage(context);
      await requested.promise;
      const composer = page.locator("textarea.bk-composer");
      await composer.fill("ask_user_rank");
      const unavailable = page.getByRole("button", { name: "Send — unavailable", exact: true });
      await unavailable.waitFor();
      expect(await unavailable.isDisabled(), "CONNECTED_WITH_REAL_PROFILE_RESPONSE_HELD").toBe(
        true,
      );
      // An actual premature native Enter is correctly refused by the product.
      await composer.press("Enter");
      expect(
        net.frames.filter((frame) => frame.dir === "up" && frame.type === "chat_message"),
      ).toHaveLength(0);
      expect(await page.evaluate<string[]>("window.__answers.activeCardRequestIds()")).toEqual([]);
      await page.evaluate(() => {
        const control = { waiting: false, keyup: false };
        Object.assign(window, { __sendControl: control });
        document.addEventListener(
          "keyup",
          (event) => {
            if (event.key === "Enter") control.keyup = true;
          },
          { once: true },
        );
      });
      // The response is released only after the helper reaches its readiness
      // guard or its actual Enter completes. This orders the old lost-send
      // premise without a sleep or a weaker product gate.
      asking = ask(page, "ask_user_rank");
      void asking.catch(() => {});
      await page.waitForFunction(() => {
        const control = (
          window as unknown as { __sendControl: { waiting: boolean; keyup: boolean } }
        ).__sendControl;
        return control.waiting || control.keyup;
      });
      const premature = await page.evaluate(() => {
        const control = (
          window as unknown as { __sendControl: { waiting: boolean; keyup: boolean } }
        ).__sendControl;
        return control.keyup && !control.waiting;
      });
      release.resolve();
      if (premature) {
        await page.getByRole("button", { name: "Send", exact: true }).waitFor();
        expect(
          net.frames.filter((frame) => frame.dir === "up" && frame.type === "chat_message"),
          "SHARED_HELPER_SENT_AFTER_PROFILE_READINESS",
        ).toHaveLength(1);
      }
      const requestId = await asking;
      await answer(page, "ask_user_rank");
      await waitForState(page, requestId, "answered");
      expect(
        net.frames.filter((frame) => frame.dir === "up" && frame.type === "chat_message"),
      ).toHaveLength(1);
      expect(settlements.get(requestId)).toHaveLength(1);
      expect(settlements.get(requestId)![0]).toMatchObject(EXPECTED_RESULTS.ask_user_rank);
    } finally {
      release.resolve();
      await context.close();
      await asking?.catch(() => {});
    }
  });
  // The hello/restore race is kind-independent. The manager keeps all four
  // kinds x empty/stale reads; native online/reload adapters remain below.
  test("ask_user: a stored principal read completed after hello still permits the first offline queue", async () => {
    const { context, net } = await newContext();
    try {
      const page = await openPage(context, true);
      await page.waitForFunction("window.__answers.principalReadWaiting()");
      // The hello's own read of the login it recorded must not stand in for the
      // startup read, which is the one held here.
      await page.waitForFunction("window.__answers.laterPrincipalRead()");
      expect(await page.evaluate("window.__answers.storedPrincipal()")).toBeNull();
      const requestId = await ask(page, "ask_user");
      await page.evaluate("window.__answers.finishPrincipalRead()");
      net.mode = "refuse";
      net.cut();
      await page.waitForFunction("!window.__answers.connected()");
      await answer(page, "ask_user");
      // Observe either completed admission outcome so a broken real hello
      // hookup fails on queue authority instead of exhausting the queued wait.
      await page.waitForFunction((id) => {
        const state = (
          window as unknown as { __answers: { deliveries(): Record<string, { state: string }> } }
        ).__answers.deliveries()[id]?.state;
        return state === "queued" || state === "notSaved";
      }, requestId);
      expect(
        await page.evaluate(
          (id) =>
            (
              window as unknown as {
                __answers: { deliveries(): Record<string, { state: string }> };
              }
            ).__answers.deliveries()[id]?.state,
          requestId,
        ),
        "REAL_HELLO_PRESERVES_OFFLINE_QUEUE_AUTHORITY",
      ).toBe("queued");
      await waitForState(page, requestId, "queued");
      expect(settlements.get(requestId)).toEqual([]);
      net.mode = "pass";
      await online(page);
      await waitForState(page, requestId, "answered");
      expect(settlements.get(requestId)).toHaveLength(1);
      expect(settlements.get(requestId)![0]).toMatchObject(EXPECTED_RESULTS.ask_user);
    } finally {
      await context.close();
    }
  });

  for (const kind of KINDS) {
    test(`${kind}: online, the card says Answered only after the host's receipt, and the backend gets it once`, async () => {
      const { context } = await newContext();
      try {
        await answerOnline(await openPage(context), kind);
      } finally {
        await context.close();
      }
    });

    test(`${kind}: submitted offline, reloaded, then reconnected: restored, revalidated and accepted once`, async () => {
      const { context, net } = await newContext();
      try {
        const page = await openPage(context);
        const requestId = await ask(page, kind);
        net.mode = "refuse";
        net.cut();
        await page.waitForFunction("!window.__answers.connected()");
        await answer(page, kind);
        await waitForState(page, requestId, "queued");
        expect(await page.locator('[data-answer-delivery="queued"] h4').textContent()).toBe(
          "NOT SENT YET · SAVED ON THIS DEVICE",
        );
        expect(settlements.get(requestId)).toEqual([]);

        // A reload while offline: the submitted answer comes back from this device.
        await page.reload();
        await page.waitForFunction("window.__answers !== undefined");
        await waitForState(page, requestId, "queued");
        const held = await page.evaluate(() =>
          (
            window as unknown as {
              __answers: { held(): Array<{ submissionId: string; payload: unknown }> };
            }
          ).__answers.held(),
        );
        expect(held).toHaveLength(1);
        expect(held[0]!.payload).toMatchObject({ kind, ...EXPECTED_RESULTS[kind] });
        expect(settlements.get(requestId)).toEqual([]);

        net.mode = "pass";
        await online(page);
        await waitForState(page, requestId, "answered");
        expect(settlements.get(requestId)).toHaveLength(1);
        expect(settlements.get(requestId)![0]).toMatchObject(EXPECTED_RESULTS[kind]);
        // Status before replay: the page asked before it answered again.
        const up = net.frames.filter((f) => f.dir === "up").map((f) => f.type);
        expect(up.indexOf("ask_answer_status")).toBeGreaterThan(-1);
        expect(up.indexOf("ask_answer_status")).toBeLessThan(up.lastIndexOf(`${kind}_response`));
        // One card for the request after history replay and re-delivery.
        await page.getByText(`Completed ${kind}`, { exact: true }).first().waitFor();
        // "Completed" is the backend's reply to the answer, which can render
        // before the reconnect's history replay restores the exchange. Wait
        // for the exchange, then require exactly one (#5918).
        await page.waitForFunction("window.__answers.activeCardRequestIds().length > 0");
        expect(await page.evaluate<string[]>("window.__answers.activeCardRequestIds()")).toEqual([
          requestId,
        ]);
        expect(
          await page.evaluate(() =>
            (window as unknown as { __answers: { held(): unknown[] } }).__answers.held(),
          ),
        ).toEqual([]);
      } finally {
        await context.close();
      }
    });
  }

  test("a receipt lost in flight resolves to Answered on the 5-second check, without a second settlement", async () => {
    const { context, net } = await newContext();
    let page: Page | undefined;
    type Snapshot = {
      sends: Array<{
        id: number;
        type: string;
        requestId?: string;
        submissionId?: string;
        probeId?: string;
        timers: number[];
      }>;
      timers: Array<{
        id: number;
        scope: number;
        delay: number;
        at: number;
        fired: number;
        clears: number;
      }>;
      errors: number;
    };
    const snapshot = () =>
      page!.evaluate(() =>
        (
          window as unknown as { __receiptTimers: { snapshot(): Snapshot } }
        ).__receiptTimers.snapshot(),
      );
    const nativeWait = { polls: 0, waitedMs: 0 };
    const nativeUntil = async (
      ready: () => Promise<boolean>,
      label = "RECEIPT_NATIVE_COMPLETION_MISSING",
    ) => {
      const deadline = performance.now() + watchdogMs(5_000);
      while (!(await ready())) {
        if (performance.now() >= deadline) throw new Error(label);
        const started = performance.now();
        await Bun.sleep(10);
        nativeWait.polls++;
        nativeWait.waitedMs += performance.now() - started;
      }
    };
    try {
      page = await context.newPage();
      await page.clock.install({ time: new Date("2026-07-12T12:00:00Z") });
      await page.goto(origin);
      await page.waitForFunction("window.__answers?.connected()");
      const requestId = await ask(page, "ask_user");
      await page.evaluate(installReceiptWatchdogObserver, requestId);
      let dropped = 0;
      const pongs: string[] = [],
        receipts: Array<{ requestId: unknown; submissionId: unknown; state: unknown }> = [];
      net.dropServerFrame = (f) => {
        const metadata = f as {
          probeId?: unknown;
          requestId?: unknown;
          submissionId?: unknown;
          state?: unknown;
        };
        if (f.type === "pong" && typeof metadata.probeId === "string") pongs.push(metadata.probeId);
        if (f.type === "ask_answer_receipt")
          receipts.push({
            requestId: metadata.requestId,
            submissionId: metadata.submissionId,
            state: metadata.state,
          });
        return f.type === "ask_answer_receipt" && dropped++ === 0;
      };
      const wallStarted = performance.now();
      const started = await page.evaluate(() => Date.now());
      await answer(page, "ask_user");
      await waitForState(page, requestId, "awaiting");
      expect(await page.locator('[data-answer-delivery="awaiting"] h4').textContent()).toBe(
        "SENT · WAITING FOR THE HOST",
      );
      await nativeUntil(async () => dropped === 1);
      const initial = await snapshot();
      const answerSend = initial.sends.filter(
        (s) => s.type === "ask_user_response" && s.requestId === requestId,
      );
      expect(answerSend, "ONE_NATIVE_ANSWER_SEND").toHaveLength(1);
      expect(answerSend[0]!.timers, "UNAMBIGUOUS_RECEIPT_TIMER_OWNER").toHaveLength(1);
      const first = initial.timers[answerSend[0]!.timers[0]!]!;
      expect(initial.errors, "RECEIPT_OBSERVER_VALID").toBe(0);
      expect(first.delay, "DEFAULT_RECEIPT_REGISTRATION").toBe(5_000);
      const remaining = first.at + 5_000 - (await page.evaluate(() => Date.now()));
      expect(remaining, "RECEIPT_CLOCK_PAUSED_BEFORE_DEADLINE").toBeGreaterThan(1);
      await page.clock.pauseAt(first.at + 5_000 - 1);
      expect((await snapshot()).timers[first.id]!.fired, "RECEIPT_NOT_EARLY").toBe(0);
      expect(
        net.frames.filter((f) => f.dir === "up" && f.type === "ask_answer_status"),
      ).toHaveLength(0);
      expect(
        await page.evaluate(
          (id) =>
            (
              window as unknown as {
                __answers: { deliveries(): Record<string, { state: string }> };
              }
            ).__answers.deliveries()[id]?.state,
          requestId,
        ),
        "RECEIPT_STILL_AWAITING_BEFORE_DEADLINE",
      ).toBe("awaiting");
      await page.clock.runFor(1);
      expect((await snapshot()).timers[first.id]!.fired, "RECEIPT_AT_DEADLINE").toBe(1);
      await nativeUntil(
        async () =>
          (await snapshot()).sends.some(
            (s) => s.type === "ask_answer_status" && s.requestId === requestId,
          ),
        "RECEIPT_STATUS_QUERY_MISSING",
      );
      await nativeUntil(async () =>
        page!.evaluate(
          (id) =>
            (
              window as unknown as {
                __answers: { deliveries(): Record<string, { state: string }> };
              }
            ).__answers.deliveries()[id]?.state === "answered",
          requestId,
        ),
      );
      await waitForState(page, requestId, "answered", 15_000);
      const elapsed = (await page.evaluate(() => Date.now())) - started;
      expect(dropped).toBe(2);
      expect(elapsed).toBeGreaterThanOrEqual(4_500);
      expect(settlements.get(requestId)).toHaveLength(1);
      const accepted = await snapshot();
      const status = accepted.sends.filter(
        (s) => s.type === "ask_answer_status" && s.requestId === requestId,
      );
      expect(status).toHaveLength(1);
      expect(status[0]!.submissionId).toBe(answerSend[0]!.submissionId);
      expect(status[0]!.timers, "UNAMBIGUOUS_REARMED_TIMER_OWNER").toHaveLength(1);
      const rearmed = accepted.timers[status[0]!.timers[0]!]!;
      expect(rearmed.delay, "DEFAULT_REARMED_RECEIPT_REGISTRATION").toBe(5_000);
      expect(rearmed.clears, "ACCEPTED_RECEIPT_CANCELS_WATCHDOG").toBeGreaterThan(0);
      const ping = accepted.sends.filter((s) => s.type === "ping");
      expect(ping, "RECEIPT_CALLBACK_PROBES_NATIVE_SOCKET").toHaveLength(1);
      expect(ping[0]!.timers, "UNAMBIGUOUS_LIVENESS_TIMER_OWNER").toHaveLength(1);
      await nativeUntil(
        async () =>
          pongs.includes(ping[0]!.probeId!) &&
          (await snapshot()).timers[ping[0]!.timers[0]!]!.clears > 0,
      );
      expect(receipts).toEqual([
        { requestId, submissionId: answerSend[0]!.submissionId, state: "accepted" },
        { requestId, submissionId: answerSend[0]!.submissionId, state: "accepted" },
      ]);
      expect(net.connections, "CORRELATED_PONG_RETAINS_SOCKET").toBe(1);
      expect(await page.evaluate<boolean>("window.__answers.connected()")).toBe(true);
      await page.clock.runFor(5_001);
      const after = await snapshot();
      expect(after.timers[rearmed.id]!.fired, "NO_RETIRED_RECEIPT_CALLBACK").toBe(0);
      expect(after.sends.filter((s) => s.type === "ask_answer_status")).toHaveLength(1);
      expect(after.sends.filter((s) => s.type === "ask_user_response")).toHaveLength(1);
      expect(settlements.get(requestId)).toHaveLength(1);
      expect(after.errors, "RECEIPT_OBSERVER_VALID_AFTER_COMPLETION").toBe(0);
      console.log(
        "[measure] lost receipt",
        JSON.stringify({
          logicalMs: elapsed,
          nativeMs: performance.now() - wallStarted,
          ...nativeWait,
          timers: after,
        }),
      );
    } finally {
      try {
        if (page && !page.isClosed())
          expect(
            await page.evaluate(
              () =>
                (
                  window as unknown as {
                    __receiptTimers?: { dispose(): { restored: boolean; errors: number } };
                  }
                ).__receiptTimers?.dispose() ?? { restored: true, errors: 0 },
            ),
          ).toEqual({ restored: true, errors: 0 });
      } finally {
        await context.close();
      }
    }
  });

  test("a host without receipt support: Update needed, and nothing settles", async () => {
    const { context, net } = await newContext();
    net.rewrite = (f) => {
      if (f.type !== "server_hello") return f;
      const { askReceipts: _gone, ...capabilities } = f.capabilities as Record<string, boolean>;
      return { ...f, protocolRev: 4, capabilities };
    };
    try {
      const page = await openPage(context);
      const requestId = await ask(page, "ask_user_rank");
      await answer(page, "ask_user_rank");
      await waitForState(page, requestId, "update");
      expect(await page.locator('[data-answer-delivery="update"] h4').textContent()).toBe(
        "CAN'T SEND · UPDATE NEEDED",
      );
      await page.waitForTimeout(500);
      expect(settlements.get(requestId)).toEqual([]);
      expect(
        net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_rank_response"),
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("storage that refuses writes: Not saved, nothing sent, the card stays editable", async () => {
    const { context, net } = await newContext();
    await context.addInitScript(() => {
      IDBFactory.prototype.open = function () {
        throw new DOMException("The storage is unavailable.", "UnknownError");
      };
    });
    try {
      const page = await openPage(context);
      const requestId = await ask(page, "ask_user_form");
      await answer(page, "ask_user_form");
      await waitForState(page, requestId, "notSaved");
      expect(await page.locator('[data-answer-delivery="notSaved"] h4').textContent()).toBe(
        "NOT SAVED ON THIS DEVICE",
      );
      expect(
        await page.getByRole("textbox", { name: "Supply note", exact: true }).inputValue(),
      ).toBe(NOTE);
      expect(
        net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_form_response"),
      ).toEqual([]);
      expect(settlements.get(requestId)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("a different principal on reconnect signs the queued answer out, unsent", async () => {
    const { context, net } = await newContext();
    try {
      const page = await openPage(context);
      const requestId = await ask(page, "ask_user_list");
      net.mode = "refuse";
      net.cut();
      await page.waitForFunction("!window.__answers.connected()");
      await answer(page, "ask_user_list");
      await waitForState(page, requestId, "queued");
      net.rewrite = (f) =>
        f.type === "server_hello" ? { ...f, principalKey: "another-principal-key00" } : f;
      net.mode = "pass";
      await online(page);
      await waitForState(page, requestId, "signedOut");
      expect(await page.locator('[data-answer-delivery="signedOut"] h4').textContent()).toBe(
        "NOT SENT · SIGNED OUT",
      );
      expect(
        net.frames.filter(
          (f) =>
            f.dir === "up" &&
            (f.type === "ask_user_list_response" || f.type === "ask_answer_status"),
        ),
      ).toEqual([]);
      expect(settlements.get(requestId)).toEqual([]);
    } finally {
      await context.close();
    }
  });

  // #3834: cases share one host. When the previous case's turn is still
  // registered as the next page connects, the host's snapshot-on-connect
  // replays that session to the page, which keeps it in a second buffer. This
  // holds that ordering on purpose: the online steps count this session only.
  test("ask_user: online after the previous case's session is replayed at connect, the count is this session's own", async () => {
    const first = await newContext();
    let second: Awaited<ReturnType<typeof newContext>> | undefined;
    const arrived = Promise.withResolvers<void>(),
      released = Promise.withResolvers<void>();
    try {
      // Snapshot-on-connect replays only when exactly one turn is running, so
      // an earlier case's turn still leaving the host would hide the replay.
      await until(() => !app!.isTurnActive(), "an earlier case's turn to leave the host", 20_000);
      const previous = await openPage(first.context);
      const oldId = await ask(previous, "ask_user");
      const oldSession = await previous.evaluate<string | null>("window.__answers.activeSession()");
      expect(oldSession).toBe(`odysseus-answers-${sequence}`);
      resultGate = { arrived: arrived.resolve, released: released.promise };
      await answer(previous, "ask_user");
      await arrived.promise;
      await waitForState(previous, oldId, "answered");
      // The previous case ends while its finished turn is still registered.
      await first.context.close();
      second = await newContext();
      const net = second.net;
      const page = await openPage(second.context);
      await until(
        () =>
          net.frames.some(
            (f) => f.dir === "down" && f.type === "session_info" && f.sessionId === oldSession,
          ),
        () => net.frames,
        20_000,
      );
      resultGate = undefined;
      released.resolve();
      await page.waitForFunction(
        ([session, id]) =>
          (
            window as unknown as {
              __answers: { sessionCardRequestIds(): Record<string, string[]> };
            }
          ).__answers
            .sessionCardRequestIds()
            [session!]?.includes(id!) === true,
        [oldSession, oldId],
      );
      const id = await answerOnline(page, "ask_user");
      expect(
        await page.evaluate<Record<string, string[]>>("window.__answers.sessionCardRequestIds()"),
        "TWO_SESSION_BUFFERS_AT_THE_COUNT",
      ).toEqual({ [oldSession!]: [oldId], [`odysseus-answers-${sequence}`]: [id] });
    } finally {
      resultGate = undefined;
      released.resolve();
      await second?.context.close();
      await first.context.close();
    }
  });

  test("ASK_RETURNS_NEW_CARD_IDENTITY: completed running turn replay cannot identify a new ask", async () => {
    const first = await newContext();
    let second: Awaited<ReturnType<typeof newContext>> | undefined;
    let release!: () => void;
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const previous = await openPage(first.context);
      const oldId = await ask(previous, "ask_user");
      resultGate = { arrived, released };
      await answer(previous, "ask_user");
      await waiting;
      await waitForState(previous, oldId, "answered");
      second = await newContext();
      const page = await openPage(second.context);
      // Real connect replay, with no browser store injection.
      await page.waitForFunction("window.__answers.cards() === 1");
      expect(await page.evaluate<string[]>("window.__answers.activeCardRequestIds()")).toEqual([]);
      const id = await ask(page, "ask_user");
      await page.waitForFunction("window.__answers.activeCardRequestIds().length === 1");
      const actual = await page.evaluate<string[]>("window.__answers.activeCardRequestIds()");
      expect(id, "ASK_RETURNS_NEW_CARD_IDENTITY").toBe(actual[0]!);
      expect(id).not.toBe(oldId);
      await answer(page, "ask_user");
      await waitForState(page, id, "answered");
      expect(settlements.get(id)).toEqual([EXPECTED_RESULTS.ask_user]);
    } finally {
      resultGate = undefined;
      release();
      await second?.context.close();
      await first.context.close();
    }
  });

  test("two tabs: one owns the queued answer, the other mirrors it read-only; the host settles it once", async () => {
    const { context, net } = await newContext();
    try {
      const a = await openPage(context);
      const requestId = await ask(a, "ask_user");
      const b = await openPage(context);
      await b.waitForFunction((id) => {
        const ids = (
          window as unknown as { __answers: { activeCardRequestIds(): string[] } }
        ).__answers.activeCardRequestIds();
        return ids.length === 1 && ids[0] === id;
      }, requestId);
      expect(await b.evaluate<string[]>("window.__answers.activeCardRequestIds()")).toEqual([
        requestId,
      ]);
      net.mode = "refuse";
      net.cut();
      await a.waitForFunction("!window.__answers.connected()");
      await answer(a, "ask_user");
      await waitForState(a, requestId, "queued");
      await waitForState(b, requestId, "queued");
      const mirror = await b.evaluate(
        (id) =>
          (
            window as unknown as {
              __answers: { deliveries(): Record<string, { mirror?: boolean }> };
            }
          ).__answers.deliveries()[id]?.mirror,
        requestId,
      );
      expect(mirror).toBe(true);
      expect(
        await b
          .locator('[data-answer-delivery="queued"]')
          .getByRole("button", { name: "Cancel sending" })
          .count(),
      ).toBe(0);
      net.mode = "pass";
      await online(a);
      await online(b);
      await waitForState(a, requestId, "answered");
      await waitForState(b, requestId, "answered");
      expect(settlements.get(requestId)).toHaveLength(1);
      const answers = net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response");
      expect(answers).toHaveLength(1);
    } finally {
      await context.close();
    }
  });

  // The roster names the prefix that says which calls are questions, and it can
  // arrive after the replay. Held here, so the order is the test's.
  test.each([
    ["the shipped", SHIPPED_PREFIX],
    ["its backend's own", "odyssey_"],
  ])(
    "two tabs: a replayed question with %s prefix keeps its card and its answer when the backend roster arrives after it",
    async (_, prefix) => {
      const { context } = await newContext();
      const roster = Promise.withResolvers<void>();
      toolPrefix = prefix;
      try {
        const a = await openPage(context);
        const requestId = await ask(a, "ask_user");
        const held = Promise.withResolvers<void>();
        await context.route(/\/api\/bootstrap(\?|$)/, async (route) => {
          held.resolve();
          await roster.promise;
          await route.continue();
        });
        const b = await openPage(context);
        await held.promise;
        const active = () => b.evaluate<string[]>("window.__answers.activeCardRequestIds()");
        await b.waitForFunction("window.__answers.activeCardTurns().some(Boolean)");
        expect(await active()).toEqual([requestId]);
        expect(await b.evaluate<boolean>("window.__answers.rosterKnown()"), "ROSTER_HELD").toBe(
          false,
        );
        const turns = await b.evaluate<string[]>("window.__answers.activeCardTurns()");
        roster.resolve();
        await b.waitForFunction("window.__answers.rosterKnown()");
        expect(await active(), "LATE_ROSTER_KEEPS_CARD").toEqual([requestId]);
        expect(
          await b.evaluate<string[]>("window.__answers.activeCardTurns()"),
          "LATE_ROSTER_KEEPS_TURN",
        ).toEqual(turns);
        await answer(b, "ask_user");
        await waitForState(b, requestId, "answered");
        expect(settlements.get(requestId)).toEqual([EXPECTED_RESULTS.ask_user]);
      } finally {
        toolPrefix = SHIPPED_PREFIX;
        roster.resolve();
        await context.close();
      }
    },
  );

  test("two tabs: a delayed cancellation reaches the mirror after an empty takeover read", async () => {
    const { context, net } = await newContext();
    const b = await context.newPage();
    try {
      const a = await openPage(context);
      const requestId = await ask(a, "ask_user");
      await b.goto(`${origin}/?takeover=b`);
      await b.waitForFunction(
        "window.__answers?.connected() && window.__answers.activeCardRequestIds().length===1",
      );
      net.mode = "refuse";
      net.cut();
      await a.waitForFunction("!window.__answers.connected()");
      await answer(a, "ask_user");
      await waitForState(a, requestId, "queued");
      await waitForState(b, requestId, "queued");
      await b.evaluate((id) => {
        const api = (
          window as unknown as {
            __answers: {
              deliveries(): Record<string, { submissionId: string }>;
              takeover: import("./fixtures/answer-takeover-control").TakeoverControl;
            };
          }
        ).__answers;
        api.takeover.arm(id, api.deliveries()[id]!.submissionId, true);
      }, requestId);
      await a.getByRole("button", { name: "Cancel sending" }).click();
      await waitForState(a, requestId, "cancelled");
      await b.waitForFunction(
        "window.__answers.takeover.status().takeoverDone && window.__answers.takeover.status().removedCaptured",
      );
      expect(await b.evaluate<string>("window.__answers.takeover.status().error")).toBe("");
      await b.evaluate<unknown>("window.__answers.takeover.releaseAll()");
      expect(
        await b.evaluate<unknown>(
          "Object.values(window.__answers.deliveries()).map(d => [d.state,d.mirror])",
        ),
      ).toEqual([["cancelled", true]]);
      expect(net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response")).toEqual(
        [],
      );
    } finally {
      try {
        const result = await b
          .evaluate<{ restored: boolean } | undefined>("window.__answers?.takeover?.dispose()")
          .catch(() => undefined);
        if (result) expect(result.restored).toBe(true);
      } finally {
        await context.close();
      }
    }
  });

  test("two tabs: a forgotten takeover cannot regress the host's answered outcome", async () => {
    let contextDeadline: ReturnType<typeof setTimeout> | undefined;
    const { context, net } = await newContext(false, (owned) => {
      contextDeadline = setTimeout(() => {
        void owned.close();
      }, 29_000);
    });
    // Register owned cleanup before the first page/fixture await. Context close
    // cancels pages even when a gate or its cleanup acknowledgement times out.
    const cleanup = async () => {
      try {
        const receipts = await Promise.all(
          context.pages().map((page) =>
            page
              .evaluate(() => {
                const api = (
                  window as unknown as {
                    __answers?: {
                      takeover?: import("./fixtures/answer-takeover-control").TakeoverControl;
                    };
                  }
                ).__answers?.takeover;
                api?.releaseAll();
                return api?.dispose();
              })
              .catch(() => {}),
          ),
        );
        for (const receipt of receipts) if (receipt) expect(receipt.restored).toBe(true);
      } finally {
        clearTimeout(contextDeadline);
        await context.close();
      }
    };
    type ControlledWindow = {
      __answers: {
        deliveries(): Record<string, { submissionId: string; state: string; mirror?: boolean }>;
        takeover: import("./fixtures/answer-takeover-control").TakeoverControl;
      };
    };
    try {
      const a = await context.newPage();
      await a.goto(`${origin}/?takeover=a`);
      await a.waitForFunction("window.__answers?.connected()");
      const requestId = await ask(a, "ask_user");
      const b = await context.newPage();
      await b.goto(`${origin}/?takeover=b`);
      await b.waitForFunction((id) => {
        const api = (
          window as unknown as {
            __answers?: { connected(): boolean; activeCardRequestIds(): string[] };
          }
        ).__answers;
        const ids = api?.activeCardRequestIds() ?? [];
        return api?.connected() && ids.length === 1 && ids[0] === id;
      }, requestId);
      expect(await b.evaluate<string[]>("window.__answers.activeCardRequestIds()")).toEqual([
        requestId,
      ]);
      net.mode = "refuse";
      net.cut();
      await a.waitForFunction("!window.__answers.connected()");
      await answer(a, "ask_user");
      await waitForState(a, requestId, "queued");
      await waitForState(b, requestId, "queued");
      const owner = await a.evaluate(
        (id) => (window as unknown as ControlledWindow).__answers.deliveries()[id]!,
        requestId,
      );
      const mirror = await b.evaluate(
        (id) => (window as unknown as ControlledWindow).__answers.deliveries()[id]!,
        requestId,
      );
      expect(mirror.mirror).toBe(true);
      expect(mirror.submissionId).toBe(owner.submissionId);
      expect(owner.submissionId.length).toBeGreaterThan(0);
      expect(
        await b
          .locator('[data-answer-delivery="queued"]')
          .getByRole("button", { name: "Cancel sending" })
          .count(),
      ).toBe(0);
      const submissionId = owner.submissionId;
      for (const page of [a, b])
        await page.evaluate(
          ({ requestId, submissionId }) =>
            (window as unknown as ControlledWindow).__answers.takeover.arm(requestId, submissionId),
          { requestId, submissionId },
        );
      net.mode = "pass";
      await online(a);
      await online(b);
      await a.waitForFunction(
        () => (window as unknown as ControlledWindow).__answers.takeover.status().removeEntered,
        undefined,
        { timeout: 20_000 },
      );
      await b.waitForFunction(
        () => {
          const s = (window as unknown as ControlledWindow).__answers.takeover.status();
          return s.error || (s.loadCaptured && s.removedCaptured);
        },
        undefined,
        { timeout: 20_000 },
      );
      expect(
        await b.evaluate(
          () => (window as unknown as ControlledWindow).__answers.takeover.status().error,
        ),
      ).toBe("");
      await b.waitForFunction("window.__answers.connected()", undefined, { timeout: 20_000 });
      await b.evaluate(() =>
        (window as unknown as ControlledWindow).__answers.takeover.deliverRemoved(),
      );
      const removed = await b.evaluate(
        (id) => (window as unknown as ControlledWindow).__answers.deliveries()[id],
        requestId,
      );
      expect(removed?.state).toBe("answered");
      expect(removed?.mirror).toBe(true);
      await a.evaluate(() =>
        (window as unknown as ControlledWindow).__answers.takeover.finishRemove(),
      );
      const effects = await b.evaluate(() =>
        (window as unknown as ControlledWindow).__answers.takeover.finishLoad(),
      );
      // Keep the original terminal wait first: a guard-removal mutation must
      // fail this named outcome after completion of the same controlled gates.
      let terminalError: unknown;
      try {
        await waitForState(a, requestId, "answered");
        await waitForState(b, requestId, "answered");
      } catch (error) {
        terminalError = error;
      }
      const answers = net.frames.filter((f) => f.dir === "up" && f.type === "ask_user_response");
      expect(settlements.get(requestId)).toEqual([EXPECTED_RESULTS.ask_user]);
      expect(answers).toHaveLength(1);
      expect(answers[0]?.requestId).toBe(requestId);
      expect(answers[0]?.submissionId).toBe(submissionId);
      console.error(
        "[takeover-control-complete]",
        JSON.stringify({
          requestId,
          submissionId,
          effects,
          expectedResult: true,
          settlementCount: settlements.get(requestId)?.length,
          answerFrames: answers.length,
          sameIds: answers[0]?.requestId === requestId && answers[0]?.submissionId === submissionId,
          terminalError: terminalError ? String(terminalError) : null,
        }),
      );
      if (terminalError) throw terminalError;
      expect(effects).toEqual({
        publications: 0,
        statusQueries: 0,
        watchdogs: 0,
        takeoverDone: true,
      });
      expect(
        await a.evaluate(
          (id) => (window as unknown as ControlledWindow).__answers.deliveries()[id]?.submissionId,
          requestId,
        ),
      ).toBe(submissionId);
      expect(
        await b.evaluate(
          (id) => (window as unknown as ControlledWindow).__answers.deliveries()[id]?.submissionId,
          requestId,
        ),
      ).toBe(submissionId);
    } finally {
      await cleanup();
    }
  });

  test("a corrupt stored answer is dropped on load and never sent", async () => {
    const { context, net } = await newContext();
    try {
      const page = await openPage(context);
      await page.evaluate(
        () =>
          new Promise<void>((done, fail) => {
            const req = indexedDB.open("odysseus-answers:answers", 1);
            req.onsuccess = () => {
              const tx = req.result.transaction("answers", "readwrite");
              tx.objectStore("answers").put({
                v: 1,
                submissionId: "corrupt-1",
                requestId: "toolu_x",
                payload: { kind: "ask_user", answers: 7 },
              });
              tx.oncomplete = () => done();
              tx.onerror = () => fail(tx.error);
            };
            req.onerror = () => fail(req.error);
          }),
      );
      await page.reload();
      await page.waitForFunction("window.__answers?.connected()");
      await page.waitForTimeout(300);
      expect(
        await page.evaluate(() =>
          (window as unknown as { __answers: { held(): unknown[] } }).__answers.held(),
        ),
      ).toEqual([]);
      expect(
        net.frames.filter(
          (f) =>
            f.dir === "up" && (f.type === "ask_user_response" || f.type === "ask_answer_status"),
        ),
      ).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("Liveness B: a blackholed idle socket is probed after 15 s, replaced 5 s later, and resyncs", async () => {
    const { context, net } = await newContext();
    try {
      const page = await context.newPage();
      // Install before app timers exist. Native sockets, host, IndexedDB and
      // event delivery stay real; only this page's JS clock is controlled.
      await installPausedLivenessClock(page);
      await page.addInitScript(() => {
        const frames: Array<{
          dir: string;
          type: string;
          probeId?: string;
          at: number;
          sessionId?: string;
          lifecycleOutcome?: string | null;
          status?: string;
        }> = [];
        const NativeSocket = WebSocket;
        class ObservedSocket extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            this.addEventListener("message", (event) => {
              const frame = JSON.parse(event.data);
              // Record delivery only; the later page evaluation and synchronous
              // production handler establish the clock-advance barrier.
              queueMicrotask(() =>
                frames.push({
                  dir: "down",
                  type: frame.type,
                  probeId: frame.probeId,
                  at: Date.now(),
                  sessionId: frame.sessionId ?? frame.lifecycle?.sessionId,
                  lifecycleOutcome: frame.lifecycle?.outcome,
                  status: frame.status,
                }),
              );
            });
          }
          override send(data: Parameters<WebSocket["send"]>[0]) {
            if (typeof data === "string") {
              const frame = JSON.parse(data);
              // A hello's requests are answered like frames of their own (#6278).
              for (const { type, probeId } of [frame, ...(frame.bootstrap?.requests ?? [])])
                frames.push({ dir: "up", type, probeId, at: Date.now() });
            }
            super.send(data);
          }
        }
        Object.assign(window, { WebSocket: ObservedSocket, __livenessFrames: frames });
      });
      await page.goto(origin);
      await page.waitForFunction("window.__answers?.connected()");
      // Give reconnect something real to resync, rather than inferring a
      // resync from a second transport opening on an empty chat.
      const requestId = await ask(page, "ask_user_rank");
      await answer(page, "ask_user_rank");
      await waitForState(page, requestId, "answered");
      await page.getByText("Completed ask_user_rank", { exact: true }).waitFor();
      const frames = () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __livenessFrames: Array<{
                  dir: string;
                  type: string;
                  probeId?: string;
                  at: number;
                  sessionId?: string;
                  lifecycleOutcome?: string | null;
                  status?: string;
                }>;
              }
            ).__livenessFrames,
        );
      // Each read is a separate page evaluation after native dispatch; the
      // current liveness/history handlers commit synchronously. The observer
      // microtask alone does not establish arbitrary async-handler completion.
      // Bun-side polling exits on the event (5s is only a failure cap).
      const nativeWait = { polls: 0, waitedMs: 0 };
      const observed = async (
        predicate: (observedFrames: Awaited<ReturnType<typeof frames>>) => boolean,
      ) => {
        const deadline = Date.now() + watchdogMs(5_000);
        while (!predicate(await frames())) {
          if (Date.now() >= deadline) throw new Error("Liveness native event did not complete");
          const started = performance.now();
          await Bun.sleep(10);
          nativeWait.polls++;
          nativeWait.waitedMs += performance.now() - started;
        }
      };
      // Rendering the backend result precedes native journal/Activity
      // finalization. Its terminal lifecycle can still arrive after status and
      // correctly restart the client's idle clock. Consume that completion at
      // paused time, rather than treating an active stream as 15 s of silence.
      const sessionId = await page.evaluate<string>("window.__answers.activeSession()");
      await observed(
        (fs) =>
          fs.some(
            (f) =>
              f.dir === "down" &&
              f.type === "activity_delta" &&
              f.sessionId === sessionId &&
              f.lifecycleOutcome === "success",
          ) &&
          fs.some(
            (f) =>
              f.dir === "down" &&
              f.type === "status" &&
              f.sessionId === sessionId &&
              f.status === "idle",
          ),
      );
      // Finalization fans out further activity deltas, and any valid inbound
      // frame restarts the idle clock (#5283). From the reset on, the host's
      // frames are dropped on the way in, except a pong, so both measured
      // intervals are real inbound silence. Frames forwarded earlier
      // precede the reset on the same route, so observing it drains them.
      net.dropServerFrame = (frame) => frame.type !== "pong";
      // Reset through a real host frame, then test the full default interval.
      const statuses = (await frames()).filter(
        (f) => f.dir === "down" && f.type === "status",
      ).length;
      for (const entry of net.live)
        entry.route.send(JSON.stringify({ type: "status", status: "idle" }));
      await observed(
        (fs) => fs.filter((f) => f.dir === "down" && f.type === "status").length > statuses,
      );
      const pingCount = async () =>
        (await frames()).filter((f) => f.dir === "up" && f.type === "ping").length;
      const initialPings = await pingCount();
      await page.clock.runFor(14_999);
      expect(await pingCount(), "BROWSER_DEFAULT_IDLE_NOT_EARLY").toBe(initialPings);
      await page.clock.runFor(1);
      expect(await pingCount(), "BROWSER_DEFAULT_IDLE_AT_BOUNDARY").toBe(initialPings + 1);
      const ping = (await frames()).filter((f) => f.dir === "up" && f.type === "ping").at(-1)!;
      await observed((fs) =>
        fs.some((f) => f.dir === "down" && f.type === "pong" && f.probeId === ping.probeId),
      );
      await page.clock.runFor(5_000);
      expect(net.connections, "CORRELATED_PONG_CANCELS_REPLACEMENT").toBe(1);

      net.blackhole();
      // The replacement socket must receive its greeting and resync.
      net.dropServerFrame = () => false;
      await page.clock.runFor(9_999);
      expect(await pingCount(), "PONG_RESETS_IDLE_CLOCK").toBe(initialPings + 1);
      await page.clock.runFor(1);
      expect(await pingCount(), "BLACKHOLED_PROBE_AT_IDLE_BOUNDARY").toBe(initialPings + 2);
      await page.clock.runFor(4_999);
      expect(net.connections, "BROWSER_RESPONSE_NOT_EARLY").toBe(1);
      const resumes = (await frames()).filter(
        (f) => f.dir === "up" && f.type === "session_resume",
      ).length;
      const historiesBefore = (await frames()).filter(
        (f) => f.dir === "down" && f.type === "session_history",
      ).length;
      await page.clock.runFor(1);
      await observed(
        (fs) => fs.filter((f) => f.dir === "down" && f.type === "server_hello").length === 2,
      );
      expect(net.connections, "BROWSER_RESPONSE_AT_BOUNDARY").toBe(2);
      await observed(
        (fs) =>
          fs.filter((f) => f.dir === "up" && f.type === "session_resume").length > resumes &&
          fs.filter((f) => f.dir === "down" && f.type === "session_history").length >
            historiesBefore,
      );
      expect(await page.evaluate<boolean>("window.__answers.connected()")).toBe(true);
      expect(settlements.get(requestId)).toHaveLength(1);
      console.log(
        "[measure] liveness",
        JSON.stringify({
          controlledMs: 35_000,
          ...nativeWait,
          guarantees: "native greeting, correlated pong and session resync",
        }),
      );
    } finally {
      await context.close();
    }
  }, 60_000);

  test("Liveness B: a half-open socket replaced after a stable recovery retries at 1 s, not at the old 30 s delay", async () => {
    // A second listener for the same host, with no WebSocket route in the
    // page: drops, refused handshakes and closes are Chromium's own.
    const sockets = new Set<Bun.ServerWebSocket<never>>();
    const host = app!.websocket as unknown as Bun.WebSocketHandler<never>;
    let refuse = false;
    let deaf = false;
    const front = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request, listener) =>
        refuse && new URL(request.url).pathname === "/ws"
          ? new Response(null, { status: 503 })
          : app!.fetch(request, listener),
      websocket: {
        ...host,
        open(ws) {
          sockets.add(ws);
          return host.open?.(ws);
        },
        message(ws, message) {
          if (!deaf) return host.message(ws, message as never);
        },
        close(ws, code, reason) {
          sockets.delete(ws);
          return host.close?.(ws, code, reason);
        },
      } as Bun.WebSocketHandler<never>,
    });
    const own = `http://127.0.0.1:${front.port}`;
    const context = await browser!.newContext({ serviceWorkers: "block" });
    try {
      await context.route("**/*", (route) =>
        new URL(route.request().url()).origin === own ? route.continue() : route.abort(),
      );
      const page = await context.newPage();
      await installPausedLivenessClock(page);
      await page.addInitScript(() => {
        const seen = { attempts: 0, hellos: 0, closes: [] as number[] };
        const NativeSocket = WebSocket;
        class ObservedSocket extends NativeSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            super(url, protocols);
            seen.attempts++;
            // Read by later page evaluations, after the client's own handlers.
            this.addEventListener("message", (event) => {
              if (JSON.parse(event.data).type === "server_hello") seen.hellos++;
            });
            this.addEventListener("close", (event) => seen.closes.push(event.code));
          }
        }
        Object.assign(window, { WebSocket: ObservedSocket, __sockets: seen });
      });
      const seen = () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __sockets: { attempts: number; hellos: number; closes: number[] };
              }
            ).__sockets,
        );
      const reaches = async (field: "hellos" | "closes", count: number) => {
        const deadline = Date.now() + watchdogMs(5_000);
        for (;;) {
          const value = (await seen())[field];
          if ((typeof value === "number" ? value : value.length) >= count) return;
          if (Date.now() >= deadline) throw new Error(`Socket ${field} did not reach ${count}`);
          await Bun.sleep(10);
        }
      };
      const retriesAt = async (delay: number, attempts: number) => {
        await page.clock.runFor(delay - 1);
        expect((await seen()).attempts, `BROWSER_RETRY_NOT_BEFORE_${delay}`).toBe(attempts - 1);
        await page.clock.runFor(1);
        expect((await seen()).attempts, `BROWSER_RETRY_AT_${delay}`).toBe(attempts);
      };
      await page.goto(own);
      await page.waitForFunction("window.__answers?.connected()");
      await reaches("hellos", 1);

      refuse = true;
      for (const ws of sockets) ws.terminate();
      await reaches("closes", 1);
      expect((await seen()).closes).toEqual([1006]);
      for (const [index, delay] of [150, 1000, 2000, 4000, 8000, 16_000].entries()) {
        await retriesAt(delay, index + 2);
        await reaches("closes", index + 2);
      }
      refuse = false;
      await retriesAt(30_000, 8);
      await reaches("hellos", 2);
      await page.clock.runFor(10_000);

      // The host stops answering but its socket stays open; then it is gone.
      deaf = true;
      refuse = true;
      await online(page);
      await page.clock.runFor(4_999);
      expect((await seen()).attempts, "BROWSER_REPLACEMENT_NOT_EARLY").toBe(8);
      await page.clock.runFor(1);
      expect((await seen()).attempts, "BROWSER_REPLACED_AT_ONCE").toBe(9);
      // The six refused attempts and the drop came before the deliberate
      // close of the deaf socket and this refusal.
      await reaches("closes", 9);
      deaf = false;
      refuse = false;
      await retriesAt(1000, 10);
      await reaches("hellos", 3);
      expect(await page.evaluate<boolean>("window.__answers.connected()")).toBe(true);
      expect(sockets.size, "ONE_LIVE_SOCKET").toBe(1);
    } finally {
      await context.close();
      await front.stop(true);
    }
  }, 60_000);
});
