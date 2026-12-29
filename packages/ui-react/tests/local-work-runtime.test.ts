import { expectReadingPositionSaved } from "./fixtures/reading-position-proof.ts";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { until as waitFor } from "../../../tests/helpers/until.js";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";

// The work context kept on this device (#1014), end to end: the real app in
// password mode, the public ConnectionGate and ChatPage, real Chrome and its
// real IndexedDB. The partition key comes from the host's probe; the draft,
// its selection and focus, an image, the voice review text and the place in
// the transcript survive a reload; nothing of one account's partition can be
// read, written or shown without holding its key; a snapshot resolves only
// once its transaction has committed; and a write the browser refuses is
// said, never shown as kept. Keyless: the backend is scripted.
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
  throw new Error("Local work runtime proof requires real Chrome");
if (!executablePath)
  console.warn(
    "SKIPPING local work runtime proof: no Chrome; device-local drafts are unverified in a browser locally.",
  );

const repo = resolve(import.meta.dir, "../../..");
const PASSWORD = "the bow only Odysseus can string";
const SESSION = "odysseus-ithaca";
const SECOND_SESSION = "odysseus-pylos";
const RETIRING = "odysseus-aeaea";
const removals: string[] = [];
/** Chats one test adds to the host, each to be deleted by that test. */
const added: string[] = [];
const DRAFT = "Penelope weaves the shroud by day and unpicks it by night";
let browser: Browser | undefined;
let scratch: string | undefined;
let brain = "";
let assets = "";
let passwordHash = "";
let port = 0;
let origin = "";
type Host = { app: Awaited<ReturnType<typeof createApp>>; server: ReturnType<typeof Bun.serve> };
let host: Host | undefined;

// A long conversation, so the transcript scrolls and its place means something.
const transcript: SessionHistoryMessage[] = Array.from({ length: 24 }, (_, i) => ({
  role: i % 2 === 0 ? "user" : "assistant",
  content:
    i % 2 === 0
      ? `Question ${i / 2 + 1}: which harbour after Aeolus' island?`
      : `Answer ${(i + 1) / 2}. ${"The winds were loosed from the bag, and the ships were driven back past every headland they had rounded. ".repeat(6)}`,
  toolCalls: [],
}));

/** A 64×64 PNG, so the composer's decoder takes it (32px is its floor). */
function png(rgb: [number, number, number]): Buffer {
  const size = 64;
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) rows.set(rgb, y * (size * 3 + 1) + 1 + x * 3);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
const SHROUD = png([200, 180, 120]);

/** One host: its own UI database, so its own account partition key. */
async function startHost(db: string): Promise<Host> {
  const backend: AgentBackend = {
    id: "local-scripted",
    capabilities: {
      resume: true,
      historyRemoval: true,
      permissions: false,
      thinking: false,
      attachments: true,
      askUser: false,
      costReporting: false,
      concurrentSessions: true,
      followUp: false,
    },
    listProfiles: () => [{ id: "local-scripted", label: "Local fixture" }],
    async removeSessionHistory(request) {
      removals.push(request.operationId);
      return { outcome: "removed" };
    },
    listSessions: async () =>
      [SESSION, SECOND_SESSION, RETIRING, ...added].map((id) => ({
        id,
        title:
          id === RETIRING
            ? "Circe holds the crew"
            : id === SESSION
              ? "Winds of Aeolus"
              : "The harbour at Pylos",
        createdAt: 1,
        lastActiveAt: id === RETIRING ? Date.UTC(2026, 6, 12) : Date.now(),
        totalCostUsd: 0,
        numTurns: 12,
      })),
    getHistory: async () => structuredClone(transcript),
    async startTurn({ bridge, sessionId }) {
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
  const app = await createApp({
    config: testServerConfig(
      { brain, db: resolve(scratch!, db) },
      {
        AUTH_MODE: "password",
        BRAIN_UI_PASSWORD_HASH: passwordHash,
        COOKIE_SECRET: "odysseus-local-work-cookie-secret-0123456789",
      },
    ),
    staticRoot: assets,
    registry: createStaticBackendRegistry([backend], backend.id),
    observability: createRecordingObservability(),
    turnTimeoutMs: 60_000,
  });
  // The same port every time: one origin, so one IndexedDB, as one browser sees one host replaced by another.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req, server) {
      if (req.headers.has("upgrade")) await holdUpgrades;
      return app.fetch(req, server);
    },
    websocket: {
      ...app.websocket,
      open(ws) {
        socketOpens++;
        hostSockets.add(ws);
        return app.websocket.open?.(ws);
      },
      close(ws, code, reason) {
        hostSockets.delete(ws);
        return app.websocket.close?.(ws, code, reason);
      },
    },
  });
  port = server.port!;
  origin = `http://127.0.0.1:${port}`;
  return { app, server };
}
/** Open connections of the host in use, so a test can drop them as a network would. */
const hostSockets = new Set<{ terminate(): void }>();
let socketOpens = 0;
/** While set, no new connection reaches the host. */
let holdUpgrades: Promise<void> | undefined;
async function stopHost(h: Host | undefined) {
  if (!h) return;
  h.server.stop(true);
  h.app.cancelActiveTurns();
  await h.app.close();
}

const hook = runtimeHookPhases("local-work-runtime");

beforeAll(async () => {
  if (!executablePath) return;
  const [out, err, code] = await runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook);
  if (code !== 0)
    throw new Error(`Local work fixture package build failed (${code}): ${out}\n${err}`);
  scratch = await mkdtemp(resolve(tmpdir(), "odysseus-local-work-"));
  brain = resolve(scratch, "brain");
  await hook.phase("fixture-brain", () => createFixtureBrain(repo, brain));
  assets = resolve(scratch, "client");
  await mkdir(assets);
  const bundle = Bun.spawn(
    [
      process.execPath,
      "-e",
      'const result = await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:"client.js"}); if(!result.success){console.error(result.logs);process.exit(1);}',
      resolve(import.meta.dir, "fixtures/local-work-client.ts"),
      assets,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  const [bundleOut, bundleErr, bundleCode] = await hook.child("client-build", bundle);
  if (bundleCode !== 0)
    throw new Error(`Local work client build failed (${bundleCode}): ${bundleOut}\n${bundleErr}`);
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
  await writeFile(resolve(scratch, "shroud.png"), SHROUD);
  passwordHash = await Bun.password.hash(PASSWORD);
  host = await hook.phase("host-start", () => startHost("ithaca.db"));
  browser = await hook.phase("chrome-launch", () =>
    launchTestBrowser(chromium, {
      executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
      timeout: 120_000,
    }),
  );
}, 180_000);

afterAll(() =>
  hook.phase("cleanup", async () => {
    await browser?.close();
    await stopHost(host);
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }),
);

type Outcome<T = unknown> = { ok: true; value: T } | { ok: false; error: string };
type Fixture = {
  connected(): boolean;
  accountKey(): string | null;
  vpn(): string;
  status(): { failed: boolean; pending: boolean } | null;
  activeSessionId(): string | null;
  messages(): number;
  text(): string;
  images(): Array<{ data: string; mediaType: string; name: string }>;
  reviewText(): string;
  review(text: string): void;
  resume(sessionId: string): void;
  restoring(): Promise<void>;
  snapshotNow(): Promise<Outcome>;
  editAndSnapshot(text: string): Promise<Outcome>;
  read(accountKey: string, key: string): Promise<Outcome>;
  list(accountKey: string): Promise<Outcome<Array<{ key: string; value: unknown }>>>;
  write(accountKey: string, key: string): Promise<Outcome>;
  firstVisible(): { anchor: string; offset: number; scrollTop: number } | null;
  scrollTo(top: number): void;
  draftsSupported(): boolean | null;
  draftId(): string;
  draft(draftId: string): {
    text: string;
    sessionId: string | null;
    revision: number | null;
    uncertain: boolean;
    bind: { sessionId: string; requestId: string } | null;
  } | null;
  texts(): string[];
  hostDrafts(): Promise<
    Array<{ draftId: string; sessionId: string | null; revision: number; preview: string }>
  >;
  clearHostDrafts(): Promise<void>;
};
const fixture = <T>(page: Page, fn: (f: Fixture) => T) =>
  page.evaluate(`(${fn.toString()})(window.__local)`) as Promise<Awaited<T>>;
async function until(page: Page, predicate: string, timeout = 15_000) {
  await page.waitForFunction(
    `(() => { const f = window.__local; return !!f && (${predicate}); })()`,
    undefined,
    { timeout },
  );
}

/** Signs in from the page itself, so the browser keeps the cookie as it would after the login form. */
async function signIn(page: Page) {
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

/** Booted, authenticated, connected, and the conversation replayed. */
async function ready(page: Page) {
  await until(page, "f.connected() && f.accountKey() !== null");
  await until(
    page,
    `f.activeSessionId() === ${JSON.stringify(SESSION)} && f.messages() === ${transcript.length}`,
  );
  // Every message has made its entrance.
  await page.waitForTimeout(400);
}

/** Everything changed so far has been written, and committed. */
async function committed(page: Page) {
  // An idle write queue can precede the initial asynchronous account binding (#1324).
  await fixture(page, (f) => f.restoring());
  await until(page, "f.status() && !f.status().pending");
  const result = await fixture(page, (f) => f.snapshotNow());
  expect(result).toEqual({ ok: true, value: undefined });
}

const field = (page: Page) => page.locator("textarea[data-composer]");

describe.skipIf(!executablePath)("device-local work context (#1014)", () => {
  test("a cold tab's own context resumes history after another tab's initial replay finished", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    await context.routeWebSocket(/\/ws$/, (route) => {
      const upstream = route.connectToServer();
      route.onMessage((message) => upstream.send(message));
      upstream.onMessage((message) => {
        const frame = JSON.parse(String(message));
        if (frame.type === "server_hello" && frame.capabilities)
          delete frame.capabilities.sessionDrafts;
        route.send(JSON.stringify(frame));
      });
    });
    const a = await context.newPage();
    try {
      await signIn(a);
      await a.goto(origin);
      await until(a, "f.connected() && f.accountKey() !== null");
      await fixture(a, (f) => f.resume("odysseus-ithaca"));
      await ready(a);
      await field(a).fill(DRAFT);
      await committed(a);
      const b = await context.newPage();
      await b.goto(origin);
      await until(b, "f.connected() && f.accountKey() !== null");
      await fixture(b, (f) => f.resume("odysseus-pylos"));
      await until(b, 'f.activeSessionId() === "odysseus-pylos" && f.messages() === 24');
      await committed(b);
      await a.addInitScript(() => {
        const original = IDBObjectStore.prototype.getAll;
        let gated = false;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        Object.assign(window, { __restoreHeld: false, __releaseRestore: () => release() });
        IDBObjectStore.prototype.getAll = function (...args: Parameters<IDBObjectStore["getAll"]>) {
          const req = original.apply(this, args);
          const range = args[0];
          if (
            !gated &&
            this.transaction.mode === "readonly" &&
            range instanceof IDBKeyRange &&
            Array.isArray(range.lower) &&
            range.lower[1] === "root:odysseus-local/"
          ) {
            gated = true;
            Object.defineProperty(req, "onsuccess", {
              configurable: true,
              set(fn) {
                req.addEventListener(
                  "success",
                  async (event) => {
                    Object.assign(window, { __restoreHeld: true });
                    await gate;
                    fn.call(req, event);
                  },
                  { once: true },
                );
              },
            });
          }
          return req;
        };
      });
      await a.reload();
      await a.waitForFunction(
        () => (window as unknown as { __restoreHeld: boolean }).__restoreHeld,
      );
      await until(
        a,
        'f.connected() && f.activeSessionId() === "odysseus-pylos" && f.messages() === 24',
      );
      await a.evaluate(() =>
        (window as unknown as { __releaseRestore(): void }).__releaseRestore(),
      );
      await until(a, 'f.activeSessionId() === "odysseus-ithaca"');
      await until(a, "f.messages() === 24", 3000).catch(() => {});
      expect(
        await fixture(a, (f) => f.messages()),
        "the restored tab's conversation history resumes after its own context changes selection",
      ).toBe(24);
      expect(await field(a).inputValue()).toBe(DRAFT);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("a draft with a selection, an image and review text survives a reload; the transcript returns to its place", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(origin);
      await until(page, "f.connected() && f.accountKey() !== null");
      await fixture(page, (f) => f.resume("odysseus-ithaca"));
      await ready(page);

      // Save a row outside the initial eight. Restoration must widen the window.
      await page.getByRole("button", { name: /16 hidden/ }).click();
      await fixture(page, (f) => f.scrollTo(900));
      await field(page).click();
      await field(page).fill(DRAFT);
      // A selection that starts mid-word: "wea|ves the shr|oud".
      await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(12, 26));
      await page
        .locator('input[type="file"][accept="image/*"][multiple]')
        .setInputFiles(resolve(scratch!, "shroud.png"));
      await until(page, "f.images().length === 1");
      // Dictated words join the draft as editable text (D6, #3694).
      await fixture(page, (f) => f.review("and the suitors never noticed"));
      await until(page, `f.text() === ${JSON.stringify(`${DRAFT} and the suitors never noticed`)}`);
      await field(page).focus();
      await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(12, 26));
      await committed(page);

      const before = {
        text: await fixture(page, (f) => f.text()),
        images: await fixture(page, (f) => f.images()),
        review: await fixture(page, (f) => f.reviewText()),
        selection: await field(page).evaluate((el: HTMLTextAreaElement) => [
          el.selectionStart,
          el.selectionEnd,
        ]),
        place: (await fixture(page, (f) => f.firstVisible()))!,
      };
      expect(before.text).toBe(`${DRAFT} and the suitors never noticed`);
      expect(before.images).toHaveLength(1);
      expect(before.images[0]!.data.length).toBeGreaterThan(0);
      expect(before.selection).toEqual([12, 26]);
      // Read mid-transcript: not the top, not the tail.
      expect(before.place, "the fixture measures an actual visible message shell").not.toBeNull();
      await expectReadingPositionSaved(page, before.place, SESSION, "root:odysseus-local");
      expect(Number(before.place.anchor)).toBeGreaterThan(0);
      expect(Number(before.place.anchor)).toBeLessThan(16);
      expect(before.place.scrollTop).toBeGreaterThan(0);

      await page.reload();
      await ready(page);
      // Given time to come back; the assertions below say what did.
      await until(page, `f.text() === ${JSON.stringify(before.text)}`, 5_000).catch(() => {});
      // The transcript's place is held for a moment against late layout.
      await page.waitForTimeout(1_800);

      expect(await field(page).inputValue(), "the draft text, dictated words included").toBe(
        before.text,
      );
      expect(await fixture(page, (f) => f.images()), "the image's bytes").toEqual(before.images);
      expect(await fixture(page, (f) => f.reviewText()), "the review text").toBe(before.review);
      expect(
        await field(page).evaluate((el: HTMLTextAreaElement) => [
          el.selectionStart,
          el.selectionEnd,
        ]),
        "the selection",
      ).toEqual(before.selection);
      expect(
        await page.evaluate(
          () => document.activeElement?.matches("textarea[data-composer]") ?? false,
        ),
        "focus is in the field",
      ).toBe(true);
      const after = (await fixture(page, (f) => f.firstVisible()))!;
      expect(after.anchor, "the same first visible message").toBe(before.place.anchor);
      expect(
        Math.abs(after.offset - before.place.offset),
        "its offset, within 1px",
      ).toBeLessThanOrEqual(1);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("without the account's key the partition refuses every read and write, and nothing of it is shown", async () => {
    const context = await browser!.newContext({ viewport: { width: 390, height: 760 } });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(origin);
      await until(page, "f.connected() && f.accountKey() !== null");
      await fixture(page, (f) => f.resume("odysseus-ithaca"));
      await ready(page);
      const keyA = (await fixture(page, (f) => f.accountKey()))!;
      await field(page).fill("The Cyclops' cave, and a name: Nobody");
      await committed(page);
      const stored = await fixture(page, (f) => f.list(f.accountKey()!));
      expect(
        stored.ok && stored.value.some((r) => JSON.stringify(r.value).includes("Nobody")),
        "the draft is in partition A",
      ).toBe(true);

      // Signed out: the login screen, no key, and the module refuses partition A.
      const out = await page.evaluate(
        async () => (await fetch("/api/auth/logout", { method: "POST" })).status,
      );
      expect(out).toBe(200);
      await page.reload();
      await until(page, 'f.vpn() === "unauthorized" && f.accountKey() === null');
      expect(await fixture(page, (f) => f.read(f.accountKey() ?? "", "x"))).toEqual({
        ok: false,
        error: "PartitionRefusedError",
      });
      expect(
        await page.evaluate(
          (key) => (window as unknown as { __local: Fixture }).__local.list(key),
          keyA,
        ),
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(
        await page.evaluate(
          (key) => (window as unknown as { __local: Fixture }).__local.write(key, "intruder"),
          keyA,
        ),
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(
        await page.locator("textarea[data-composer]").count(),
        "no composer while signed out",
      ).toBe(0);
      expect(await page.locator("body").innerText()).not.toContain("Nobody");

      // The same owner again: the same key, and the draft back.
      await signIn(page);
      await page.reload();
      await ready(page);
      expect(await fixture(page, (f) => f.accountKey())).toBe(keyA);
      await until(page, `f.text() === ${JSON.stringify("The Cyclops' cave, and a name: Nobody")}`);

      // Holding another key while A's work is in this page's stores: the page starts again.
      const navigated = page.waitForEvent("framenavigated", { timeout: 10_000 });
      await page.evaluate(() =>
        (window as unknown as { __local: { holdKey(key: string): void } }).__local.holdKey(
          "telemachus-key-0001",
        ),
      );
      expect(
        await navigated.then(
          () => true,
          () => false,
        ),
        "the page reloads",
      ).toBe(true);
      await ready(page);
      expect(
        await fixture(page, (f) => f.accountKey()),
        "the host's key again, after the reload",
      ).toBe(keyA);

      // Another host on the same origin: another key. Nothing of A restores or opens.
      await stopHost(host);
      host = await startHost("pylos.db");
      await page.reload();
      await signIn(page);
      await page.reload();
      await until(page, "f.connected() && f.accountKey() !== null");
      await fixture(page, (f) => f.resume("odysseus-ithaca"));
      await ready(page);
      const keyB = (await fixture(page, (f) => f.accountKey()))!;
      expect(keyB).not.toBe(keyA);
      expect(
        await page.evaluate(
          (key) => (window as unknown as { __local: Fixture }).__local.read(key, "x"),
          keyA,
        ),
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(
        await page.evaluate(
          (key) => (window as unknown as { __local: Fixture }).__local.write(key, "intruder"),
          keyA,
        ),
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(await field(page).inputValue(), "nothing of A in the composer").toBe("");
      expect(await page.locator("body").innerText()).not.toContain("Nobody");
    } finally {
      await stopHost(host);
      host = await startHost("ithaca.db");
      await context.close();
    }
  }, 120_000);

  /**
   * Hold the native writes open until release, or abort them while keeping
   * the same storage fault active through the failed-write observations.
   * Otherwise a queued autosave can commit after the explicit abort and
   * legitimately clear the failure before the test observes it (#2355).
   */
  async function armHold(page: Page, outcome: "release" | "abort") {
    await page.evaluate((outcome) => {
      const transaction = Object.getOwnPropertyDescriptor(IDBDatabase.prototype, "transaction")!;
      const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")!;
      const previousHold = Object.getOwnPropertyDescriptor(window, "__hold");
      const owned: {
        tx: IDBTransaction;
        settled: boolean;
        aborting: boolean;
        completion: Promise<void>;
      }[] = [];
      let phase: "holding" | "released" | "aborted" = "holding";
      const restoreMethods = () => {
        Object.defineProperty(IDBDatabase.prototype, "transaction", transaction);
        Object.defineProperty(IDBObjectStore.prototype, "put", put);
      };
      const abort = (entry: (typeof owned)[number]) => {
        if (!entry.settled && !entry.aborting) {
          entry.aborting = true;
          entry.tx.abort();
        }
      };
      const drain = async () => {
        // Native completion can release another already queued writer.
        for (let count = 0; count < owned.length;) {
          const pending = owned.slice(count);
          count = owned.length;
          await Promise.all(pending.map((entry) => entry.completion));
        }
      };
      const state = {
        held: 0,
        puts: 0,
        afterFinishSettled: 0,
        async finish() {
          phase = outcome === "abort" ? "aborted" : "released";
          if (phase === "released") restoreMethods();
          else for (const entry of owned) abort(entry);
          await drain();
        },
        async restore() {
          // Failure paths also stop every held request and await native close.
          phase = "aborted";
          for (const entry of owned) abort(entry);
          await drain();
          restoreMethods();
          if (previousHold) Object.defineProperty(window, "__hold", previousHold);
          else Reflect.deleteProperty(window, "__hold");
          const same = (a: PropertyDescriptor, b: PropertyDescriptor) =>
            ["value", "get", "set", "writable", "configurable", "enumerable"].every(
              (k) => a[k as keyof PropertyDescriptor] === b[k as keyof PropertyDescriptor],
            );
          return {
            owned: owned.length,
            settled: owned.filter((entry) => entry.settled).length,
            descriptorsRestored:
              same(
                Object.getOwnPropertyDescriptor(IDBDatabase.prototype, "transaction")!,
                transaction,
              ) &&
              same(Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")!, put) &&
              (previousHold
                ? same(Object.getOwnPropertyDescriptor(window, "__hold")!, previousHold)
                : !Object.hasOwn(window, "__hold")),
          };
        },
      };
      Object.defineProperty(window, "__hold", { configurable: true, value: state });
      Object.defineProperty(IDBDatabase.prototype, "transaction", {
        ...transaction,
        value: function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
          const tx = transaction.value.apply(this, args) as IDBTransaction;
          const names = ([] as string[]).concat(args[0] as string | string[]);
          if (args[1] !== "readwrite" || !names.includes("records")) return tx;
          const afterFinish = phase === "aborted";
          let settle!: () => void;
          const entry = {
            tx,
            settled: false,
            aborting: false,
            completion: new Promise<void>((resolve) => {
              settle = resolve;
            }),
          };
          const completed = () => {
            entry.settled = true;
            if (afterFinish) state.afterFinishSettled++;
            settle();
          };
          tx.addEventListener("complete", completed, { once: true });
          tx.addEventListener("abort", completed, { once: true });
          owned.push(entry);
          state.held = owned.length;
          if (afterFinish) {
            abort(entry);
            return tx;
          }
          const store = tx.objectStore("records");
          // Each caller's requests succeed before the next keepalive request.
          const spin = () => {
            if (phase === "holding") store.get(["held", "held"]).onsuccess = spin;
          };
          spin();
          return tx;
        },
      });
      Object.defineProperty(IDBObjectStore.prototype, "put", {
        ...put,
        value: function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
          const request = put.value.apply(this, args) as IDBRequest;
          if (owned.some((entry) => entry.tx === this.transaction))
            request.addEventListener("success", () => {
              state.puts++;
            });
          return request;
        },
      });
    }, outcome);
    let receipt: { owned: number; settled: number; descriptorsRestored: boolean } | undefined;
    return async () =>
      (receipt ??= await page.evaluate(() =>
        (
          window as unknown as {
            __hold: {
              restore(): Promise<{ owned: number; settled: number; descriptorsRestored: boolean }>;
            };
          }
        ).__hold.restore(),
      ));
  }
  const hold = (page: Page) =>
    page.evaluate(() => (window as unknown as { __hold: { held: number; puts: number } }).__hold);
  async function startSnapshot(page: Page, text: string) {
    await page.evaluate((text) => {
      const w = window as unknown as {
        __local: Fixture;
        __snap: { done: boolean; result?: Outcome };
      };
      w.__snap = { done: false };
      void w.__local.editAndSnapshot(text).then((result) => {
        w.__snap = { done: true, result };
      });
    }, text);
  }
  const snap = (page: Page) =>
    page.evaluate(
      () => (window as unknown as { __snap: { done: boolean; result?: Outcome } }).__snap,
    );

  test("two authenticated tabs retain divergent local versions under a racing native commit", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    // Exercise the device fallback through the real password login/account probe.
    await context.routeWebSocket(/\/ws$/, (route) => {
      const upstream = route.connectToServer();
      route.onMessage((message) => upstream.send(message));
      upstream.onMessage((message) => {
        const frame = JSON.parse(String(message));
        if (frame.type === "server_hello" && frame.capabilities)
          delete frame.capabilities.sessionDrafts;
        route.send(JSON.stringify(frame));
      });
    });
    const a = await context.newPage();
    const b = await context.newPage();
    let restoreHold: Awaited<ReturnType<typeof armHold>> | undefined;
    try {
      await signIn(a);
      await a.goto(origin);
      await until(a, "f.connected() && f.accountKey() !== null");
      await fixture(a, (f) => f.resume("odysseus-ithaca"));
      await ready(a);
      expect(await fixture(a, (f) => f.editAndSnapshot("Penelope's first weave"))).toEqual({
        ok: true,
        value: undefined,
      });
      const key = (await fixture(a, (f) => f.accountKey()))!;
      const baseline = await fixture(a, (f) => f.list(f.accountKey()!));
      if (!baseline.ok) throw new Error(baseline.error);
      const original = baseline.value.find(
        (r) => (r.value as { text?: string }).text === "Penelope's first weave",
      )!;
      expect(original).toBeDefined();
      await b.goto(origin);
      await ready(b);
      expect(
        await fixture(b, (f) => f.accountKey()),
        "both tabs hold the authenticated account key",
      ).toBe(key);
      expect(await field(b).inputValue()).toBe("Penelope's first weave");

      restoreHold = await armHold(a, "release");
      await startSnapshot(a, "Penelope keeps the committed weave");
      await a.waitForFunction(
        () => (window as unknown as { __hold: { puts: number } }).__hold.puts > 0,
      );
      await startSnapshot(b, "Telemachus keeps his own voyage");
      expect((await snap(b)).done).toBe(false);
      await a.evaluate(() =>
        (window as unknown as { __hold: { finish(): Promise<void> } }).__hold.finish(),
      );
      for (const page of [a, b])
        await page.waitForFunction(
          () => (window as unknown as { __snap: { done: boolean } }).__snap.done,
        );
      expect((await snap(a)).result).toEqual({ ok: true, value: undefined });
      expect((await snap(b)).result).toEqual({ ok: true, value: undefined });
      const after = await fixture(b, (f) => f.list(f.accountKey()!));
      if (!after.ok) throw new Error(after.error);
      expect(
        (after.value.find((r) => r.key === original.key)!.value as { text: string }).text,
        "the authenticated original survives the atomic stale write",
      ).toBe("Penelope keeps the committed weave");
      const branch = after.value.find(
        (r) => (r.value as { text?: string }).text === "Telemachus keeps his own voyage",
      );
      expect(branch, "the authenticated incoming branch is durable").toBeDefined();
      expect((branch!.value as { sessionId: string | null }).sessionId).toBeNull();
      expect(await field(b).inputValue()).toBe("Telemachus keeps his own voyage");
      await b.reload();
      await ready(b);
      expect(await field(b).inputValue(), "the authenticated tab resumes its own branch").toBe(
        "Telemachus keeps his own voyage",
      );
      // The draft indicator says so (#3155); Open other version is its detail action.
      expect(await b.locator("[data-device-conflict]").getAttribute("data-draft-summary")).toBe(
        "Another tab changed this draft. Both versions are kept.",
      );
    } finally {
      try {
        if (restoreHold) {
          const restored = await restoreHold();
          expect(restored.descriptorsRestored).toBe(true);
          expect(restored.settled).toBe(restored.owned);
        }
      } finally {
        await context.close();
      }
    }
  }, 120_000);

  test("snapshotNow resolves only once its transaction has committed, and rejects when it aborts", async () => {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    let restoreHold: Awaited<ReturnType<typeof armHold>> | undefined;
    try {
      await signIn(page);
      await page.goto(origin);
      await until(page, "f.connected() && f.accountKey() !== null");
      await committed(page);

      // Its own transaction, its writes done, not yet committed.
      restoreHold = await armHold(page, "release");
      await startSnapshot(page, "The raft, and Calypso's island behind it");
      await page.waitForFunction(
        () => (window as unknown as { __hold: { puts: number } }).__hold.puts > 0,
        undefined,
        { timeout: 5_000 },
      );
      await page.waitForTimeout(500);
      expect((await hold(page)).held, "its writes are in a held transaction").toBeGreaterThan(0);
      expect((await snap(page)).done, "not resolved while its transaction is open").toBe(false);
      await page.evaluate(() =>
        (window as unknown as { __hold: { finish: () => Promise<void> } }).__hold.finish(),
      );
      await page.waitForFunction(
        () => (window as unknown as { __snap: { done: boolean } }).__snap.done,
        undefined,
        { timeout: 5_000 },
      );
      expect((await snap(page)).result).toEqual({ ok: true, value: undefined });
      const stored = await fixture(page, (f) => f.list(f.accountKey()!));
      expect(
        stored.ok && stored.value.some((r) => JSON.stringify(r.value).includes("Calypso")),
        "committed when it resolved",
      ).toBe(true);

      // The same, aborted after its writes succeeded: no receipt, and the failure is said.
      const released = await restoreHold();
      expect(released.descriptorsRestored).toBe(true);
      expect(released.settled).toBe(released.owned);
      restoreHold = await armHold(page, "abort");
      await startSnapshot(page, "Ogygia, seven years");
      await page.waitForFunction(
        () => (window as unknown as { __hold: { puts: number } }).__hold.puts > 0,
        undefined,
        { timeout: 5_000 },
      );
      await page.evaluate(() =>
        (window as unknown as { __hold: { finish: () => Promise<void> } }).__hold.finish(),
      );
      await page.waitForFunction(
        () => (window as unknown as { __snap: { done: boolean } }).__snap.done,
        undefined,
        { timeout: 5_000 },
      );
      expect((await snap(page)).result, "an aborted snapshot rejects").toEqual({
        ok: false,
        error: "AbortError",
      });
      expect(await fixture(page, (f) => f.status()?.failed)).toBe(true);
      const after = await fixture(page, (f) => f.list(f.accountKey()!));
      expect(
        after.ok && after.value.some((r) => JSON.stringify(r.value).includes("Ogygia")),
        "nothing of it was kept",
      ).toBe(false);

      // A genuine later autosave must not escape the owned native abort
      // window and invalidate the original status/data observations.
      const before = await page.evaluate(
        () =>
          (window as unknown as { __hold: { afterFinishSettled: number } }).__hold
            .afterFinishSettled,
      );
      await page.evaluate(() => document.dispatchEvent(new Event("selectionchange")));
      await page.waitForFunction(
        (before) =>
          (window as unknown as { __hold: { afterFinishSettled: number } }).__hold
            .afterFinishSettled > before,
        before,
        { timeout: 5_000 },
      );
      expect(
        await fixture(page, (f) => f.status()?.failed),
        "ABORTED_SNAPSHOT_REJECTS_QUEUED_RECOVERY",
      ).toBe(true);
      const afterQueued = await fixture(page, (f) => f.list(f.accountKey()!));
      expect(
        afterQueued.ok && afterQueued.value.some((r) => JSON.stringify(r.value).includes("Ogygia")),
        "a queued writer cannot keep the failed snapshot during its abort window",
      ).toBe(false);
    } finally {
      try {
        if (restoreHold) {
          const restored = await restoreHold();
          expect(restored.descriptorsRestored).toBe(true);
          expect(restored.settled).toBe(restored.owned);
        }
      } finally {
        await context.close();
      }
    }
  }, 120_000);

  test("a quota failure is said in the hint, the draft stays editable, and nothing claims it was kept", async () => {
    const context = await browser!.newContext({ viewport: { width: 390, height: 760 } });
    // A host that keeps no drafts: the line's one claim is `kept on this device`.
    await context.routeWebSocket(/\/ws$/, (route) => {
      const upstream = route.connectToServer();
      route.onMessage((message) => upstream.send(message));
      upstream.onMessage((message) => {
        try {
          const frame = JSON.parse(String(message)) as {
            type?: string;
            capabilities?: Record<string, boolean>;
          };
          if (frame.type === "server_hello" && frame.capabilities)
            delete frame.capabilities.sessionDrafts;
          route.send(JSON.stringify(frame));
        } catch {
          route.send(message);
        }
      });
    });
    const page = await context.newPage();
    try {
      await signIn(page);
      await page.goto(origin);
      await until(page, "f.connected() && f.accountKey() !== null");
      // The draft indicator's summary (#3155), as its tooltip and details show it.
      const line = page.locator("[data-draft-save]");
      const summary = () => line.getAttribute("data-draft-summary");
      await field(page).fill("Scylla on one side");
      await committed(page);
      expect(await summary(), "kept, and said so").toBe(
        "Not saved: this host doesn't keep drafts. Your text is kept on this device.",
      );

      await page.evaluate(() => {
        IDBObjectStore.prototype.put = function () {
          throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        };
      });
      const failure = "Couldn't save your draft on this device.";
      await field(page).fill("Scylla on one side, Charybdis on the other");
      const said = await page
        .getByText(failure)
        .waitFor({ timeout: 10_000 })
        .then(
          () => true,
          () => false,
        );
      expect(said, "the failure copy in the hint").toBe(true);
      expect(await fixture(page, (f) => f.status()?.failed)).toBe(true);
      expect(await fixture(page, (f) => f.snapshotNow())).toEqual({
        ok: false,
        error: "QuotaExceededError",
      });
      expect(await summary(), "no claim that it is kept").toBe(
        "Not saved: this host doesn't keep drafts.",
      );

      await field(page).press("End");
      await field(page).pressSequentially(" · six men lost");
      expect(await field(page).inputValue(), "still editable").toBe(
        "Scylla on one side, Charybdis on the other · six men lost",
      );
      expect(await summary(), "still no claim").toBe("Not saved: this host doesn't keep drafts.");
      const stored = await fixture(page, (f) => f.list(f.accountKey()!));
      expect(
        stored.ok && stored.value.some((r) => JSON.stringify(r.value).includes("Charybdis")),
        "nothing of it was kept",
      ).toBe(false);
    } finally {
      await context.close();
    }
  }, 120_000);

  test("commit measurement waits for native account restoration", async () => {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    let completion: Promise<void> | undefined;
    let result: "ok" | "error" | undefined;
    try {
      await signIn(page);
      await page.addInitScript(() => {
        const original = IDBObjectStore.prototype.getAll;
        const held = {
          started: false,
          reserved: false,
          restoreEntered: 0,
          snapshotCalls: 0,
          release: () => {},
        };
        Object.assign(window, { __accountRestoreHold: held });
        IDBObjectStore.prototype.getAll = function (...args: Parameters<typeof original>) {
          const request = Reflect.apply(original, this, args) as IDBRequest;
          const query = args[0];
          const lower = query instanceof IDBKeyRange ? query.lower : query;
          if (
            !held.reserved &&
            this.name === "records" &&
            Array.isArray(lower) &&
            String(lower[0]).startsWith("account:") &&
            String(lower[1]).includes("odysseus-local")
          ) {
            held.reserved = true;
            request.addEventListener(
              "success",
              (event) => {
                event.stopImmediatePropagation();
                held.started = true;
                let released = false;
                held.release = () => {
                  IDBObjectStore.prototype.getAll = original;
                  if (!released) {
                    released = true;
                    request.onsuccess?.call(request, event);
                  }
                };
              },
              { once: true },
            );
          }
          return request;
        };
      });
      await page.goto(origin);
      await until(page, "f.connected() && f.accountKey() !== null");
      await page.waitForFunction(
        () =>
          (window as unknown as { __accountRestoreHold: { started: boolean } }).__accountRestoreHold
            .started,
      );
      await page.evaluate(() => {
        const hold = (
          window as unknown as {
            __accountRestoreHold: { restoreEntered: number; snapshotCalls: number };
          }
        ).__accountRestoreHold;
        const f = (window as unknown as { __local: Fixture }).__local;
        const restoring = f.restoring;
        const snapshot = f.snapshotNow;
        f.restoring = () => {
          hold.restoreEntered++;
          return restoring();
        };
        f.snapshotNow = () => {
          hold.snapshotCalls++;
          return snapshot();
        };
      });
      expect(
        await fixture(page, (f) => f.snapshotNow()),
        "the real snapshot still refuses before the account is bound",
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      completion = committed(page).then(
        () => {
          result = "ok";
        },
        () => {
          result = "error";
        },
      );
      await page.waitForFunction(() => {
        const h = (
          window as unknown as {
            __accountRestoreHold: { restoreEntered: number; snapshotCalls: number };
          }
        ).__accountRestoreHold;
        return h.restoreEntered > 0 || h.snapshotCalls > 1;
      });
      const calls = await page.evaluate(
        () =>
          (window as unknown as { __accountRestoreHold: { snapshotCalls: number } })
            .__accountRestoreHold.snapshotCalls,
      );
      expect(
        calls,
        "commit measurement must not dispatch a snapshot before native account restoration",
      ).toBe(1);
      expect(
        result,
        "measurement remains pending while the actual restoration read is held",
      ).toBeUndefined();
      await page.evaluate(() =>
        (
          window as unknown as { __accountRestoreHold: { release(): void } }
        ).__accountRestoreHold.release(),
      );
      await completion;
      expect(result, "restoration release permits the original committed snapshot").toBe("ok");
    } finally {
      await page
        .evaluate(() =>
          (
            window as unknown as { __accountRestoreHold?: { release(): void } }
          ).__accountRestoreHold?.release(),
        )
        .catch(() => {});
      await completion;
      await context.close();
    }
  }, 30_000);
});

// Reconciliation owed across a reload (#1214): the snapshot keeps an uncertain
// first save and a pending bind through real IndexedDB, and the reloaded page
// settles each against the real host's #979 draft routes instead of losing it.
describe.skipIf(!executablePath)("draft reconciliation kept on this device (#1214)", () => {
  // One matcher reference: `unroute` removes only a handler registered with the same one.
  const draftPath = (url: URL) => url.origin === origin && url.pathname.startsWith("/api/drafts/");
  const draftOf = (page: Page, id: string) =>
    page.evaluate(
      (draftId) => (window as unknown as { __local: Fixture }).__local.draft(draftId),
      id,
    );
  const hostDrafts = (page: Page) => fixture(page, (f) => f.hostDrafts());
  async function newChat(page: Page) {
    await signIn(page);
    await page.goto(origin);
    await until(page, "f.connected() && f.accountKey() !== null && f.draftsSupported() === true");
    await fixture(page, (f) => f.restoring());
    await fixture(page, (f) => f.clearHostDrafts());
    expect(
      await fixture(page, (f) => f.activeSessionId()),
      "a fresh device opens the new chat",
    ).toBeNull();
  }
  /** Polls until `done`, for at most `ms`: the assertions after it say what happened. */
  async function settle(done: () => Promise<boolean>, ms = 20_000) {
    const end = Date.now() + watchdogMs(ms);
    while (Date.now() < end && !(await done())) await Bun.sleep(100);
  }

  test("an emptied draft whose first save got no answer is deleted on the host after a reload, not brought back", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await newChat(page);
      const text = "Ask Aeolus for the west wind";
      // The host stores the first save; its answer never arrives. Offline after that.
      let stored = false;
      await context.route(draftPath, async (route) => {
        if (!stored && route.request().method() === "PUT") {
          stored = true;
          await route.fetch();
        }
        await route.abort();
      });
      await field(page).fill(text);
      const id = await fixture(page, (f) => f.draftId());
      await until(page, `f.draft(${JSON.stringify(id)})?.uncertain === true`, 20_000);
      expect(
        (await hostDrafts(page)).find((d) => d.draftId === id),
        "the host stored the save whose answer was lost",
      ).toMatchObject({ revision: 1, preview: text });
      await field(page).fill("");
      await until(page, `f.draft(${JSON.stringify(id)})?.text === ""`);
      await committed(page);
      expect(
        (await hostDrafts(page)).some((d) => d.draftId === id),
        "the host still holds it at the reload",
      ).toBe(true);
      await context.unroute(draftPath);
      await page.reload();
      await until(page, "f.connected() && f.accountKey() !== null && f.draftsSupported() === true");
      await fixture(page, (f) => f.restoring());
      // Settled one way or the other: the host's copy deleted, or the cleared text back.
      await settle(
        async () =>
          !(await hostDrafts(page)).some((d) => d.draftId === id) ||
          (await fixture(page, (f) => f.texts())).includes(text),
      );
      expect(
        await fixture(page, (f) => f.texts()),
        "the cleared text is not restored from the host",
      ).not.toContain(text);
      expect(
        (await hostDrafts(page)).some((d) => d.draftId === id),
        "the host's copy of the lost save is deleted",
      ).toBe(false);
      expect(await field(page).inputValue()).toBe("");
      // Settled: the device no longer keeps it as owed, so a later reload asks nothing again.
      await committed(page);
      const records = await fixture(page, (f) => f.list(f.accountKey()!));
      const kept = records.ok
        ? records.value.find((r) => r.key === `root:odysseus-local/draft/${id}`)?.value
        : undefined;
      expect(
        kept === undefined || !(kept as { uncertain?: boolean }).uncertain,
        "the settled draft's record is no longer uncertain",
      ).toBe(true);
    } finally {
      await fixture(page, (f) => f.clearHostDrafts()).catch(() => {});
      await context.close();
    }
  }, 120_000);

  test("a pending bind survives a reload and the host binds the newer save to its session", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    // The first message is held on its way out until the newer save is on the host.
    let releaseMessage: (() => void) | null = null;
    await context.routeWebSocket(
      () => true,
      (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((frame) => {
          const message = JSON.parse(String(frame)) as { type: string };
          if (message.type === "chat_message" && !releaseMessage)
            releaseMessage = () => server.send(frame);
          else server.send(frame);
        });
        // D52's path: a host without outgoing snapshots. On one with them a
        // save waits while a snapshot's send is out (#3155, #3733), so no newer
        // save can race the acceptance; the case below proves that host.
        server.onMessage((frame) => {
          const message = JSON.parse(String(frame)) as {
            type: string;
            sessionDraftLimits?: { maxOutgoingSnapshots?: number };
          };
          if (message.type !== "server_hello" || !message.sessionDraftLimits) {
            socket.send(frame);
            return;
          }
          delete message.sessionDraftLimits.maxOutgoingSnapshots;
          socket.send(JSON.stringify(message));
        });
      },
    );
    const page = await context.newPage();
    try {
      await newChat(page);
      const first = "Which harbour shelters the fleet?";
      await field(page).fill(first);
      const id = await fixture(page, (f) => f.draftId());
      await until(page, `f.draft(${JSON.stringify(id)})?.revision === 1`);
      await field(page).press("Enter");
      await settle(async () => releaseMessage !== null, 5_000);
      expect(releaseMessage, "the first message is held before the host sees it").not.toBeNull();
      // The newer edit's save reaches the host; its answer is held.
      let answerSave: (() => Promise<void>) | null = null;
      let bindsOffline = false;
      await context.route(draftPath, async (route) => {
        const request = route.request();
        if (request.method() === "PUT" && !answerSave) {
          const response = await route.fetch();
          answerSave = () => route.fulfill({ response });
          return;
        }
        if (bindsOffline && new URL(request.url()).pathname.endsWith("/bind")) {
          await route.abort();
          return;
        }
        await route.continue();
      });
      const newer = "And the harbour fees";
      await field(page).fill(newer);
      await settle(
        async () => (await hostDrafts(page)).some((d) => d.draftId === id && d.revision === 2),
        10_000,
      );
      expect(
        (await hostDrafts(page)).find((d) => d.draftId === id),
        "the newer save is on the host, unbound",
      ).toMatchObject({ revision: 2, sessionId: null, preview: newer });
      expect(
        (await draftOf(page, id))?.revision,
        "this page has not heard that save's answer",
      ).toBe(1);
      // Accepted while that save is out: the host kept revision 2, and the bind is owed.
      releaseMessage!();
      await until(page, `f.draft(${JSON.stringify(id)})?.bind != null`);
      const session = (await draftOf(page, id))!.bind!.sessionId;
      bindsOffline = true;
      await answerSave!();
      await until(page, `f.draft(${JSON.stringify(id)})?.revision === 2`);
      await committed(page);
      expect(await draftOf(page, id), "the bind is still owed at the reload").toMatchObject({
        text: newer,
        revision: 2,
        bind: { sessionId: session },
      });
      expect(
        (await hostDrafts(page)).find((d) => d.draftId === id)?.sessionId,
        "the host's newer save is still unbound",
      ).toBeNull();
      await context.unroute(draftPath);
      await page.reload();
      await until(page, "f.connected() && f.accountKey() !== null && f.draftsSupported() === true");
      await fixture(page, (f) => f.restoring());
      await settle(
        async () => (await hostDrafts(page)).find((d) => d.draftId === id)?.sessionId === session,
      );
      expect(
        (await hostDrafts(page)).find((d) => d.draftId === id)?.sessionId,
        "the pending bind completes after the reload",
      ).toBe(session);
      expect(await draftOf(page, id)).toMatchObject({
        text: newer,
        sessionId: session,
        bind: null,
      });
    } finally {
      await fixture(page, (f) => f.clearHostDrafts()).catch(() => {});
      await context.close();
    }
  }, 120_000);

  test("on a host that keeps outgoing snapshots, words typed while the first message is out wait for its acceptance, then save under its session", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    let releaseMessage: (() => void) | null = null;
    await context.routeWebSocket(
      () => true,
      (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((frame) => {
          const message = JSON.parse(String(frame)) as { type: string };
          if (message.type === "chat_message" && !releaseMessage)
            releaseMessage = () => server.send(frame);
          else server.send(frame);
        });
      },
    );
    const page = await context.newPage();
    try {
      await newChat(page);
      const first = "Which harbour shelters the fleet?";
      await field(page).fill(first);
      const id = await fixture(page, (f) => f.draftId());
      await until(page, `f.draft(${JSON.stringify(id)})?.revision === 1`);
      await field(page).press("Enter");
      await settle(async () => releaseMessage !== null, 5_000);
      expect(
        releaseMessage,
        "the message goes once the save that holds its snapshot is acknowledged",
      ).not.toBeNull();
      expect(
        (await hostDrafts(page)).find((d) => d.draftId === id),
        "that save cleared the composer",
      ).toMatchObject({ revision: 2, sessionId: null, preview: "" });
      const newer = "And the harbour fees";
      await field(page).fill(newer);
      // A negative window: the newer words would save within SAVE_DELAY_MS
      // (well under 2s) if anything let them. Nothing may until the answer.
      await settle(
        async () => (await hostDrafts(page)).some((d) => d.draftId === id && d.revision > 2),
        2_000,
      );
      expect(
        (await hostDrafts(page)).find((d) => d.draftId === id),
        "no save lists the snapshot again while its send is out (#3733)",
      ).toMatchObject({ revision: 2, preview: "" });
      expect((await draftOf(page, id))?.text, "the words stay in the field").toBe(newer);
      releaseMessage!();
      await until(page, "f.activeSessionId() !== null");
      const session = (await fixture(page, (f) => f.activeSessionId()))!;
      await settle(async () =>
        (await hostDrafts(page)).some((d) => d.sessionId === session && d.preview === newer),
      );
      expect(
        (await hostDrafts(page)).filter((d) => d.preview === newer).map((d) => d.sessionId),
        "the newer words are that session's draft",
      ).toEqual([session]);
    } finally {
      await fixture(page, (f) => f.clearHostDrafts()).catch(() => {});
      await context.close();
    }
  }, 120_000);
});

describe.skipIf(!executablePath)("deleting a chat with saved work (#3231)", () => {
  test("Sessions retires one real SQLite chat, its saved draft and the browser copy through a lost socket and a reload", async () => {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    try {
      host!.app.wsHost.catalog.persistSessionStub(
        RETIRING,
        "Circe holds the crew",
        null,
        "local-scripted",
      );
      await host!.app.wsHost.catalog.settled!();
      await signIn(page);
      await page.goto(origin);
      await until(page, "f.connected() && f.accountKey() !== null");
      const row = page.locator('[data-session="odysseus-aeaea"]');
      await row.locator("[data-session-main] [role=button]").click();
      await until(page, 'f.activeSessionId() === "odysseus-aeaea" && f.messages() === 24');
      await field(page).fill(DRAFT);
      await committed(page);
      await until(
        page,
        "f.draft(f.draftId())?.revision !== null && f.draft(f.draftId())?.revision > 0",
      );
      const device = () => fixture(page, (f) => f.list(f.accountKey()!));
      expect(JSON.stringify(await device())).toContain(DRAFT);
      expect(
        (await fixture(page, (f) => f.hostDrafts())).some((d) => d.sessionId === RETIRING),
      ).toBe(true);
      await row.getByRole("button", { name: "More for Circe holds the crew" }).click();
      await page.getByText("Delete chat…", { exact: true }).click();
      const confirmation = page.getByRole("button", { name: "Delete chat", exact: true });
      await confirmation.waitFor({ timeout: watchdogMs(5000) });
      // The connection drops while the owner reads the review, and comes back for the same login.
      const before = socketOpens;
      for (const socket of [...hostSockets]) socket.terminate();
      await waitFor(() => socketOpens > before, "a replacement socket");
      await until(page, "f.connected()");
      expect(removals, "a lost connection deletes nothing").toEqual([]);
      expect(await fixture(page, (f) => f.activeSessionId())).toBe(RETIRING);
      expect(await fixture(page, (f) => f.text())).toBe(DRAFT);
      const posted = page.waitForResponse((r) => r.url().endsWith("/api/chat-deletions"), {
        timeout: watchdogMs(6000),
      });
      await confirmation.click();
      const reply = await posted;
      const receipt = await reply.json();
      expect(
        [reply.status(), receipt.status, removals],
        "the exact reviewed chat was admitted once",
      ).toEqual([200, "removed", [receipt.operationId]]);
      expect(receipt.stores).toEqual({
        native: "removed",
        dialogue: "removed",
        projections: "removed",
        drafts: "removed",
        tasks: "removed",
      });
      await page.getByText(/Chat deleted from this brain/).waitFor();
      expect(await row.count()).toBe(0);
      expect(await page.locator('[data-session="odysseus-pylos"]').count()).toBe(1);
      expect(await field(page).inputValue()).toBe("");
      await field(page).press("Enter");
      expect(await fixture(page, (f) => f.activeSessionId())).toBeNull();
      await committed(page);
      expect(JSON.stringify(await device())).not.toContain(DRAFT);
      expect(
        (await fixture(page, (f) => f.hostDrafts())).some((d) => d.sessionId === RETIRING),
      ).toBe(false);
      const history = await page.evaluate(async (id) => {
        const old = await fetch("/api/sessions/" + id);
        return [old.status, (await old.json()).error];
      }, RETIRING);
      expect(history).toEqual([404, "SESSION_NOT_FOUND"]);
      await page.reload();
      await until(page, "f.connected() && f.accountKey() !== null");
      await fixture(page, (f) => f.restoring());
      await page.locator('[data-session="odysseus-pylos"]').waitFor();
      expect(await row.count()).toBe(0);
      expect(await fixture(page, (f) => f.texts())).not.toContain(DRAFT);
      expect(await page.locator(".bk-status-indicator-btn").count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  /** The same login deletes the chat with no page of this browser involved. Its cookie is
   * `Secure`, so asking for the cookies of a plain HTTP origin would leave it out. */
  async function removeElsewhere(context: BrowserContext, id: string) {
    const cookies = await context.cookies();
    const reply = await fetch(`${origin}/api/chat-deletions`, {
      method: "POST",
      headers: {
        origin,
        "content-type": "application/json",
        cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; "),
      },
      body: JSON.stringify({
        operationId: crypto.randomUUID(),
        target: { sessionId: id },
        expected: { backendId: "local-scripted", generation: 1 },
      }),
    });
    expect([reply.status, (await reply.json()).status]).toEqual([200, "removed"]);
  }

  /** A page about to reload onto one chat, with an unsent message kept for another one behind it.
   * The chat in view is resumed, which the host refuses. Only a check or a frame reaches the other. */
  async function reopening(id: string) {
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    added.push(id);
    host!.app.wsHost.catalog.persistSessionStub(id, "Calypso's island", null, "local-scripted");
    await host!.app.wsHost.catalog.settled!();
    await signIn(page);
    await page.goto(origin);
    await until(page, "f.connected() && f.accountKey() !== null");
    for (const [chat, text] of [
      [id, DRAFT],
      [SECOND_SESSION, KEPT],
    ] as const) {
      await page.locator(`[data-session="${chat}"] [data-session-main] [role=button]`).click();
      await until(page, `f.activeSessionId() === "${chat}" && f.messages() === 24`);
      await field(page).fill(text);
      await committed(page);
    }
    /** Frames of the deletion this page receives after its reload. */
    let frames = 0;
    page.on("websocket", (socket) =>
      socket.on("framereceived", ({ payload }) => {
        if (String(payload).includes('"type":"chat_retired"')) frames++;
      }),
    );
    let reads = 0;
    page.on("request", (request) => {
      if (request.url().includes("/api/sessions?")) reads++;
    });
    return {
      context,
      page,
      frames: () => frames,
      reads: () => reads,
      remove: () => removeElsewhere(context, id),
      /** The deleted chat and its message are gone from the page and the device; other work stays. */
      async closed() {
        await until(page, `!f.texts().includes(${JSON.stringify(DRAFT)})`, watchdogMs(10_000));
        await page.locator(`[data-session="${id}"]`).waitFor({ state: "detached" });
        await committed(page);
        const device = JSON.stringify(await fixture(page, (f) => f.list(f.accountKey()!)));
        expect(device, "ITS_MESSAGE_IS_GONE").not.toContain(DRAFT);
        expect(await fixture(page, (f) => f.activeSessionId())).toBe(SECOND_SESSION);
        expect(await field(page).inputValue(), "OTHER_WORK_IS_KEPT").toBe(KEPT);
      },
    };
  }
  const KEPT = "Nestor's ships wait at the harbour";

  for (const first of ["is answered", "fails, and Check again asks anew"] as const)
    test(`a chat deleted elsewhere after the page listed it and before it connected closes when the first check ${first}`, async () => {
      const t = await reopening(first === "is answered" ? "odysseus-ogygia" : "odysseus-scheria");
      const connecting = Promise.withResolvers<void>();
      const { page } = t;
      try {
        holdUpgrades = connecting.promise;
        await page.reload();
        // The page shows its list and the chat it kept, and is not connected.
        await page.locator('[data-session="odysseus-pylos"]').waitFor();
        await until(page, `f.text() === ${JSON.stringify(KEPT)}`);
        await fixture(page, (f) => f.restoring());
        await page.waitForLoadState("networkidle");
        expect(await fixture(page, (f) => f.connected())).toBe(false);
        await t.remove();
        // The saved draft list would drop the message too. Leave it to the check.
        await page.route("**/api/drafts**", (route) => route.fulfill({ status: 503 }));
        if (first !== "is answered")
          await page.route("**/api/sessions**", (route) => route.fulfill({ status: 503 }));
        const before = t.reads();
        connecting.resolve();
        await until(page, "f.connected()");
        if (first !== "is answered") {
          const again = page.getByRole("button", { name: "Check again" });
          await again.waitFor();
          expect(await fixture(page, (f) => f.texts()), "UNPROVEN_IS_KEPT").toContain(DRAFT);
          await page.unroute("**/api/sessions**");
          await again.click();
        }
        await t.closed();
        expect(t.reads(), "THE_HOST_WAS_ASKED_AGAIN").toBeGreaterThan(before);
        expect(t.frames(), "NO_FRAME_TOLD_IT").toBe(0);
      } finally {
        connecting.resolve();
        holdUpgrades = undefined;
        await t.context.close();
      }
    }, 60_000);

  test("a chat with no work here, deleted while the opening list was on its way, leaves no row", async () => {
    const id = "odysseus-thrinacia";
    const context = await browser!.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    const connecting = Promise.withResolvers<void>();
    const arriving = Promise.withResolvers<void>();
    try {
      added.push(id);
      host!.app.wsHost.catalog.persistSessionStub(id, "Cattle of the Sun", null, "local-scripted");
      await host!.app.wsHost.catalog.settled!();
      await signIn(page);
      const answered = Promise.withResolvers<string>();
      let reads = 0;
      await page.route("**/api/sessions?**", async (route) => {
        if (reads++) return route.continue();
        const response = await route.fetch();
        answered.resolve(await response.text());
        await arriving.promise;
        await route.fulfill({ response });
      });
      let frames = 0;
      page.on("websocket", (socket) =>
        socket.on("framereceived", ({ payload }) => {
          if (String(payload).includes('"type":"chat_retired"')) frames++;
        }),
      );
      holdUpgrades = connecting.promise;
      await page.goto(origin);
      expect(await answered.promise, "THE_OPENING_LIST_NAMES_IT").toContain(id);
      await removeElsewhere(context, id);
      connecting.resolve();
      await until(page, "f.connected()");
      arriving.resolve();
      await page.locator('[data-session="odysseus-pylos"]').waitFor();
      await page.waitForLoadState("networkidle");
      expect(await page.locator(`[data-session="${id}"]`).count(), "NO_ROW_IS_LEFT").toBe(0);
      expect(reads, "ONE_MORE_LIST").toBe(2);
      expect(frames, "NO_FRAME_TOLD_IT").toBe(0);
    } finally {
      connecting.resolve();
      arriving.resolve();
      holdUpgrades = undefined;
      await context.close();
    }
  }, 60_000);

  test("a chat deleted elsewhere after the socket opened and before the page spoke on it closes by its frame", async () => {
    const t = await reopening("odysseus-aeolia");
    const { page } = t;
    const probe = Promise.withResolvers<void>();
    try {
      await page.route("**/api/vpn-check", async (route) => {
        const response = await route.fetch();
        await probe.promise;
        await route.fulfill({ response });
      });
      const listed = page.waitForResponse((r) => r.url().includes("/api/sessions?"));
      const opens = socketOpens;
      await page.reload();
      await (await listed).finished();
      await waitFor(() => socketOpens > opens, "the opening page's socket");
      await t.remove();
      expect(t.frames(), "NOT_BEFORE_IT_DECLARES").toBe(0);
      // Only the frame is left to say so.
      await page.route("**/api/sessions**", (route) => route.fulfill({ status: 503 }));
      await page.route("**/api/drafts**", (route) => route.fulfill({ status: 503 }));
      probe.resolve();
      await until(page, "f.connected()");
      await waitFor(() => t.frames() > 0, "the frame held for this socket");
      await until(page, `!f.texts().includes(${JSON.stringify(DRAFT)})`);
      await page.unroute("**/api/sessions**");
      await page.getByRole("button", { name: "Check again" }).click();
      await until(page, `f.text() === ${JSON.stringify(KEPT)}`);
      await t.closed();
      expect(t.frames(), "TOLD_ONCE").toBe(1);
    } finally {
      probe.resolve();
      await t.context.close();
    }
  }, 60_000);
});
