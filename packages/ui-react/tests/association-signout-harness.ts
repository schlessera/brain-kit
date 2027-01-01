import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser, type Page, type Locator } from "playwright";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import { withCachedOrdinaryHostProbe } from "../../ui-server/tests/helpers/boot-probe-cache.js";
import { seedTestUiDb } from "../../ui-server/tests/helpers/seed-ui-db.js";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { generateWav, AUDIO_FIXTURES } from "./browser/offline/audio-fixtures.ts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";
import { testPasswordHash } from "../../../tests/helpers/test-password";

// Shared harness for association-signout-runtime.test.ts and
// association-signout-races-runtime.test.ts (#1022): real password routes and
// IndexedDB. Each matrix cell owns its browser context.
const candidates = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];
export const executablePath = candidates.find(
  (path) => path && statSync(path, { throwIfNoEntry: false })?.isFile(),
);
if (
  !executablePath &&
  !process.env.BRAIN_PINNED_CHROMIUM &&
  process.env.BRAIN_REQUIRE_CHROME === "1"
)
  throw new Error("Association sign-out runtime proof requires real Chrome");
if (!executablePath && !process.env.BRAIN_PINNED_CHROMIUM)
  console.warn(
    "SKIPPING association sign-out runtime proof: no Chrome; association and scoped sign-out are unverified in a browser locally.",
  );

const repo = resolve(import.meta.dir, "../../..");
export const PASSWORD = "the bow only Odysseus can string";
const SESSION = "odysseus-ithaca";
export const runtimeTest = test.skipIf(!executablePath && !process.env.BRAIN_PINNED_CHROMIUM);

let browser: Browser | undefined;
let scratch: string | undefined;
let brain = "";
let assets = "";
let passwordHash = "";
let port = 0;
let originValue = "";
type Host = { app: Awaited<ReturnType<typeof createApp>>; server: ReturnType<typeof Bun.serve> };
let host: Host | undefined;

export function origin(): string {
  return originValue;
}

// A long conversation, so the transcript scrolls and its place means something.
const transcript: SessionHistoryMessage[] = Array.from({ length: 24 }, (_, i) => ({
  role: i % 2 === 0 ? "user" : "assistant",
  content:
    i % 2 === 0
      ? `Question ${i / 2 + 1}: which harbour after Aeolus' island?`
      : `Answer ${(i + 1) / 2}. ${"The winds were loosed from the bag, and the ships were driven back past every headland they had rounded. ".repeat(6)}`,
  toolCalls: [],
}));

/** One host: its own UI database, so its own account partition key. */
async function startHost(db: string): Promise<Host> {
  const backend: AgentBackend = {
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
    listSessions: async () => [
      {
        id: SESSION,
        title: "Winds of Aeolus",
        createdAt: 1,
        lastActiveAt: Date.now(),
        totalCostUsd: 0,
        numTurns: 12,
      },
    ],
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
  const dbPath = resolve(scratch!, db);
  seedTestUiDb(dbPath);
  const app = await withCachedOrdinaryHostProbe(() =>
    createApp({
      config: testServerConfig(
        { brain, db: dbPath },
        {
          AUTH_MODE: "password",
          BRAIN_UI_PASSWORD_HASH: passwordHash,
          COOKIE_SECRET: "odysseus-association-signout-cookie-secret-0123456789",
        },
      ),
      staticRoot: assets,
      registry: createStaticBackendRegistry([backend], backend.id),
      observability: createRecordingObservability(),
      turnTimeoutMs: 60_000,
    }),
  );
  // The same port every time: one origin, so one IndexedDB, as one browser sees one host replaced by another.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    fetch: app.fetch,
    websocket: app.websocket,
  });
  port = server.port!;
  originValue = `http://127.0.0.1:${port}`;
  return { app, server };
}

async function stopHost(h: Host | undefined) {
  if (!h) return;
  h.server.stop(true);
  h.app.cancelActiveTurns();
  await h.app.close();
}

export type AssociationSignoutBuild = (
  repo: string,
  hook: ReturnType<typeof runtimeHookPhases>,
) => Promise<[string, string, number]>;

export function createAssociationSignoutHooks(fileName: string, build: AssociationSignoutBuild) {
  const hook = runtimeHookPhases(fileName);
  const setUp = () =>
    hook.phase("setup", async () => {
      if (!executablePath && !process.env.BRAIN_PINNED_CHROMIUM) return;
      const [out, err, code] = await build(repo, hook);
      if (code !== 0)
        throw new Error(
          `Association sign-out fixture package build failed (${code}): ${out}\n${err}`,
        );
      // tmp-path: owned and removed in tearDown() below.
      scratch = await mkdtemp(resolve(tmpdir(), "odysseus-association-signout-"));
      brain = resolve(scratch, "brain");
      await hook.phase("fixture-files", () => createFixtureBrain(repo, brain));
      assets = resolve(scratch, "client");
      await mkdir(assets);
      const bundle = Bun.spawn(
        [
          process.execPath,
          "-e",
          'const result = await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:"client.js"}); if(!result.success){console.error(result.logs);process.exit(1);}',
          resolve(import.meta.dir, "fixtures/association-signout-client.tsx"),
          assets,
        ],
        { cwd: repo, stdout: "pipe", stderr: "pipe" },
      );
      const [bundleOut, bundleErr, bundleCode] = await hook.child("client-build", bundle);
      if (bundleCode !== 0)
        throw new Error(
          `Association sign-out client build failed (${bundleCode}): ${bundleOut}\n${bundleErr}`,
        );
      await hook.phase("fixture-assets", async () => {
        await writeFile(
          resolve(assets, "index.html"),
          '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
        );
        await writeFile(
          resolve(assets, "signout-worker.js"),
          'self.addEventListener("install",event=>event.waitUntil(caches.open("odysseus-signout-shell").then(cache=>cache.addAll(["/","/client.js","/kit.css","/app.css"]))));self.addEventListener("activate",event=>event.waitUntil(self.clients.claim()));self.addEventListener("fetch",event=>{if(new URL(event.request.url).pathname.startsWith("/api/"))return;event.respondWith(fetch(event.request).catch(()=>caches.match(event.request)));});',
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
          resolve(scratch!, "ithaca.gpx"),
          '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Approaching Ithaca</name><trkseg><trkpt lat="0" lon="0"/><trkpt lat="0" lon="0.001"/></trkseg></trk></gpx>',
        );
        await writeFile(resolve(scratch!, "microphone.wav"), generateWav(AUDIO_FIXTURES.note10s));
        passwordHash = await testPasswordHash(PASSWORD);
      });
      host = await hook.phase("host-start", () => startHost("ithaca.db"));
      browser = await hook.phase("chrome-launch", () =>
        launchTestBrowser(chromium, {
          ...(process.env.BRAIN_PINNED_CHROMIUM ? {} : { executablePath }),
          headless: true,
          args: [
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--use-fake-ui-for-media-stream",
            "--use-fake-device-for-media-stream",
            `--use-file-for-fake-audio-capture=${resolve(scratch!, "microphone.wav")}`,
            "--autoplay-policy=no-user-gesture-required",
          ],
          timeout: 120_000,
        }),
      );
    });
  const tearDown = () =>
    hook.phase("cleanup", async () => {
      await browser?.close();
      await stopHost(host);
      if (scratch) await rm(scratch, { recursive: true, force: true });
    });
  return { setUp, tearDown };
}

export type Work = {
  key(): string | null;
  ready(): Promise<void>;
  held(): boolean;
  read(partition: string): Promise<Array<{ key: string; value: unknown }>>;
  rows(partition: string): Promise<Array<{ id: string; bytes: number; partition: string }>>;
  sizes(): Promise<Array<{ partition: string; records: number }>>;
  seed(partition: string, id: string, transcript?: boolean): Promise<void>;
  edit(): Promise<void>;
  stage(): void;
  receipt(partition: string): Promise<void>;
  extra(partition: string): Promise<void>;
  assign(id: string): Promise<string>;
  move(from: string, to: string, keys: string[]): Promise<string>;
  refresh(): void;
  quota(id: string): Promise<void>;
  quotaFailures(): number | undefined;
  restore(): void;
  clearFailure(): void;
  fullDiscard(id: string): Promise<string>;
  discardBarrier(): "idle" | "recovery" | "discarding";
  reopenUnassigned(): Promise<void>;
  authorize(): Promise<void>;
  tryStale(): boolean;
  authExpire(): Promise<void>;
  compose(): void;
  background(): {
    settingsClosed: number;
    dictationCancelled: number;
    finalText: string;
    partial: string;
  };
  live(kind: "final" | "partial" | "draining"): void;
  pendingTranscript(): Promise<void>;
  pendingInventory(): Promise<void>;
  release(): void;
  pendingDone(): Promise<unknown>;
  dirty(): void;
  snapshot(): Promise<string>;
  holdWriter(): Promise<void>;
  snapshots(): number;
  staleWrite(): Promise<string>;
  staleNative(): Promise<string>;
  staleNativeMove(): Promise<string>;
  vpn(): string;
  probe(): void;
  draftTexts(): string[];
  pending(): boolean;
  prepareUnassignedClear(): void;
  staleUnassignedClear(): Promise<string>;
  clearUnassigned(): Promise<void>;
  unassignedClosed(): Promise<boolean>;
  stageAdmission(): Promise<void>;
  finishStaleAdmission(): Promise<string>;
  holdRecordingLock(): Promise<void>;
  lockHeld(): boolean;
  releaseRecordingLock(): void;
  holdInventoryRecovery(): Promise<void>;
  releaseInventoryRecovery(): Promise<void>;
  recoveryEvents(): Array<{ root: string; partition: string; state: string; error?: string }>;
  transcriptFailure(): {
    name: string;
    message: string;
    stack: string;
    locks: { held: Array<{ name: string }> };
  } | null;
  captureUnassigned(): Promise<void>;
  captureActive(): { id: string; partition: string } | null;
  stopCapture(): Promise<void>;
  captureEffectAccount(): string | null | undefined;
  holdAccountCommit(): Promise<void>;
  releaseAccountCommit(): void;
  beginUnassignedCapture(): void;
  captureDone(): Promise<void>;
  captureProgress(): { held: boolean; requested: boolean; started: boolean };
  failUnassignedClear(): void;
  holdUnassignedWriter(): Promise<void>;
  staleUnassignedWrite(): Promise<string>;
  recoveryAction(action: "associate" | "discard" | "transcript", id: string): Promise<string>;
  mountColdReader(delayStorage?: boolean): Promise<void>;
  coldKey(): string | null;
  coldPlayback(): Promise<void>;
  coldPlayable(): Promise<boolean>;
  stageColdPlayback(): Promise<void>;
  releaseColdPlayback(): Promise<string>;
  stageColdTranscript(): Promise<void>;
  coldRecovery(): Promise<string>;
  releaseColdTranscript(): Promise<string>;
  stageUnassignedClear(): void;
  clearWaiting(): boolean;
  releaseUnassignedClear(): void;
  coldRefreshes(): number;
  flushColdStorage(): void;
  coldStart(): Promise<void>;
  coldActive(): { id: string; partition: string } | null;
  coldStop(): Promise<void>;
  cacheShell(): Promise<void>;
  replaceRoot(): Promise<void>;
  replacementReady(): boolean;
  replacementHasSignIn(): boolean;
  holdPeerQuery(): void;
  peerQueryWaiting(): boolean;
  releasePeerQuery(): void;
};
declare global {
  interface Window {
    __work: Work;
  }
}

export async function work<T>(page: Page, fn: (w: Work) => T): Promise<Awaited<T>> {
  return (await page.evaluate(fn, await page.evaluateHandle(() => window.__work))) as Awaited<T>;
}

/** Await at least one real audio chunk committed to IndexedDB for the active capture. */
export async function awaitCaptureChunk(page: Page) {
  await page.waitForFunction(
    async () => {
      const active = window.__work.captureActive();
      if (!active) return false;
      const records = await window.__work.read(active.partition);
      return records.some((r) => r.key.startsWith(`recording:chunk:${active.id}:`));
    },
    undefined,
    { timeout: 10_000 },
  );
}

export async function settled(page: Page) {
  await page.waitForFunction(
    () =>
      !document
        .getAnimations()
        .some(
          (a) => a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity,
        ),
  );
}

export async function boot(width = 390, theme = "dark", coarse = false) {
  const context = await browser!.newContext({
    viewport: { width, height: 900 },
    hasTouch: coarse,
    reducedMotion: "reduce",
  });
  await context.addInitScript(
    ({ theme }) => {
      document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.dataset.theme = theme;
      });
    },
    { theme },
  );
  const page = await context.newPage();
  const blocked: string[] = [];
  const hostWrites: string[] = [];
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === originValue) {
      if (!["GET", "HEAD", "OPTIONS"].includes(route.request().method()))
        hostWrites.push(`${route.request().method()} ${url.pathname}`);
      return route.continue();
    }
    blocked.push(url.href);
    return route.abort();
  });
  await page.goto(originValue);
  await page.waitForFunction(() => !!window.__work);
  await page.locator("input[type=password]").waitFor();
  return { page, context, blocked, hostWrites };
}

export async function signIn(page: Page) {
  await settled(page);
  await page.locator("input[type=password]").fill(PASSWORD);
  const navigation = page.waitForNavigation();
  await act(page, page.getByRole("button", { name: "Sign in", exact: true }));
  await navigation;
  await page.waitForFunction(() => !!window.__work?.key());
  await work(page, (w) => w.ready());
  await settled(page);
}

export async function act(page: Page, control: Locator) {
  await settled(page);
  if (await page.evaluate(() => matchMedia("(pointer:coarse)").matches)) await control.tap();
  else await control.click();
}

export async function click(page: Page, name: string) {
  await act(page, page.getByRole("button", { name, exact: true }));
}

export async function accessible(page: Page, dialog: Locator) {
  // A reaching Button (`.bk-hit`, #3252) keeps its kit paint. Under a coarse
  // pointer it must own elementFromPoint 1px inside each edge of its 44px
  // target; a fine pointer has no 44px floor. Every other control keeps its box.
  const targets = await dialog
    .locator("button, [role=button], [role=checkbox]")
    .evaluateAll((nodes) =>
      nodes.map((n) => {
        const el = n as HTMLElement,
          r = el.getBoundingClientRect();
        if (!el.classList.contains("bk-hit"))
          return { name: el.textContent, ok: r.width >= 44 && r.height >= 44 };
        if (el.style.minHeight === "44px") return { name: el.textContent, ok: false };
        if (
          !matchMedia("(any-pointer: coarse)").matches ||
          el.matches(":disabled") ||
          el.getAttribute("aria-disabled") === "true"
        )
          return { name: el.textContent, ok: true };
        el.scrollIntoView({ block: "center" });
        const b = el.getBoundingClientRect(),
          w = Math.max(b.width, 44),
          h = Math.max(b.height, 44),
          x = b.left + b.width / 2,
          y = b.top + b.height / 2;
        const owned = [
          [x, y - h / 2 + 1],
          [x, y + h / 2 - 1],
          [x - w / 2 + 1, y],
          [x + w / 2 - 1, y],
        ].every(([px, py]) => {
          const hit = document.elementFromPoint(px!, py!);
          return !!hit && (hit === el || el.contains(hit));
        });
        return { name: el.textContent, ok: owned };
      }),
    );
  expect(targets.length, "dialog has actual controls").toBeGreaterThan(0);
  expect(
    targets.filter((t) => !t.ok).map((t) => t.name),
    "all dialog targets reach at least 44 by 44",
  ).toEqual([]);
  await page.addScriptTag({ path: resolve(repo, "node_modules/axe-core/axe.min.js") });
  const failures = await page.evaluate(async () => {
    const axe = (window as unknown as { axe: typeof import("axe-core") }).axe;
    return (
      await axe.run(document.querySelector("dialog")!, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
      })
    ).violations.map((v) => ({ id: v.id, nodes: v.nodes.map((n) => n.target) }));
  });
  expect(failures, "dialog meets scoped WCAG A/AA checks in the real browser").toEqual([]);
}

export const association = (page: Page) =>
  page.getByRole("dialog", { name: "Drafts recorded before you signed in" });
export async function associationShown(page: Page) {
  await association(page).waitFor();
  await association(page).getByRole("checkbox").first().waitFor();
}
export const signout = (page: Page) => page.getByRole("dialog", { name: "Sign out of Brain?" });
export async function assertEmpty(page: Page, key: string) {
  const records = await page.evaluate((key) => window.__work.read(`account:${key}`), key);
  expect(
    records,
    "every account record, including orphan chunks, receipts and work snapshots, is deleted",
  ).toEqual([]);
  const sizes = await work(page, (w) => w.sizes());
  expect(
    sizes.filter((s) => s.partition === `account:${key}`),
    "account size ledger is empty too",
  ).toEqual([]);
}
