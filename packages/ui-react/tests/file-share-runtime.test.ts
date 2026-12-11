import { runtimePackageBuild } from "./fixtures/runtime-package-build";
// #5861: the file viewer's Share options fetch or render their file before
// navigator.share can run, and Chrome allows that call only within a short
// user activation after the click. Only a real browser decides when that
// activation lapses, so the proof runs in Chrome with navigator.share stubbed
// to refuse a call made without one, as a browser that can share files does.
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import { until } from "../../../tests/helpers/until";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import { makeFakeBackend } from "../../ui-server/tests/helpers/fake-backend.ts";
import { png } from "../../ui-server/tests/helpers/markup-images.ts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";

const executablePath = [
  process.env.PUPPETEER_EXECUTABLE_PATH,
  process.env.BRAIN_UI_CHROME_PATH,
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((path) => path && statSync(path, { throwIfNoEntry: false })?.isFile());
if (!executablePath && process.env.BRAIN_REQUIRE_CHROME === "1")
  throw new Error("File share runtime proof requires real Chrome");
if (!executablePath)
  console.warn("SKIPPING file share runtime proof: no Chrome; the activation flow is unverified.");

/** 26 MiB: over the 25 MiB preview limit, so the viewer offers only "Share file". */
const LARGE = "notes/aegean-chart-scans.pdf";
const LARGE_BYTES = 27_262_976;
const NOTE = "notes/raft-reference.md";
const IMAGE = "notes/ithaca-coastline.png";
const READY = "Ready — tap to share";
const PROBE = "__file_share_probe ";
/** What the held render route answers with, standing in for the server's PDF. */
const RENDERED = Buffer.from("%PDF-1.7\n% The raft, rendered for Odysseus on 2026-07-12\n%%EOF\n");

type ProbeEvent =
  | { kind: "activation"; active: boolean }
  | { kind: "preparing" | "ready"; text: string }
  | { kind: "refused" }
  | { kind: "share"; name: string; type: string; size: number; digest: string; head: number[] }
  | { kind: "download"; name: string };

const repo = resolve(import.meta.dir, "../../..");
const hook = runtimeHookPhases("file-share-runtime");
let fixture: string | undefined;
let origin = "";
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let browser: Browser | undefined;
let largeShare: ProbeEvent;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

beforeAll(async () => {
  if (!executablePath) return;
  await runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook);
  fixture = await mkdtemp(resolve(tmpdir(), "odysseus-file-share-"));
  const brain = resolve(fixture, "brain");
  await hook.phase("fixture-brain", () => createFixtureBrain(repo, brain));
  // Seeded, so every chunk differs and a reordered or truncated share shows in the digest.
  const large = new Uint8Array(LARGE_BYTES);
  const words = new Uint32Array(large.buffer);
  for (let i = 0, state = 0x0d15ea5e; i < words.length; i++)
    words[i] = state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
  await writeFile(resolve(brain, LARGE), large);
  largeShare = {
    kind: "share",
    name: "aegean-chart-scans.pdf",
    type: "application/pdf",
    size: LARGE_BYTES,
    digest: sha256(large),
    head: [...large.subarray(0, 3)],
  };
  // Wider than the 2048px share target, so "Share optimized" re-encodes it.
  await writeFile(resolve(brain, IMAGE), png(2400, 1600, { alpha: false, fill: [30, 90, 160] }));
  const assets = resolve(fixture, "assets");
  await mkdir(assets);
  const build = Bun.spawn(
    [
      process.execPath,
      "-e",
      'const r=await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:"client.js"});if(!r.success){console.error(r.logs);process.exit(1)}',
      resolve(import.meta.dir, "fixtures/file-share-client.tsx"),
      assets,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  );
  const [out, err, code] = await hook.child("client-build", build);
  if (code !== 0) throw new Error(`File share client build failed (${code}): ${out}\n${err}`);
  await writeFile(
    resolve(assets, "index.html"),
    '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><title>Odysseus file share</title><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>body{margin:0;background:var(--bk-color-canvas);color:var(--bk-color-ink)}section[aria-label="File viewer"]{height:700px;max-width:900px;margin:auto}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
  );
  for (const [name, pkg] of [
    ["kit.css", "ui-kit"],
    ["app.css", "ui-react"],
  ] as const)
    await writeFile(
      resolve(assets, name),
      await readFile(resolve(repo, `packages/${pkg}/dist/styles.css`)),
    );
  const backend = makeFakeBackend({ id: "file-share-fixture" });
  app = await hook.phase("host-start", () =>
    createApp({
      config: testServerConfig({ brain, db: resolve(fixture!, "ui.db") }),
      registry: createStaticBackendRegistry([backend], backend.id),
      staticRoot: assets,
      observability: createRecordingObservability(),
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
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    }),
  );
}, 180_000);

afterAll(() =>
  hook.phase("cleanup", async () => {
    await browser?.close();
    server?.stop(true);
    await app?.close();
    if (fixture) await rm(fixture, { recursive: true, force: true });
  }),
);

/**
 * Runs in the page before the app. It reports through console messages only:
 * every Playwright evaluation, binding reply and locator query runs with a
 * user gesture, which would renew the very activation the test waits out.
 */
function installShareProbe({
  prefix,
  ready,
  refuseAbove,
}: {
  prefix: string;
  ready: string;
  refuseAbove?: number;
}) {
  const report = (event: Record<string, unknown>) => console.log(prefix + JSON.stringify(event));
  const activation = Object.getOwnPropertyDescriptor(Navigator.prototype, "userActivation")!.get!;
  const isActive = () => (activation.call(navigator) as UserActivation).isActive;
  // Headless Linux Chrome cannot share files; this is a browser that can, and
  // that refuses a share made without transient activation, as Chrome does.
  Object.defineProperty(Navigator.prototype, "canShare", {
    configurable: true,
    writable: true,
    value: (data?: ShareData) => (data?.files?.length ?? 0) > 0,
  });
  Object.defineProperty(Navigator.prototype, "share", {
    configurable: true,
    writable: true,
    value: async (data: ShareData) => {
      if (!isActive()) {
        report({ kind: "refused" });
        throw new DOMException("Share needs transient user activation", "NotAllowedError");
      }
      const file = data.files![0]!;
      // A browser that caps the size of a shared file refuses it however live the activation.
      if (refuseAbove !== undefined && file.size > refuseAbove) {
        report({ kind: "refused" });
        throw new DOMException("Share refused by the browser", "NotAllowedError");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const digest = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      report({
        kind: "share",
        name: file.name,
        type: file.type,
        size: file.size,
        digest,
        head: [...bytes.subarray(0, 3)],
      });
    },
  });
  let active = false;
  setInterval(() => {
    if (isActive() === active) return;
    active = !active;
    report({ kind: "activation", active });
  }, 10);
  let busy = false;
  let shown = false;
  new MutationObserver(() => {
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    const preparing = items.find((item) => item.getAttribute("aria-busy") === "true");
    if (!!preparing !== busy) {
      busy = !busy;
      if (preparing) report({ kind: "preparing", text: preparing.textContent });
    }
    const waiting = items.find((item) => item.textContent?.includes(ready));
    if (!!waiting !== shown) {
      shown = !shown;
      if (waiting) report({ kind: "ready", text: waiting.textContent });
    }
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
}

interface Viewer {
  page: Page;
  context: BrowserContext;
  events: ProbeEvent[];
  /** Raw-file fetches the page made (not the image element's own load), by path. */
  raw: string[];
  renders: unknown[];
  outside: string[];
  /** Index into `events` at the click under test. */
  mark: number;
}

/**
 * Holds a request until the activation of the click under test has lapsed:
 * the page's latest activation report is a lapse, made after the click. The
 * page can already be active before the click (a locator query renews it), so
 * the click itself need not report a change.
 */
async function lapse(viewer: Viewer) {
  await until(
    () => {
      const at = viewer.events.findLastIndex((event) => event.kind === "activation");
      const last = viewer.events[at];
      return at >= viewer.mark && last?.kind === "activation" && !last.active;
    },
    () => ({ waitingFor: "the click's activation to lapse", events: viewer.events }),
    30_000,
  );
}

async function openViewer(
  path: string,
  hold: boolean,
  share: { refuseAbove?: number } = {},
): Promise<Viewer> {
  const context = await browser!.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(installShareProbe, { prefix: PROBE, ready: READY, ...share });
  const page = await context.newPage();
  const viewer: Viewer = { page, context, events: [], raw: [], renders: [], outside: [], mark: 0 };
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) {
      viewer.outside.push(url.href);
      return route.abort();
    }
    if (
      url.pathname === "/api/files/content" &&
      url.searchParams.get("raw") === "1" &&
      request.resourceType() === "fetch"
    ) {
      viewer.raw.push(url.searchParams.get("path")!);
      if (hold) await lapse(viewer);
      return route.continue();
    }
    if (url.pathname === "/api/render") {
      viewer.renders.push(request.postDataJSON());
      if (hold) await lapse(viewer);
      return route.fulfill({ status: 200, contentType: "application/pdf", body: RENDERED });
    }
    return route.continue();
  });
  page.on("console", (message) => {
    const text = message.text();
    if (text.startsWith(PROBE)) viewer.events.push(JSON.parse(text.slice(PROBE.length)));
  });
  page.on("download", (download) =>
    viewer.events.push({ kind: "download", name: download.suggestedFilename() }),
  );
  await page.goto(`${origin}/?${new URLSearchParams({ path })}`);
  await shareButton(page).waitFor();
  return viewer;
}

const shareButton = (page: Page) => page.getByRole("button", { name: "Share", exact: true });

/** Clicks, then waits for what the click ended in: a ready state, a share or a download. */
async function clickAndSettle(viewer: Viewer, click: () => Promise<void>): Promise<ProbeEvent> {
  viewer.mark = viewer.events.length;
  await click();
  let settled: ProbeEvent | undefined;
  await until(
    () =>
      !!(settled = viewer.events
        .slice(viewer.mark)
        .find((event) => ["ready", "share", "download"].includes(event.kind))),
    () => ({ waitingFor: "a ready state, a share or a download", events: viewer.events }),
    30_000,
  );
  return settled!;
}

const since = (viewer: Viewer, from: number, kinds: string[]) =>
  viewer.events.slice(from).filter((event) => kinds.includes(event.kind));

async function openFile(viewer: Viewer, path: string) {
  await viewer.page.evaluate(
    (target) =>
      (
        window as unknown as { __fileShareFixture: { open: (path: string) => Promise<void> } }
      ).__fileShareFixture.open(target),
    path,
  );
  await viewer.page.waitForFunction(
    (target) =>
      (
        window as unknown as { __fileShareFixture: { loaded: (path: string) => boolean } }
      ).__fileShareFixture.loaded(target),
    path,
  );
}

// The slow cases wait out Chrome's real activation window (about five
// seconds), which no controlled clock can shorten: the browser decides it.
describe.skipIf(!executablePath)("sharing a file that takes time to prepare", () => {
  test("a large file shares on the first click when it is ready in time, and otherwise turns ready and shares its original bytes on the next click", async () => {
    const fast = await openViewer(LARGE, false);
    try {
      expect(await clickAndSettle(fast, () => shareButton(fast.page).click())).toEqual(largeShare);
      expect(since(fast, 0, ["ready", "refused", "download"])).toEqual([]);
      expect(fast.raw).toEqual([LARGE]);
      expect(fast.outside).toEqual([]);
    } finally {
      await fast.context.close();
    }

    const slow = await openViewer(LARGE, true);
    try {
      const start = slow.events.length;
      expect(await clickAndSettle(slow, () => shareButton(slow.page).click())).toEqual({
        kind: "ready",
        text: `Share file${READY}`,
      });
      // Progress showed on the option while the bytes were held back.
      expect(since(slow, start, ["preparing"])).toEqual([
        { kind: "preparing", text: "Share filePreparing 0 B / 26 MB" },
      ]);
      const ready = slow.page.getByRole("menuitem").filter({ hasText: READY });
      expect(await clickAndSettle(slow, () => ready.click())).toEqual(largeShare);
      expect(since(slow, start, ["refused", "download"])).toEqual([]);
      expect(slow.raw).toEqual([LARGE]);
      expect(slow.outside).toEqual([]);
    } finally {
      await slow.context.close();
    }
  }, 60_000);

  test("a server render that outlasts the activation turns ready, and the next click shares the rendered PDF", async () => {
    const viewer = await openViewer(NOTE, true);
    try {
      await shareButton(viewer.page).click();
      const start = viewer.events.length;
      const option = viewer.page.getByRole("menuitem", { name: "Share as PDF" });
      expect(await clickAndSettle(viewer, () => option.click())).toEqual({
        kind: "ready",
        text: `Share as PDF${READY}`,
      });
      const ready = viewer.page.getByRole("menuitem").filter({ hasText: READY });
      expect(await clickAndSettle(viewer, () => ready.click())).toEqual({
        kind: "share",
        name: "raft-reference.pdf",
        type: "application/pdf",
        size: RENDERED.length,
        digest: sha256(RENDERED),
        head: [...RENDERED.subarray(0, 3)],
      });
      expect(since(viewer, start, ["refused", "download"])).toEqual([]);
      expect(viewer.renders).toHaveLength(1);
      expect(viewer.renders[0]).toMatchObject({
        contentType: "markdown",
        format: "pdf",
        title: "raft-reference.md",
      });
      expect(viewer.outside).toEqual([]);
    } finally {
      await viewer.context.close();
    }
  }, 60_000);

  test("an optimized image that outlasts the activation turns ready, and the next click shares the re-encoded JPEG", async () => {
    const viewer = await openViewer(IMAGE, true);
    try {
      await shareButton(viewer.page).click();
      const start = viewer.events.length;
      const option = viewer.page.getByRole("menuitem", { name: "Share optimized" });
      expect(await clickAndSettle(viewer, () => option.click())).toEqual({
        kind: "ready",
        text: `Share optimized${READY}`,
      });
      const ready = viewer.page.getByRole("menuitem").filter({ hasText: READY });
      const shared = await clickAndSettle(viewer, () => ready.click());
      expect(shared).toMatchObject({
        kind: "share",
        name: "ithaca-coastline.jpg",
        type: "image/jpeg",
        head: [0xff, 0xd8, 0xff],
      });
      expect((shared as { size: number }).size).toBeLessThanOrEqual(1_048_576);
      expect(since(viewer, start, ["refused", "download"])).toEqual([]);
      expect(viewer.raw).toEqual([IMAGE]);
      expect(viewer.outside).toEqual([]);
    } finally {
      await viewer.context.close();
    }
  }, 60_000);

  test("a prepared file is shared again without a fetch while the viewer shows it, and fetched again after it showed another file", async () => {
    const viewer = await openViewer(LARGE, false);
    try {
      expect(await clickAndSettle(viewer, () => shareButton(viewer.page).click())).toEqual(
        largeShare,
      );
      expect(await clickAndSettle(viewer, () => shareButton(viewer.page).click())).toEqual(
        largeShare,
      );
      expect(viewer.raw).toEqual([LARGE]);
      await openFile(viewer, NOTE);
      await openFile(viewer, LARGE);
      expect(await clickAndSettle(viewer, () => shareButton(viewer.page).click())).toEqual(
        largeShare,
      );
      expect(viewer.raw).toEqual([LARGE, LARGE]);
      expect(since(viewer, 0, ["ready", "refused", "download"])).toEqual([]);
    } finally {
      await viewer.context.close();
    }
  }, 60_000);

  test("a share the browser refuses on the ready tap, with the activation live, shows the refusal instead of the ready state again or a download", async () => {
    const viewer = await openViewer(LARGE, true, { refuseAbove: 1_048_576 });
    try {
      expect(await clickAndSettle(viewer, () => shareButton(viewer.page).click())).toEqual({
        kind: "ready",
        text: `Share file${READY}`,
      });
      const tap = viewer.events.length;
      await viewer.page.getByRole("menuitem").filter({ hasText: READY }).click();
      await until(
        () => since(viewer, tap, ["refused"]).length > 0,
        () => ({ waitingFor: "the browser's refusal", events: viewer.events }),
        30_000,
      );
      // The tap has settled once the trigger is no longer busy; the activation no longer matters.
      await viewer.page.waitForFunction(
        () => !document.querySelector<HTMLButtonElement>('button[aria-label="Share"]')!.disabled,
      );
      expect(
        await viewer.page.evaluate(
          (ready) => ({
            error:
              document
                .querySelector('button[aria-label="Share"]')!
                .parentElement!.getAttribute("title") ?? null,
            ready: [...document.querySelectorAll('[role="menuitem"]')].filter((item) =>
              item.textContent?.includes(ready),
            ).length,
            // A menu left open behind the error would keep capturing Escape while invisible.
            expanded: document
              .querySelector('button[aria-label="Share"]')!
              .getAttribute("aria-expanded"),
          }),
          READY,
        ),
      ).toEqual({ error: "The browser refused to share this file", ready: 0, expanded: "false" });
      expect(since(viewer, tap, ["refused", "share", "download"])).toEqual([{ kind: "refused" }]);
      expect(viewer.raw).toEqual([LARGE]);
    } finally {
      await viewer.context.close();
    }
  }, 60_000);
});
