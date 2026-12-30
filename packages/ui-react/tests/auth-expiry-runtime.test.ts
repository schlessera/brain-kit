import { expectReadingPositionSaved } from "./fixtures/reading-position-proof.ts";
import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from "playwright";
import { watchdogMs } from "../../../scripts/test-deadlines";
import { until as untilHost } from "../../../tests/helpers/until";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import type {
  ClientChatMessage,
  ClientMessage,
  ServerMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import { resultFrame } from "../../ui-server/tests/helpers/fake-backend.js";
import { chromePath } from "./fixtures/runtime-host";
import {
  type Host,
  PASSWORD,
  DRAFT,
  SESSION,
  transcript,
  startAccountHost,
  stopHost,
  signInToHost,
  writeAccountAssets,
} from "./fixtures/account-host";
import { generateWav, AUDIO_FIXTURES } from "./browser/offline/audio-fixtures.ts";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";
import { createDraftStore } from "../../ui-server/src/drafts/store";
import {
  seedServingDb,
  writableTestConnection,
} from "../../ui-server/tests/helpers/serving-seed.js";

// Warm auth expiry (#1018): real password routes, WebSocket revocation,
// Chromium microphone and IndexedDB. A held transaction proves that capture
// ends before the snapshot commits and protected DOM unmounts only afterward.
// Explicit same-account sign-in restores context without navigation; another
// host account restores nothing. Every browser cell owns its host and origin.
const executablePath = chromePath("auth-expiry-runtime.test.ts");

const repo = resolve(import.meta.dir, "../../..");
let browser: Browser | undefined;
let scratch: string | undefined;
let brain = "";
let assets = "";
let passwordHash = "";
let port = 0;
let origin = "";
let sessionTitle = "Winds of Aeolus";
// Fixed, so an unchanged list has unchanged bytes.
const listedAt = Date.now();
/** Rewrites the live host's answer to an API read, below the browser's cache. */
let rewrite: ((path: string, res: Response) => Response | Promise<Response>) | undefined;
/** What the host answered to each session list read, before any rewrite. */
const listReads: {
  status: number;
  /** The validator the browser held, and the one this answer carries. */
  condition: string | null;
  validator: string | null;
  startup: boolean;
  login: boolean;
  cache: string | null;
}[] = [];
let host: Host | undefined;
/** The text of every turn the host started. */
const turns: string[] = [];
/** Holds a started turn before its agent names the chat, or before it answers. */
let pause: ((prompt: string, before: "name" | "answer") => Promise<void> | undefined) | undefined;

async function startHost(db: string) {
  const next = await startAccountHost({
    brain,
    assets,
    db: resolve(scratch!, db),
    port,
    passwordHash,
    cookieSecret: "odysseus-auth-expiry-cookie-secret-0123456789",
    sessions: [SESSION],
    sessionTitle: () => sessionTitle,
    listedAt,
    history: db.includes("window") ? [...transcript.slice(8), ...transcript] : transcript,
    async startTurn({ bridge, sessionId, prompt }) {
      turns.push(prompt);
      const id = sessionId ?? "odysseus-new";
      const unnamed = pause?.(prompt, "name");
      if (unnamed) await unnamed;
      bridge.emit({ type: "session_info", sessionId: id, isNew: !sessionId });
      const unanswered = pause?.(prompt, "answer");
      if (unanswered) await unanswered;
      bridge.emit(resultFrame(id));
    },
    async afterFetch(req, res) {
      const path = new URL(req.url).pathname;
      if (req.method !== "GET" || !path.startsWith("/api/")) return res;
      if (path === "/api/sessions")
        listReads.push({
          status: res.status,
          condition: req.headers.get("if-none-match"),
          validator: res.headers.get("etag"),
          startup: req.headers.get("x-brain-startup") === "1",
          login: req.headers.get("x-brain-login") === "1",
          cache: res.headers.get("cache-control"),
        });
      return rewrite ? rewrite(path, res) : res;
    },
  });
  port = next.server.port!;
  origin = `http://127.0.0.1:${port}`;
  return next;
}

const hook = runtimeHookPhases("auth-expiry-runtime");

beforeAll(async () => {
  if (!executablePath) return;
  const [out, err, code] = await runtimePackageBuild(repo, ["ui-react", "ui-server", "core"], hook);
  if (code !== 0)
    throw new Error(`Local work fixture package build failed (${code}): ${out}\n${err}`);
  scratch = await mkdtemp(resolve(tmpdir(), "odysseus-auth-expiry-"));
  brain = resolve(scratch, "brain");
  await hook.phase("fixture-brain", () => createFixtureBrain(repo, brain));
  assets = resolve(scratch, "client");
  await mkdir(assets);
  const bundle = Bun.spawn(
    [
      process.execPath,
      "-e",
      'const result = await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:"client.js"}); if(!result.success){console.error(result.logs);process.exit(1);}',
      resolve(import.meta.dir, "fixtures/auth-expiry-client.ts"),
      assets,
    ],
    { cwd: repo, stdout: "pipe", stderr: "pipe" },
  );
  const [bundleOut, bundleErr, bundleCode] = await hook.child("client-build", bundle);
  if (bundleCode !== 0)
    throw new Error(`Local work client build failed (${bundleCode}): ${bundleOut}\n${bundleErr}`);
  await writeAccountAssets(repo, assets, scratch);
  await writeFile(
    resolve(scratch, "ithaca.gpx"),
    '<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1"><trk><name>Approaching Ithaca</name><trkseg><trkpt lat="0" lon="0"/><trkpt lat="0" lon="0.001"/></trkseg></trk></gpx>',
  );
  await writeFile(resolve(scratch, "microphone.wav"), generateWav(AUDIO_FIXTURES.note10s));
  passwordHash = await Bun.password.hash(PASSWORD);
  host = await hook.phase("host-start", () => startHost("ithaca.db"));
  browser = await hook.phase("chrome-launch", () =>
    launchTestBrowser(chromium, {
      executablePath,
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
}, 180_000);

afterAll(() =>
  hook.phase("cleanup", async () => {
    try {
      await browser?.close();
    } finally {
      try {
        await stopHost(host);
      } finally {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    }
  }),
);

type Outcome<T = unknown> = { ok: true; value: T } | { ok: false; error: string };
type Fixture = {
  phase(): string;
  snapshotFailed(): boolean;
  hasSnapshot(): boolean;
  recording(): Promise<
    Array<{ id: string; state: string; savedThroughMs: number; chunkCount: number }>
  >;
  tracks(): unknown[];
  allImages(): unknown[];
  draftId(): string;
  openUnbound(id: string): void;
  rotateUnbound(): void;
  nearLimitTracks(): void;
  savedThrough(): number | null;
  chunkEnds(): Promise<number[]>;
  ended(): boolean[];
  readAudio(key: string, id: string): Promise<Outcome>;
  held(): boolean;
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
};
const fixture = <T>(page: Page, fn: (f: Fixture) => T) =>
  page.evaluate(`(${fn.toString()})(window.__local)`) as Promise<Awaited<T>>;
async function until(page: Page, predicate: string, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (
        await page.evaluate(
          `(async () => { const f = window.__local; return !!f && await (${predicate}); })()`,
        )
      )
        return;
    } catch (error) {
      if (!String(error).includes("Execution context was destroyed")) throw error;
    }
    await page.waitForTimeout(25);
  }
  throw new Error(
    `Auth fixture did not settle: ${predicate}; UI: ${(await page.locator("body").textContent())?.slice(-1000)}`,
  );
}

const signIn = (page: Page) => signInToHost(page, origin);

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

// A connected socket can still be waiting for the draft profile. Enter then
// inserts a newline. Require the actual enabled Send control before pressing it.
async function pressSend(page: Page) {
  await page
    .getByRole("button", { name: "Send", exact: true, disabled: false })
    .waitFor({ state: "visible", timeout: watchdogMs(15_000) });
  await field(page).press("Enter");
}

/**
 * While armed, holds every readwrite transaction over `records` open after
 * its own requests have succeeded: a request keeps going on each until the
 * test releases them all, or aborts them all. Abort remains armed for
 * later queued writes until explicitly restored: a held autosave must not
 * consume the auth snapshot's injected failure. Counts successful puts.
 */
async function armHold(page: Page, outcome: "release" | "abort") {
  await page.evaluate((outcome) => {
    const w = window as unknown as {
      __hold: { held: number; puts: number; finish: () => void; restore: () => void };
    };
    const put = IDBObjectStore.prototype.put;
    const held: IDBTransaction[] = [];
    let done = false;
    w.__hold = {
      held: 0,
      puts: 0,
      finish: () => {},
      restore: () => {
        IDBObjectStore.prototype.put = put;
      },
    };
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      ...a: Parameters<IDBObjectStore["put"]>
    ) {
      const req = put.apply(this, a);
      const key = a[1];
      if (this.name === "records" && Array.isArray(key) && String(key[1]).startsWith("root:")) {
        if (done && outcome === "abort") {
          this.transaction.abort();
          return req;
        }
        if (!held.includes(this.transaction)) {
          held.push(this.transaction);
          w.__hold.held = held.length;
          // Start at the actual write's success, regardless of how many
          // native fence/planner reads preceded it. Each next read keeps
          // this transaction alive until explicit release or abort.
          req.addEventListener("success", () => {
            const spin = () => {
              if (!done) this.get(key).onsuccess = spin;
            };
            spin();
          });
        }
        req.addEventListener("success", () => {
          w.__hold.puts++;
        });
      }
      return req;
    };
    w.__hold.finish = () => {
      done = true;
      if (outcome === "release") w.__hold.restore();
      else for (const tx of held) tx.abort();
    };
  }, outcome);
}
let cell = 0;
/**
 * A context whose host hello lacks `capabilities.composerFiles` and
 * `attachmentLimits`, as an older host's would (design §9). The client then
 * keeps D52's tab-only staged tracks, whose work-context snapshot these
 * cases prove; on a host with composer files a track is a draft-bound
 * original the host restores (#3155).
 */
async function legacyHostContext(options: BrowserContextOptions): Promise<BrowserContext> {
  const context = await browser!.newContext(options);
  await context.routeWebSocket("ws://127.0.0.1:*/**", (socket) => {
    const host = socket.connectToServer();
    host.onMessage((message) => {
      if (typeof message === "string" && message.includes('"server_hello"')) {
        const frame = JSON.parse(message) as Record<string, unknown> & {
          type: string;
          capabilities?: Record<string, boolean>;
        };
        if (frame.type === "server_hello") {
          const { attachmentLimits: _limits, ...rest } = frame;
          const { composerFiles: _files, ...capabilities } = frame.capabilities ?? {};
          socket.send(JSON.stringify({ ...rest, capabilities }));
          return;
        }
      }
      socket.send(message);
    });
  });
  return context;
}

async function boot(page: Page) {
  // The container has no external network; localhost is reachable. Explicit
  // browser emulation makes its online hint agree with that real host path.
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }),
  );
  await stopHost(host);
  host = await startHost(`ithaca-cell-${++cell}.db`);
  await signIn(page);
  await page.goto(origin);
  await until(page, "f.connected() && f.accountKey() !== null");
  await fixture(page, (f) => f.resume("odysseus-ithaca"));
  await ready(page);
}
async function loginForm(page: Page) {
  await page
    .getByRole("textbox", { name: "Password" })
    .or(page.locator('input[type="password"]'))
    .fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

/** Saves answers for `owner` while the page, opened with `?holdRestore`, still reads its queue. */
async function seedDuringRestore(page: Page, owner: string, count: number) {
  await until(page, "f.restoreHeld()");
  expect(
    await page.evaluate<number>(`__local.seedDuringRestore(${JSON.stringify(owner)},${count})`),
    "the page took up a seeded answer and would send it",
  ).toBe(0);
}

async function expire(page: Page, kind: "401" | "1008" | "revoke") {
  if (kind === "revoke") {
    expect(
      await page.evaluate(async () => (await fetch("/api/auth/logout", { method: "POST" })).status),
    ).toBe(200);
  } else {
    seedServingDb(host!.app.db, (seeding) =>
      seeding.run(
        "UPDATE principals SET expires_at = ? WHERE revoked_at IS NULL AND kind = 'owner'",
        [Date.now() - 1],
      ),
    );
    if (kind === "1008") {
      const ids = host!.app.db.query("SELECT id FROM principals WHERE kind='owner'").all() as {
        id: string;
      }[];
      host!.app.wsHost.revokePrincipals(
        ids.map((r) => r.id),
        1008,
        "Session expired",
      );
    } else await page.evaluate(() => window.dispatchEvent(new Event("online")));
  }
}

for (const kind of ["401", "1008"] as const)
  describe.skipIf(!executablePath)(`warm auth expiry ${kind} (#1018)`, () => {
    test("on a host without composer files: capture ends; snapshot commits before unmount; same account restores all context without navigation", async () => {
      const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
      const page = await context.newPage();
      try {
        await boot(page);
        const key = (await fixture(page, (f) => f.accountKey()))!;
        // Save a row outside the initial eight. Restoration must widen the window.
        await page.getByRole("button", { name: /16 hidden/ }).click();
        await fixture(page, (f) => f.scrollTo(900));
        await field(page).fill(DRAFT);
        await page
          .locator('input[type="file"][accept="image/*"][multiple]')
          .setInputFiles(resolve(scratch!, "shroud.png"));
        await until(page, "f.images().length === 1");
        await page
          .locator('input[type="file"][accept^=".gpx"]')
          .setInputFiles(resolve(scratch!, "ithaca.gpx"));
        await until(page, "f.tracks().length === 1");
        await page.getByRole("button", { name: "Start local recording", exact: true }).click();
        await until(page, "f.recording().then(r => r[0]?.chunkCount > 0)");
        await field(page).focus();
        await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(12, 26));
        await committed(page);
        const before = {
          tracks: await fixture(page, (f) => f.tracks()),
          images: await fixture(page, (f) => f.images()),
          place: (await fixture(page, (f) => f.firstVisible()))!,
        };
        expect(before.images.length).toBe(1);
        expect(before.tracks.length, "uploaded track reference is nonempty").toBe(1);
        expect(before.place, "the fixture measures an actual visible message shell").not.toBeNull();
        await expectReadingPositionSaved(page, before.place, SESSION, "root:odysseus-auth-expiry");
        expect(Number(before.place.anchor)).toBeGreaterThan(0);
        expect(Number(before.place.anchor)).toBeLessThan(16);
        const protectedHtml = await page.evaluate(() => document.documentElement.outerHTML);
        for (const text of ["Winds of Aeolus", "winds were loosed", "shroud.png"])
          expect(protectedHtml, `fixture ${text} is present before expiry`).toContain(text);
        await armHold(page, "release");
        // Change text immediately before expiry, so snapshot has a real write.
        await page.evaluate(() => {
          const el = document.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
          el.setSelectionRange(14, 28);
        });
        await expire(page, kind);
        await until(page, "f.phase() === 'locked' || window.__hold.puts > 0");
        expect(
          await field(page).count(),
          "protected composer stays mounted until snapshot commit",
        ).toBe(1);
        expect(
          await page.evaluate(
            () => (window as unknown as { __hold: { puts: number } }).__hold.puts,
          ),
          "snapshot has real writes awaiting commit",
        ).toBeGreaterThan(0);
        expect(
          await page.locator("[data-reading-column]").count(),
          "transcript stays mounted until snapshot commit",
        ).toBe(1);
        expect(
          await fixture(page, (f) => f.held()),
          "update reload held during capture stop and snapshot",
        ).toBe(true);
        expect(
          (await fixture(page, (f) => f.ended())).length,
          "microphone was opened",
        ).toBeGreaterThan(0);
        expect(
          (await fixture(page, (f) => f.ended())).every(Boolean),
          "all microphone tracks ended before unmount",
        ).toBe(true);
        // An edit while the transaction is pending must join the final snapshot.
        const latest = `${DRAFT}. Odysseus returns to Ithaca.`;
        await field(page).fill(latest);
        await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(16, 30));
        await page.evaluate(() =>
          (window as unknown as { __hold: { finish(): void } }).__hold.finish(),
        );
        await until(page, "f.phase() === 'locked' && f.accountKey() === null");
        if (kind === "1008")
          expect(
            await page.getByText("Your sign-in has expired", { exact: true }).count(),
            "expiry close uses expired copy",
          ).toBe(1);
        else
          expect(
            await page.getByText(/^(Your sign-in has expired|This device was signed out)$/).count(),
            "401 and any concurrent invalidation show neutral reauth copy",
          ).toBe(1);
        expect(await field(page).count(), "protected composer unmounted").toBe(0);
        const html = await page.evaluate(() => document.documentElement.outerHTML);
        for (const text of [DRAFT, "Winds of Aeolus", "winds were loosed", "shroud.png"])
          expect(html, `protected ${text} absent from entire document`).not.toContain(text);
        expect(await fixture(page, (f) => f.text()), "draft payload dropped in memory").toBe("");
        expect(
          await fixture(page, (f) => f.held()),
          "auth holds update reload after all payloads and other holds cleared",
        ).toBe(true);
        const savedThrough = await fixture(page, (f) => f.savedThrough());
        expect(savedThrough, "stopped recording has a committed boundary").toBeGreaterThan(0);
        const seconds = Math.floor(savedThrough! / 1000);
        await page
          .getByText(
            `Recording stopped. Saved up to ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.`,
            { exact: true },
          )
          .waitFor();
        expect(
          await page.evaluate(
            (key) => (window as unknown as { __local: Fixture }).__local.list(key),
            key,
          ),
        ).toEqual({ ok: false, error: "PartitionRefusedError" });
        let navigations = 0;
        const count = () => navigations++;
        page.on("framenavigated", count);
        await page.waitForTimeout(400); // login entrance settled
        await loginForm(page);
        await ready(page);
        await page.waitForTimeout(1800);
        expect(navigations, "same-account sign-in has no navigation").toBe(0);
        expect(await field(page).inputValue(), "edits during snapshot commit restored").toBe(
          latest,
        );
        expect(await fixture(page, (f) => f.images()), "attachments restored").toEqual(
          before.images,
        );
        expect(
          await fixture(page, (f) => f.tracks()),
          "uploaded track references restored",
        ).toEqual(before.tracks);
        expect(
          await field(page).evaluate((el: HTMLTextAreaElement) => [
            el.selectionStart,
            el.selectionEnd,
          ]),
          "selection restored",
        ).toEqual([16, 30]);
        expect(
          await field(page).evaluate((el) => document.activeElement === el),
          "focus restored",
        ).toBe(true);
        const after = (await fixture(page, (f) => f.firstVisible()))!;
        expect(after.anchor, "same scroll anchor").toBe(before.place.anchor);
        expect(
          Math.abs(after.offset - before.place.offset),
          "scroll offset within 1px",
        ).toBeLessThanOrEqual(1);
        const rows = await fixture(page, (f) => f.recording());
        expect(rows).toHaveLength(1);
        expect(rows[0]!.state, "auth outcome interrupted").toBe("interrupted");
        expect(rows[0]!.savedThroughMs, "restored recording keeps stopped boundary").toBe(
          savedThrough!,
        );
        const ends = await fixture(page, (f) => f.chunkEnds());
        expect(ends.length, "recording has durable chunks").toBeGreaterThan(0);
        expect(Math.max(...ends), "boundary equals last committed chunk end").toBe(savedThrough!);
        if (kind === "1008") {
          await field(page).fill("Telemachus asks Nestor about the fleet");
          await expire(page, "1008");
          await until(page, "f.phase() === 'locked' && f.accountKey() === null");
          await page.waitForTimeout(400);
          await loginForm(page);
          await ready(page);
          expect(await field(page).inputValue(), "a second warm restore uses fresh managers").toBe(
            "Telemachus asks Nestor about the fleet",
          );
          expect(navigations, "repeated same-account restore never navigates").toBe(0);
        }
        page.off("framenavigated", count);
      } finally {
        await context.close();
      }
    }, 120_000);
  });

describe.skipIf(!executablePath)("auth boundary failures and revocation (#1018)", () => {
  for (const priorAutosave of [false, true])
    test(`failed snapshot is reported; revocation uses signed-out copy${priorAutosave ? "; prior autosave is held" : ""}`, async () => {
      const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
      const page = await context.newPage();
      try {
        await boot(page);
        await field(page).fill(DRAFT);
        await committed(page);
        await armHold(page, "abort");
        await field(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 5));
        if (priorAutosave) {
          // Explicit ownership control: this native write predates auth revocation.
          await page.waitForFunction(
            () => (window as unknown as { __hold: { puts: number } }).__hold.puts > 0,
          );
          expect(
            await fixture(page, (f) => f.phase()),
            "held autosave precedes auth snapshot",
          ).toBe("active");
        }
        await expire(page, "revoke");
        await page.waitForFunction(
          () => (window as unknown as { __hold: { puts: number } }).__hold.puts > 0,
        );
        expect(await field(page).count(), "still mounted before abort").toBe(1);
        await page.evaluate(() =>
          (window as unknown as { __hold: { finish(): void } }).__hold.finish(),
        );
        await until(page, "f.phase() === 'locked' && f.accountKey() === null");
        await page.evaluate(() =>
          (window as unknown as { __hold: { restore(): void } }).__hold.restore(),
        );
        expect(
          await fixture(page, (f) => f.snapshotFailed()),
          "injected failure belongs to auth snapshot",
        ).toBe(true);
        expect(
          await fixture(page, (f) => f.hasSnapshot()),
          "failed auth snapshot is not restorable",
        ).toBe(false);
        expect(
          await page
            .getByText("Your draft couldn't be saved on this device.", { exact: true })
            .count(),
          "failed snapshot is reported on neutral reauth screen",
        ).toBe(1);
        expect(await field(page).count()).toBe(0);
        expect(await page.getByText("This device was signed out", { exact: true }).count()).toBe(1);
        let navigations = 0;
        page.on("framenavigated", () => navigations++);
        // A broken confirmation read must not prevent the approved cold fallback.
        await page.route("**/api/vpn-check", (route) =>
          navigations ? route.continue() : route.abort("failed"),
        );
        const navigation = page.waitForEvent("framenavigated", { timeout: 5_000 }).then(
          () => true,
          () => false,
        );
        await page.waitForTimeout(400);
        await loginForm(page);
        expect(
          await navigation,
          "failed snapshot reloads even when account confirmation fails",
        ).toBe(true);
        expect(navigations, "same-account sign-in reloads after a failed snapshot").toBeGreaterThan(
          0,
        );
        await page.unroute("**/api/vpn-check");
      } finally {
        try {
          await page.evaluate(() =>
            (window as unknown as { __hold?: { restore(): void } }).__hold?.restore(),
          );
        } finally {
          await context.close();
        }
      }
    }, 120_000);
  test("different account navigates and cannot read or restore prior drafts or audio", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      const key = (await fixture(page, (f) => f.accountKey()))!;
      await field(page).fill(DRAFT);
      await committed(page);
      await page.getByRole("button", { name: "Start local recording", exact: true }).click();
      await until(page, "f.recording().then(r => r[0]?.chunkCount > 0)");
      const rows = await fixture(page, (f) => f.recording());
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await stopHost(host);
      host = await startHost("pylos.db");
      let navigations = 0;
      page.on("framenavigated", () => navigations++);
      await page.waitForTimeout(400);
      await loginForm(page);
      await until(page, "f.connected() && f.accountKey() !== null");
      await page.waitForTimeout(500);
      expect(navigations, "different-account sign-in navigates").toBeGreaterThan(0);
      expect(await fixture(page, (f) => f.accountKey())).not.toBe(key);
      expect(await field(page).inputValue(), "prior draft not restored").toBe("");
      expect(await fixture(page, (f) => f.recording()), "prior audio not listed").toEqual([]);
      await page.locator("[data-locked-recordings]").waitFor();
      expect(await page.locator("[data-locked-recordings]").textContent()).toMatch(
        /^Locked recordings from another account · [0-9.]+ (B|KB|MB)$/,
      );
      expect(
        await page.evaluate(
          (key) => (window as unknown as { __local: Fixture }).__local.list(key),
          key,
        ),
        "prior partition cannot be read",
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(
        await page.evaluate(
          ([key, id]) => (window as unknown as { __local: Fixture }).__local.readAudio(key!, id!),
          [key, rows[0]!.id],
        ),
        "prior audio cannot play",
      ).toEqual({ ok: false, error: "PartitionRefusedError" });
      expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toContain(DRAFT);
    } finally {
      await stopHost(host);
      host = await startHost("ithaca.db");
      await context.close();
    }
  }, 120_000);
});

describe.skipIf(!executablePath)("auth producer and identity races (#1018)", () => {
  test("on a host without composer files, uploaded references in every inactive staged view survive same-account restoration", async () => {
    const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      const inactive: Array<{ id: string; refs: unknown[] }> = [];
      for (let i = 0; i < 2; i++) {
        if (i) {
          await page.evaluate(
            (id) => (window as unknown as { __local: Fixture }).__local.resume(id),
            SESSION,
          );
          await ready(page);
        }
        await page.getByRole("button", { name: "New chat", exact: true }).click();
        await until(page, "f.activeSessionId() === null");
        await page
          .locator('input[type="file"][accept^=".gpx"]')
          .setInputFiles(resolve(scratch!, "ithaca.gpx"));
        await until(page, "f.tracks().length === 1");
        if (!i) {
          const old = await fixture(page, (f) => f.draftId());
          await fixture(page, (f) => f.rotateUnbound());
          expect(
            await fixture(page, (f) => f.draftId()),
            "rotated draft has a distinct identity",
          ).not.toBe(old);
        }
        inactive.push({
          id: await fixture(page, (f) => f.draftId()),
          refs: await fixture(page, (f) => f.tracks()),
        });
      }
      await page.evaluate(
        (id) => (window as unknown as { __local: Fixture }).__local.resume(id),
        SESSION,
      );
      await ready(page);
      await page
        .locator('input[type="file"][accept^=".gpx"]')
        .setInputFiles(resolve(scratch!, "ithaca.gpx"));
      await until(page, "f.tracks().length === 1");
      const active = await fixture(page, (f) => f.tracks());
      expect(inactive[0]!.id).not.toBe(inactive[1]!.id);
      await committed(page);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.waitForTimeout(400);
      await loginForm(page);
      await ready(page);
      expect(await fixture(page, (f) => f.tracks()), "active staged references restored").toEqual(
        active,
      );
      for (const view of inactive) {
        await page.evaluate(
          (id) => (window as unknown as { __local: Fixture }).__local.openUnbound(id),
          view.id,
        );
        expect(
          await fixture(page, (f) => f.tracks()),
          "inactive staged references restored",
        ).toEqual(view.refs);
      }
    } finally {
      await context.close();
    }
  }, 120_000);
  test("on a host without composer files, restored uploaded reference bytes still govern the mixed composer budget", async () => {
    const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      await page
        .locator('input[type="file"][accept^=".gpx"]')
        .setInputFiles(resolve(scratch!, "ithaca.gpx"));
      await until(page, "f.tracks().length === 1");
      // Controlled canonical host metadata at the combined cap; the tiny original
      // is not uploaded again. The real Composer measures these saved references.
      await fixture(page, (f) => f.nearLimitTracks());
      await committed(page);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.waitForTimeout(400);
      await loginForm(page);
      await ready(page);
      expect(await page.locator("[data-track-chip]").count()).toBe(3);
      expect(
        await page.locator("[data-track-chip]").first().getAttribute("aria-label"),
        "restored chip reports retained bytes",
      ).toContain("15.9 MB");
      expect(await fixture(page, (f) => f.images()), "image fixture starts empty").toEqual([]);
      await page
        .locator('input[type="file"][accept^="image/"][multiple]')
        .setInputFiles(resolve(scratch!, "shroud.png"));
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLInputElement>(
            'input[type="file"][accept^="image/"][multiple]',
          )!.value === "",
      );
      expect(
        await fixture(page, (f) => f.images()),
        "restored track bytes refuse a mixed image over the cap",
      ).toEqual([]);
    } finally {
      await context.close();
    }
  }, 120_000);
  test("an image decode finishing after lock cannot recreate account drafts", async () => {
    const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      await field(page).fill(DRAFT);
      await committed(page);
      await page.evaluate(() => {
        const original = window.createImageBitmap;
        let release!: () => void;
        const gate = new Promise<void>((yes) => (release = yes));
        Object.assign(window, { __decode: { started: 0, done: 0, release } });
        const deferredBitmap = async (...args: Parameters<typeof createImageBitmap>) => {
          (window as any).__decode.started++;
          const bitmap = await original(...args);
          await gate;
          (window as any).__decode.done++;
          return bitmap;
        };
        window.createImageBitmap = deferredBitmap as typeof createImageBitmap;
      });
      await page
        .locator('input[type="file"][accept="image/*"][multiple]')
        .setInputFiles(resolve(scratch!, "shroud.png"));
      await page.waitForFunction(() => (window as any).__decode.started === 1);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.evaluate(() => (window as any).__decode.release());
      await page.waitForFunction(() => (window as any).__decode.done === 1);
      await page.waitForTimeout(300);
      expect(
        await fixture(page, (f) => f.allImages()),
        "late image decode cannot repopulate locked drafts",
      ).toEqual([]);
      expect(await fixture(page, (f) => f.text())).toBe("");
      await page.waitForTimeout(400);
      await loginForm(page);
      await ready(page);
      expect(await field(page).inputValue(), "saved text survives the delayed image callback").toBe(
        DRAFT,
      );
      // This host keeps composer files (#3155): the image's original was stored and
      // bound before the lock, so it is the host's draft content and comes back as
      // that original. Its frame, decoded late, never became draft content.
      const back = await fixture(page, (f) => f.images());
      expect(back, "only the stored original, no late frame").toHaveLength(1);
      expect(back[0]).toMatchObject({ mediaType: "image/png", name: "shroud.png" });
      expect(back[0]!.data, "an original by its record, not a frame's base64").toMatch(
        /^[0-9a-f-]{36}:[0-9a-f]{64}:\d+$/,
      );
    } finally {
      await context.close();
    }
  }, 120_000);
  test("on a host without composer files, track-only New chat restores the same unbound composer identity", async () => {
    const context = await legacyHostContext({ viewport: { width: 900, height: 700 } });
    const page = await context.newPage();
    try {
      await boot(page);
      await page.getByRole("button", { name: "New chat", exact: true }).click();
      await until(page, "f.activeSessionId() === null");
      await page
        .locator('input[type="file"][accept^=".gpx"]')
        .setInputFiles(resolve(scratch!, "ithaca.gpx"));
      await until(page, "f.tracks().length === 1");
      const refs = await fixture(page, (f) => f.tracks());
      expect(await field(page).inputValue()).toBe("");
      await committed(page);
      await expire(page, "1008");
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      await page.waitForTimeout(400);
      await loginForm(page);
      await until(page, "f.phase() === 'active' && f.connected()");
      expect(await fixture(page, (f) => f.activeSessionId()), "New chat stays unbound").toBeNull();
      expect(await fixture(page, (f) => f.tracks()), "track-only unbound draft restored").toEqual(
        refs,
      );
      expect(
        await page.getByText("ithaca.gpx", { exact: true }).count(),
        "restored track chip visible",
      ).toBe(1);
    } finally {
      await context.close();
    }
  }, 120_000);
});

describe.skipIf(!executablePath)("auth-expiry snapshot startup (#1324)", () => {
  test("commit measurement waits for native account restoration", async () => {
    const context = await browser!.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    let completion: Promise<void> | undefined;
    let result: "ok" | "error" | undefined;
    try {
      await stopHost(host);
      host = await startHost("ithaca-restoration-measurement.db");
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
            String(lower[1]).includes("odysseus-auth-expiry")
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

test.skipIf(!executablePath)(
  "native HTTP cache revalidates the authorized catalog across origins and account changes",
  async () => {
    // Routing a request with Playwright would turn the browser cache off.
    const shell = () =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }),
      });
    const allowed = shell(),
      denied = shell();
    const catalog = [
      {
        id: SESSION,
        title: "Winds of Aeolus",
        createdAt: 1,
        lastActiveAt: 2,
        totalCostUsd: 0,
        numTurns: 1,
      },
    ];
    const backend = (await import("../../ui-server/tests/helpers/fake-backend.js")).makeFakeBackend(
      { id: "voyage", sessions: catalog },
    );
    const app = await createApp({
      config: testServerConfig(
        { brain, db: resolve(scratch!, "catalog.db") },
        {
          AUTH_MODE: "proxy",
          TRUST_PROXY: "1",
          ALLOWED_ORIGINS: allowed.url.origin,
        },
      ),
      registry: createStaticBackendRegistry([backend], backend.id),
      observability: createRecordingObservability(),
    });
    const { resolveAmbientPrincipal } = await import("../../ui-server/src/db/principals.js");
    const { principalAccount } =
      await import("../../ui-server/src/middleware/account-partition.js");
    seedServingDb(app.db, (db) => {
      const owner = resolveAmbientPrincipal(db, "proxy", "Odysseus", "Odysseus");
      db.run(
        "INSERT INTO sessions(id,title,created_at,last_active_at,backend_id) VALUES (?,'Wind',1,2,'voyage')",
        [SESSION],
      );
      db.run(
        "INSERT INTO chat_session_owners(session_id,principal_id,principal_account,created_at) VALUES (?,?,?,1)",
        [SESSION, owner.id, principalAccount(db, owner.id)],
      );
    });
    const statuses: number[] = [];
    let login = "Odysseus";
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req, server) {
        if (new URL(req.url).pathname === "/")
          return new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
        if (login) req.headers.set("x-forwarded-user", login);
        const res =
          login === "forbidden"
            ? new Response(null, { status: 403 })
            : await app.fetch(req, server);
        if (req.method === "GET") statuses.push(res.status);
        return res;
      },
    });
    try {
      const status = await app.fetch(
        new Request("http://localhost/api/status", {
          headers: { "x-forwarded-user": "Odysseus", "if-none-match": "*" },
        }),
      );
      expect(status.status).toBe(200);
      expect(status.headers.has("etag")).toBe(false);
      expect(((await status.json()) as { uptime: number }).uptime).toBeNumber();
      const client = await Bun.build({
        entrypoints: [resolve(import.meta.dir, "../src/lib/api-client.ts")],
        target: "browser",
      });
      expect(client.success).toBe(true);
      const source = await client.outputs[0]!.text();
      for (const site of [api, allowed, denied]) {
        const page = await browser!.newPage();
        try {
          await page.goto(site.url.origin);
          await page.addScriptTag({
            type: "module",
            content: source + "\nwindow.catalogClient = createBrainApi;",
          });
          await page.waitForFunction("'catalogClient' in window");
          const read = () =>
            page.evaluate(async (base) => {
              const create = (
                window as unknown as {
                  catalogClient: typeof import("../src/lib/api-client").createBrainApi;
                }
              ).catalogClient;
              try {
                const result = await create(
                  () => base,
                  (url, init) => fetch(url, { ...init, credentials: "include" }),
                ).sessions();
                return result.sessions[0]?.title;
              } catch (error) {
                return (error as { status?: number }).status ?? "denied";
              }
            }, api.url.origin + "/api");
          statuses.length = 0;
          login = "Odysseus";
          catalog[0]!.title = "Winds of Aeolus";
          if (site === denied) {
            expect(await read()).toBe("denied");
            continue;
          }
          expect(await read()).toBe("Winds of Aeolus");
          expect(await read()).toBe("Winds of Aeolus");
          catalog[0]!.title = "Sails of Ithaca";
          expect(await read()).toBe("Sails of Ithaca");
          expect(statuses).toEqual([200, 304, 200]);
          login = "Penelope";
          expect(await read()).toBeUndefined();
          expect(statuses.at(-1)).toBe(200);
          login = "";
          expect(await read()).toBe(401);
          if (site === api) {
            login = "forbidden";
            expect(await read()).toBe(403);
          }
        } finally {
          await page.close();
        }
      }
    } finally {
      api.stop(true);
      allowed.stop(true);
      denied.stop(true);
      await app.close();
    }
  },
  120_000,
);

// Hold events on a live Chromium socket. Only the test page sees this shim.
// The host still authenticates, negotiates and emits the real hello.
async function startupPage(name: string) {
  const page = await browser!.newPage({ viewport: { width: 900, height: 700 } });
  await traceWire(page);
  await stopHost(host);
  rewrite = undefined;
  listReads.length = 0;
  host = await startHost(`ithaca-${name}-${++cell}.db`);
  await signIn(page);
  return page;
}

/** Record this page's socket and let a test hold, drop or inject its frames. */
async function traceWire(page: Page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
    const trace = {
      opened: 0,
      closed: 0,
      hellos: 0,
      login: "",
      sent: [] as Record<string, unknown>[],
      hold: new URL(location.href).searchParams.has("hold"),
      pending: [] as (() => void)[],
      drop: () => {},
      inject: (_frame: unknown) => {},
      release: () => {
        trace.hold = false;
        for (const deliver of trace.pending.splice(0)) deliver();
      },
      legacy: false,
      separate: new URL(location.href).searchParams.has("separate"),
      overflow: location.search.includes("overflow"),
      mismatch: location.search.includes("mismatch"),
      foreign: location.search.includes("foreign"),
    };
    Object.assign(window, { __wire: trace });
    window.WebSocket = class extends WebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        const first = trace.opened === 0;
        this.addEventListener("open", () => {
          trace.opened++;
          trace.drop = () => this.close();
          trace.inject = (frame) =>
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
        });
        this.addEventListener("close", () => trace.closed++);
        this.addEventListener("message", (event) => {
          if (!event.isTrusted) return;
          const frame = JSON.parse(event.data);
          if (frame.type === "server_hello") {
            trace.hellos++;
            trace.login = String(frame.principalKey);
          }
          const inject = (data: string) =>
            this.dispatchEvent(new MessageEvent("message", { data }));
          const deliver = () => {
            if (frame.type === "server_hello" && ((first && trace.mismatch) || trace.foreign))
              frame.principalKey = "another-login";
            if (frame.type === "server_hello" && trace.separate)
              delete frame.capabilities.draftSaveAndSend;
            if (frame.type !== "server_hello" || !trace.legacy) inject(JSON.stringify(frame));
            if (frame.type === "server_hello" && first) {
              for (const code of ["ITHACA_ONE", "ITHACA_TWO"])
                inject(JSON.stringify({ type: "error", code, message: "Ithaca" }));
              if (trace.overflow)
                for (let i = 0; i < 130; i++)
                  inject(JSON.stringify({ type: "error", code: "ITHACA_MORE", message: "Ithaca" }));
            } else if (frame.type === "server_hello" && trace.legacy)
              inject(JSON.stringify({ type: "error", code: "ITHACA_LEGACY", message: "Ithaca" }));
          };
          event.stopImmediatePropagation();
          if (trace.hold) trace.pending.push(deliver);
          else deliver();
        });
      }
      override send(data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string") {
          const frame = JSON.parse(data);
          // A hello's requests are run like frames of their own (#6278).
          trace.sent.push(frame, ...(frame.bootstrap?.requests ?? []));
        }
        super.send(data);
      }
    };
  });
}

describe.skipIf(!executablePath)("authenticated parallel startup", () => {
  for (const order of ["hello", "probe"] as const)
    test(`holds the initial ${order} until both identities agree`, async () => {
      const page = await startupPage("order");
      let release!: () => void;
      const barrier = new Promise<void>((r) => {
        release = r;
      });
      let catalog = 0;
      let opening = 0;
      page.on("request", (r) => {
        if (!r.url().includes("/api/sessions?")) return;
        catalog++;
        if (r.headers()["x-brain-startup"]) opening++;
      });
      await page.route("**/api/vpn-check", async (route) => {
        const response = await route.fetch();
        await barrier;
        await route.fulfill({ response });
      });
      await page.goto(order === "probe" ? origin + "/?hold" : origin);
      try {
        await until(page, "window.__wire.hellos===1", 2500);
        expect(catalog).toBe(1);
        expect(await page.locator("#fixture-record").count()).toBe(0);
        expect(
          await page.evaluate<unknown>(
            "[__local.opens(),__local.accountKey(),__local.listed(),__local.observed(),__wire.sent]",
          ),
        ).toEqual([0, null, 0, [], []]);
        release();
        await until(page, "f.vpn()==='connected'");
        if (order === "probe") await page.evaluate<unknown>("__wire.release()");
        await until(page, "f.connected() && f.listed()===1 && f.observed().length>=2");
        expect(
          await page.evaluate<unknown>("[__wire.opened,__local.opens(),__local.observed()]"),
        ).toEqual([1, 1, ["ITHACA_ONE", "ITHACA_TWO"]]);
        expect(opening, "ONE_OPENING_READ").toBe(1);
        // A chat listed before the hello may be deleted by the time deletions
        // are announced here, so one more read checks every chat shown (#3231).
        if (order === "probe") expect(catalog, "ONE_CHECK_AFTER_THE_HELLO").toBe(2);
        else expect(catalog).toBeLessThanOrEqual(2);
      } finally {
        release();
        await page.close();
      }
    });

  test("local window retains forty, reveals thirty-two and keeps its anchor without another resume", async () => {
    const page = await startupPage("window");
    try {
      await page.goto(origin);
      await until(page, "f.connected()");
      await fixture(page, (f) => f.resume("odysseus-ithaca"));
      await until(page, "f.messages()===40");
      const button = page.getByRole("button", { name: /32 hidden/ });
      expect(await button.count()).toBe(1);
      const rows = page.locator("[data-reading-column] [data-arrival-key]");
      expect(await rows.count()).toBe(8);
      await button.scrollIntoViewIfNeeded();
      const last = rows.last(),
        key = await last.getAttribute("data-arrival-key");
      const top = await last.evaluate((e) => e.getBoundingClientRect().top);
      await button.click();
      await until(page, "!document.body.textContent.includes('32 hidden')");
      expect(await rows.count()).toBe(40);
      expect(await last.getAttribute("data-arrival-key")).toBe(key);
      expect(
        Math.abs((await last.evaluate((e) => e.getBoundingClientRect().top)) - top),
      ).toBeLessThan(3);
      expect(
        await page.evaluate<unknown>("__wire.sent.filter(m=>m.type==='session_resume').length"),
      ).toBe(1);
    } finally {
      await page.close();
    }
  });

  for (const legacy of [false, true])
    test(`Send and re-ask wait for a ${legacy ? "legacy frame" : "capable hello"} on reconnect`, async () => {
      const page = await startupPage("first-frame");
      try {
        await page.goto(origin);
        await until(page, "f.connected() && f.observed().length===2");
        const field = page.locator("textarea[data-composer]");
        await field.fill(DRAFT);
        await page.evaluate<unknown>(`__wire.hold=true;__wire.legacy=${legacy};__wire.drop()`);
        await until(page, "f.opens()===2 && window.__wire.pending.length>0");
        const send = page.locator('[role="button"][aria-label^="Send"]');
        expect(await send.getAttribute("aria-disabled")).toBe("true");
        expect(await page.getByText(/waiting for the host to be ready/).count()).toBe(1);
        await send.evaluate((e) => (e as HTMLElement).click());
        await page.evaluate<unknown>("__local.reask()");
        expect(await field.inputValue()).toBe(DRAFT);
        expect(
          await page.evaluate<unknown>(
            "__wire.sent.filter(m=>m.type==='chat_message'||m.type==='draft_save_and_send')",
          ),
        ).toEqual([]);
        await page.evaluate<unknown>("__wire.release()");
        await pressSend(page);
        await until(
          page,
          "window.__wire.sent.some(m=>m.type==='chat_message'||m.type==='draft_save_and_send')",
        );
        const sent = await page.evaluate<ClientMessage>(
          "__wire.sent.find(m=>m.type==='chat_message'||m.type==='draft_save_and_send')",
        );
        // A host with drafts gets the message with its save (#6281), an older one the message alone.
        expect(sent.type).toBe(legacy ? "chat_message" : "draft_save_and_send");
        const message =
          sent.type === "draft_save_and_send" ? sent.message : (sent as ClientChatMessage);
        expect(message.text).toBe(DRAFT);
        expect(!!message.requestId).toBe(!legacy);
        expect(message.draftRef).toBeUndefined();
      } finally {
        await page.close();
      }
    });
});

// The opening read is never repeated as one, and its loss costs one retry. A
// hello that finds that retry on its way asks for one more list, because the
// retry can predate the socket on which deletions are announced (#3231).
function expectOneRetry(opening: number, all: number) {
  expect(opening, "ONE_OPENING_READ").toBe(1);
  expect(all, "THE_LOST_READ_IS_RETRIED").toBeGreaterThanOrEqual(2);
  expect(all, "AT_MOST_ONE_LIST_AFTER_THE_HELLO").toBeLessThanOrEqual(3);
}

describe.skipIf(!executablePath)("provisional startup isolation", () => {
  for (const reason of [
    "401",
    "403",
    "unreachable",
    "offline",
    "lock",
    "signingOut",
    "dispose",
    "switchAccount",
    "missing",
    "mismatch",
    "overflow",
    "catalogue",
  ] as const)
    test(`drops unverified boot work on ${reason}`, async () => {
      const page = await startupPage("reject");
      const barrier = Promise.withResolvers<void>();
      let catalog = 0;
      let opening = 0;
      await page.route("**/api/sessions?**", async (route) => {
        catalog++;
        if (route.request().headers()["x-brain-startup"]) opening++;
        if (reason !== "catalogue" || catalog > 1) return route.continue();
        const response = await route.fetch();
        await route.fulfill({
          response,
          headers: { ...response.headers(), "x-brain-principal": "another-login" },
          json: { sessions: [{ id: "ithaca", title: "Unverified catalogue" }] },
        });
      });
      await page.route("**/api/vpn-check", async (route) => {
        const response = await route.fetch();
        await barrier.promise;
        if (reason === "unreachable") return route.abort();
        if (reason === "401" || reason === "403") return route.fulfill({ status: Number(reason) });
        if (reason === "missing") return route.fulfill({ response, json: { vpn: true } });
        await route.fulfill({ response });
      });
      try {
        await page.goto(origin + "/?" + reason);
        await until(page, "window.__wire.hellos===1", 3000);
        const disturbed = ["offline", "lock", "signingOut", "dispose", "switchAccount"].includes(
          reason,
        );
        if (disturbed) {
          await page.evaluate<unknown>(
            reason === "offline"
              ? 'window.dispatchEvent(new Event("offline"))'
              : `__local.${reason}()`,
          );
          await until(page, "window.__wire.closed===1");
        }
        barrier.resolve();
        if (["missing", "mismatch", "overflow", "catalogue"].includes(reason)) {
          await until(page, "f.connected() && f.listed()===1");
          expect(await page.locator("body").innerText()).not.toContain("Unverified catalogue");
          expect(await page.evaluate<unknown>("__wire.opened")).toBe(
            reason === "catalogue" ? 1 : 2,
          );
          expect(await page.evaluate<unknown>("__local.observed()")).toEqual(
            reason === "catalogue" ? ["ITHACA_ONE", "ITHACA_TWO"] : [],
          );
          expectOneRetry(opening, catalog);
          if (reason === "missing") expect(await fixture(page, (f) => f.accountKey())).toBeNull();
        } else {
          if (reason === "401") await until(page, "f.vpn()==='unauthorized'");
          if (reason === "403") await page.getByText("VPN Required").waitFor();
          if (reason === "unreachable" || reason === "offline")
            await page.getByText("Unable to reach server").waitFor();
          await until(page, "window.__wire.closed===1");
          // Past both the fast retry and the first ordinary retry.
          await page.waitForTimeout(1200);
          expect(await page.locator("#fixture-record").count()).toBe(0);
          expect(
            await page.evaluate<unknown>(
              "[__wire.opened,__local.opens(),__local.listed(),__local.observed(),__wire.sent]",
            ),
          ).toEqual([1, 0, 0, [], []]);
          if (reason === "switchAccount")
            expect(await fixture(page, (f) => f.accountKey())).toBe("other-ithaca");
        }
      } finally {
        barrier.resolve();
        await page.close();
      }
    });

  test("a held snapshot cannot dispatch on the replacement before hello", async () => {
    const page = await startupPage("held");
    const release = Promise.withResolvers<void>();
    let held = false;
    await page.route("**/api/drafts/*", async (route) => {
      const req = route.request();
      if (req.method() !== "PUT" || !req.postData()?.includes("snapshotId"))
        return route.continue();
      const response = await route.fetch();
      held = true;
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      // Only a host without the combined command saves separately (#6281).
      await page.goto(origin + "/?separate");
      await until(page, "f.connected() && f.observed().length===2");
      const field = page.locator("textarea[data-composer]");
      await field.fill(DRAFT);
      await pressSend(page);
      await untilHost(() => held, "the host to answer the draft snapshot PUT", 15_000);
      await page.evaluate<unknown>("__wire.hold=true;__wire.drop()");
      await until(page, "f.opens()===2 && window.__wire.pending.length>0");
      release.resolve();
      await until(page, "f.acknowledged()");
      expect(
        await page.evaluate<unknown>(
          "__wire.sent.filter(m=>m.type==='chat_message'||m.type==='draft_save_and_send')",
        ),
      ).toEqual([]);
      await page.evaluate<unknown>("__wire.release()");
      await until(page, "window.__wire.sent.some(m=>m.type==='chat_message')");
      expect(
        await page.evaluate<unknown>(
          "__wire.sent.filter(m=>m.type==='chat_message'&&m.draftRef&&m.requestId).length",
        ),
      ).toBe(1);
    } finally {
      release.resolve();
      await page.close();
    }
  });
});

describe.skipIf(!executablePath)("startup authority across recovery", () => {
  test("a provisional 1008 supersedes an earlier successful probe", async () => {
    const page = await startupPage("revoked");
    const probe = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/vpn-check", async (route) => {
      const response = await route.fetch();
      probe.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      await page.goto(origin);
      await probe.promise;
      await until(page, "window.__wire.hellos===1");
      const ids = host!.app.db.query("SELECT id FROM principals WHERE kind='owner'").all() as {
        id: string;
      }[];
      host!.app.wsHost.revokePrincipals(
        ids.map(({ id }) => id),
        1008,
        "Principal revoked",
      );
      await until(page, "window.__wire.closed===1");
      release.resolve();
      await until(page, "f.vpn()!=='checking'");
      expect(
        await page.evaluate<unknown>(
          "[__local.vpn(),__local.lastClose(),__local.revoked(),__local.accountKey(),__local.opens(),__local.observed()]",
        ),
      ).toEqual(["unauthorized", 1008, true, null, 0, []]);
      expect(await page.locator("#fixture-record").count()).toBe(0);
    } finally {
      release.resolve();
      await page.close();
    }
  });

  test("a 1008 after the probe locks the account before a held greeting can replay", async () => {
    const page = await startupPage("late-revocation");
    try {
      await page.goto(origin + "/?hold");
      await until(page, "f.vpn()==='connected' && window.__wire.pending.length>0");
      const ids = host!.app.db.query("SELECT id FROM principals WHERE kind='owner'").all() as {
        id: string;
      }[];
      host!.app.wsHost.revokePrincipals(
        ids.map(({ id }) => id),
        1008,
        "Principal revoked",
      );
      await until(page, "window.__wire.closed===1 && f.phase()==='locked'");
      await page.evaluate<unknown>("__wire.release()");
      expect(
        await page.evaluate<unknown>(
          "[__local.lastClose(),__local.revoked(),__local.opens(),__local.observed(),__wire.opened,__wire.sent]",
        ),
      ).toEqual([1008, true, 0, [], 1, []]);
    } finally {
      await page.close();
    }
  });

  for (const reason of ["mismatch", "overflow", "close", "timeout"])
    test(`claimed catalogue recovers after provisional ${reason}`, async () => {
      const page = await startupPage("claimed");
      const release = Promise.withResolvers<void>();
      let reads = 0;
      let opening = 0;
      await page.route("**/api/sessions?**", async (route) => {
        if (route.request().headers()["x-brain-startup"]) opening++;
        if (++reads === 1) await release.promise;
        if (!page.isClosed()) await route.continue().catch(() => {});
      });
      try {
        await page.goto(origin + "/?hold&" + reason);
        await until(
          page,
          "f.vpn()==='connected' && window.__wire.pending.length>0 && document.querySelector('#fixture-record')",
        );
        if (reason === "close") await page.evaluate<unknown>("__wire.drop()");
        if (reason !== "timeout") await page.evaluate<unknown>("__wire.release()");
        else {
          await until(page, "window.__wire.closed===1");
          await page.evaluate<unknown>("__wire.release()");
        }
        await until(page, "f.connected() && (f.listed() || f.warning())");
        expect(await page.evaluate<unknown>("[__local.titles(),__local.warning()]")).toEqual([
          ["Winds of Aeolus"],
          null,
        ]);
        expectOneRetry(opening, reads);
      } finally {
        release.resolve();
        await page.close();
      }
    });

  for (const channel of ["catalogue", "replacement", "reconnect"])
    test(`an unverified ${channel} cannot populate the original login`, async () => {
      const page = await startupPage("foreign");
      let reads = 0;
      if (channel === "catalogue")
        await page.route("**/api/sessions?**", async (route) => {
          const response = await route.fetch();
          reads++;
          await route.fulfill({
            response,
            headers: { ...response.headers(), "x-brain-principal": "another-login" },
            json: { sessions: [{ id: "ithaca", title: "Other login" }] },
          });
        });
      try {
        await page.goto(origin + (channel === "replacement" ? "/?mismatch&foreign" : ""));
        if (channel === "reconnect") {
          await until(page, "f.connected() && f.listed()===1");
          await page.evaluate<unknown>("__wire.foreign=true; __wire.sent=[]; __wire.drop()");
        }
        await until(
          page,
          channel === "catalogue"
            ? "f.listed()>0 || f.phase()==='locked'"
            : "f.phase()==='locked' || (window.__wire.hellos===2 && f.connected())",
        );
        expect(await page.evaluate<unknown>("__local.titles()")).not.toContain("Other login");
        expect(await page.evaluate<unknown>("__local.phase()")).toBe("locked");
        if (channel === "catalogue") expect(reads).toBe(2);
        else
          expect(
            await page.evaluate<unknown>(
              "__wire.sent.filter(m=>m.type==='session_resume'||m.type==='chat_message'||m.type==='draft_save_and_send')",
            ),
          ).toEqual([]);
      } finally {
        await page.close();
      }
    });

  for (const change of ["same", "other", "cancel"] as const)
    test(`coalesced catalogue refresh retains the verified login, ${change}`, async () => {
      const page = await startupPage("coalesced");
      const release = Promise.withResolvers<void>();
      const captured = Promise.withResolvers<void>();
      let reads = 0;
      await page.route("**/api/sessions?**", async (route) => {
        const first = ++reads === 1;
        const response = await route.fetch();
        if (first) {
          captured.resolve();
          await release.promise;
        }
        await route
          .fulfill({
            response,
            json: { sessions: first ? [] : [{ id: "ithaca", title: "Refreshed" }] },
          })
          .catch(() => {});
      });
      try {
        await page.goto(origin);
        await captured.promise;
        await until(page, "f.connected() && f.listLoading()");
        await page.evaluate<unknown>("window.followUp = __local.refresh(); void 0");
        if (change === "other") await signIn(page);
        if (change === "cancel") await page.evaluate<unknown>("__local.dispose()");
        release.resolve();
        await page.evaluate<unknown>("window.followUp");
        expect(await page.evaluate<unknown>("__local.titles()")).toEqual(
          change === "same" ? ["Refreshed"] : [],
        );
        if (change === "other") {
          await until(page, "f.phase()==='locked'");
        }
        expect(reads).toBe(change === "cancel" ? 1 : 2);
      } finally {
        release.resolve();
        await page.close();
      }
    });

  test("expired foreign answers release storage only after the new login is admitted", async () => {
    const page = await startupPage("expired");
    const release = Promise.withResolvers<void>();
    try {
      await page.goto(origin);
      await until(page, "f.connected() && f.listed()===1");
      await page.evaluate<unknown>("__local.seedReply(true)");
      await signIn(page);
      await page.route("**/api/vpn-check", async (route) => {
        const response = await route.fetch();
        await release.promise;
        await route.fulfill({ response });
      });
      await page.reload();
      await until(page, "window.__wire.hellos===1");
      expect(await page.evaluate<unknown>("__local.savedReplies()")).toBe(16);
      release.resolve();
      await until(page, "f.connected() && f.listed()===1");
      await page.evaluate<unknown>("__local.settleReplies()");
      expect(await page.evaluate<unknown>("__local.savedReplies()")).toBe(0);
      expect(
        await page.evaluate<unknown>(
          "[__local.deliveries(),__local.heldReplies(),__wire.sent.filter(m=>m.type==='ask_answer_status')]",
        ),
      ).toEqual([[], 0, []]);
    } finally {
      release.resolve();
      await page.close();
    }
  });

  // #910: a login change clears the old login's queue, also for one account.
  for (const offline of [false, true])
    test(`16 unexpired answers of the previous login make room for the new one ${offline ? "offline" : "online"}`, async () => {
      const page = await startupPage("previous");
      try {
        await page.goto(`${origin}/?holdRestore`);
        await until(page, "f.connected() && f.listed()===1");
        const before = await page.evaluate<string>("__wire.login");
        const account = await fixture(page, (f) => f.accountKey());
        await seedDuringRestore(page, before, 16);
        await signIn(page);
        await page.reload();
        await until(page, "f.connected() && f.listed()===1");
        const now = await page.evaluate<string>("__wire.login");
        expect(now).not.toBe(before);
        expect(await fixture(page, (f) => f.accountKey())).toBe(account);
        if (offline) {
          await stopHost(host);
          host = undefined;
          await until(page, "!f.connected()");
        }
        expect(await page.evaluate<unknown>("__local.submitOwn('own-request')")).toEqual([
          "admitted",
          null,
        ]);
        expect(await page.evaluate<unknown>("__local.deliveries()")).toEqual(["own-request"]);
        const owners = await page.evaluate<string[]>("__local.savedOwners()");
        expect(owners).not.toContain(before);
        if (offline) expect(owners).toEqual([now]);
        expect(
          await page.evaluate<string>("JSON.stringify(__wire.sent)"),
          "nothing of the previous login left the device",
        ).not.toContain(before);
      } finally {
        await page.close();
      }
    });

  for (const next of ["reconnects", "fails to sign out"] as const)
    test(`a tab left on the previous login cannot delete the new login's answers when it ${next}`, async () => {
      await (await startupPage("stale-tab")).close();
      const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
      const [old, fresh] = [await context.newPage(), await context.newPage()];
      const owners = (page: Page) => page.evaluate<string[]>("__local.savedOwners()");
      try {
        await traceWire(old);
        await traceWire(fresh);
        await signIn(old);
        await old.goto(`${origin}/?holdRestore`);
        await until(old, "f.connected() && f.listed()===1");
        const before = await old.evaluate<string>("__wire.login");
        await seedDuringRestore(old, before, 16);

        await signIn(fresh);
        await fresh.goto(origin);
        await until(fresh, "f.connected() && f.listed()===1");
        const now = await fresh.evaluate<string>("__wire.login");
        expect(now).not.toBe(before);
        await until(fresh, "f.savedOwners().then(o => o.length===0)");
        await fresh.evaluate<unknown>(`__local.seedFresh(${JSON.stringify(now)},15)`);

        // The old tab's own socket is still up under its own login.
        expect(await old.evaluate<unknown>("[__local.phase(),__local.connected()]")).toEqual([
          "active",
          true,
        ]);
        expect(await old.evaluate<unknown>("__local.submitOwn('old-request')")).toEqual([
          "admitted",
          null,
        ]);
        expect((await owners(old)).filter((key) => key === now)).toHaveLength(15);

        if (next === "reconnects") {
          // Its next socket carries the new cookie. The page locks and clears nothing.
          await old.evaluate<unknown>("__wire.drop()");
          await until(old, "f.phase()==='locked'");
        } else {
          // The host never ended the login that the cookie now names.
          await old.route("**/api/auth/logout", (route) => route.abort());
          await Promise.all([
            old.waitForNavigation({ timeout: 20_000 }),
            old.evaluate<unknown>("void __local.signOut()"),
          ]);
        }
        expect((await owners(fresh)).filter((key) => key === now)).toHaveLength(15);

        if (next === "fails to sign out") {
          // Clearing the account's local work locks its other tabs, as before.
          await until(fresh, "f.phase()==='locked'");
          return;
        }
        expect(await fresh.evaluate<unknown>("__local.submitOwn('new-request')")).toEqual([
          "admitted",
          null,
        ]);
        expect(await owners(fresh)).not.toContain(before);
      } finally {
        await context.close();
      }
    }, 60_000);

  for (const socket of ["open", "down"] as const)
    test(`a failed sign-out in an old tab keeps a newer login's answers after another tab revoked its device, socket ${socket}`, async () => {
      const name = `revoked-${socket}`;
      await (await startupPage(name)).close();
      const db = `ithaca-${name}-${cell}.db`;
      const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
      const [old, fresh] = [await context.newPage(), await context.newPage()];
      const login = (page: Page) => page.evaluate<string>("__wire.login");
      try {
        await traceWire(old);
        await traceWire(fresh);
        await signIn(old);
        await old.goto(origin);
        await until(old, "f.connected() && f.listed()===1");
        const first = await login(old);

        // Another tab signs in, revokes its own device in Settings and signs in again.
        await signIn(fresh);
        await fresh.goto(`${origin}/?devices`);
        await until(fresh, "f.connected()");
        const second = await login(fresh);
        fresh.on("dialog", (dialog) => void dialog.accept());
        await fresh
          .getByRole("button", { name: /^Revoke / })
          .first()
          .waitFor();
        if (socket === "down") {
          // Only the socket is lost, as behind a proxy that refuses the upgrade.
          // The page then clears the answers and says so to the other tabs. With
          // its socket up the host's 1008 locks it first.
          await fresh.evaluate<unknown>(
            "window.WebSocket = class extends EventTarget { constructor(){super();} close(){} send(){} }; __wire.drop()",
          );
          await until(fresh, "!f.connected()");
        }
        await fresh
          .getByRole("button", { name: /^Revoke / })
          .first()
          .click();
        await fresh.locator('input[type="password"]').waitFor();
        await loginForm(fresh);
        await until(fresh, "f.connected()");
        const third = await login(fresh);
        expect(new Set([first, second, third]).size).toBe(3);

        // The host goes down. The new login's answer waits on the device.
        await stopHost(host);
        host = undefined;
        await until(fresh, "!f.connected()");
        await until(old, "!f.connected()");
        expect(await fresh.evaluate<unknown>("__local.submitOwn('own-request')")).toEqual([
          "admitted",
          null,
        ]);
        expect(await fresh.evaluate<unknown>("__local.savedOwners()")).toEqual([third]);
        expect(await old.evaluate<unknown>("__local.phase()"), "still in use").toBe("active");
        // Its login is over, so an answer kept under it could never be sent.
        expect(await old.evaluate<unknown>("__local.submitOwn('old-request')")).toEqual([
          "refused",
          "notSaved",
        ]);
        expect(await fresh.evaluate<unknown>("__local.savedOwners()")).toEqual([third]);
        const reload = old.waitForEvent("framenavigated", { timeout: 20_000 }).catch(() => null);
        await old.evaluate<unknown>("void __local.signOut()");
        await reload;
        expect(await fresh.evaluate<unknown>("__local.savedOwners()")).toEqual([third]);

        // The saved answer still belongs to a valid login, and goes out with it.
        host = await startHost(db);
        await fresh.goto(origin);
        await until(fresh, "f.connected()");
        expect(await login(fresh)).toBe(third);
        await until(fresh, "__wire.sent.some(m => m.requestId==='own-request')");
      } finally {
        await context.close();
      }
    }, 60_000);

  // The page check verifies this tab's login, but no socket ever opens for it.
  for (const ending of [
    "a sign-out that gets no answer",
    "a sign-out refused with 401 after the page locked",
    "revoking its own device",
  ] as const)
    for (const newer of [true, false])
      test(`${ending} in a tab with no socket ${newer ? "keeps a newer login's answers" : "clears its own login's answers from another tab"}`, async () => {
        await (await startupPage("no-socket")).close();
        const context = await browser!.newContext({ viewport: { width: 900, height: 700 } });
        const [old, fresh] = [await context.newPage(), await context.newPage()];
        try {
          await traceWire(old);
          await traceWire(fresh);
          // As behind a proxy that refuses the upgrade.
          await old.addInitScript(() => {
            window.WebSocket = class extends EventTarget {
              close() {}
              send() {}
            } as unknown as typeof WebSocket;
          });
          await signIn(old);
          await old.goto(`${origin}/?devices`);
          await until(old, "f.phase()==='active' && f.listed()===1 && f.accountKey()!==null");
          const revoke = old.getByRole("button", { name: /^Revoke / }).first();
          await revoke.waitFor();

          if (newer) await signIn(fresh);
          await fresh.goto(`${origin}/?holdRestore`);
          await until(fresh, "f.connected() && f.listed()===1");
          const now = await fresh.evaluate<string>("__wire.login");
          await seedDuringRestore(fresh, now, 2);
          expect(await old.evaluate<unknown>("[__wire.hellos,__local.connected()]")).toEqual([
            0,
            false,
          ]);

          // The host goes down, so it takes no saved answer. Each outcome is given below.
          await stopHost(host);
          host = undefined;
          await until(fresh, "!f.connected()");
          expect(await fresh.evaluate<unknown>("__local.savedOwners()")).toEqual([now, now]);

          const reload = old.waitForEvent("framenavigated", { timeout: 20_000 });
          if (ending === "revoking its own device") {
            await old.route("**/api/auth/principals/*", (route) =>
              route.fulfill({ json: { ok: true } }),
            );
            old.on("dialog", (dialog) => void dialog.accept());
            await revoke.click();
          } else {
            await old.route("**/api/auth/logout", async (route) => {
              if (ending !== "a sign-out refused with 401 after the page locked")
                return route.abort();
              // Another request learns first that the login is over, and locks the page.
              await old.route("**/api/auth/principals", (list) =>
                list.fulfill({ status: 401, json: { error: "unauthorized" } }),
              );
              await old.evaluate<unknown>("void __local.listDevices()");
              await until(old, "f.phase()!=='active'");
              await route.fulfill({ status: 401, json: { error: "unauthorized" } });
            });
            await old.evaluate<unknown>("void __local.signOut()");
          }
          await reload;
          expect(await fresh.evaluate<unknown>("__local.savedOwners()")).toEqual(
            newer ? [now, now] : [],
          );
        } finally {
          await context.close();
        }
      }, 60_000);

  for (const channel of ["pagination", "replacement", "reconnect"] as const)
    test(`a new login cookie during ${channel} cannot inherit the first account context`, async () => {
      const page = await startupPage("cookie");
      const release = Promise.withResolvers<void>();
      let reads = 0;
      if (channel === "pagination")
        await page.route("**/api/sessions?**", async (route) => {
          const first = ++reads === 1;
          const response = await route.fetch();
          if (first) await release.promise;
          await route.fulfill({
            response,
            json: first
              ? { sessions: [], retainedAfter: "ithaca" }
              : { sessions: [], retainedConversations: [{ id: "ithaca", created_at: 1 }] },
          });
        });
      const login = () =>
        page.evaluate(async () => {
          const response = await fetch("/api/vpn-check", { headers: { "X-Brain-Startup": "1" } });
          return response.headers.get("X-Brain-Principal");
        });
      try {
        const before = await login();
        await page.goto(origin + (channel === "replacement" ? "/?hold&mismatch" : ""));
        await until(
          page,
          channel === "replacement"
            ? "f.vpn()==='connected' && window.__wire.pending.length>0"
            : "f.connected() && window.__wire.hellos===1",
        );
        await signIn(page);
        expect(before).toBeTruthy();
        expect((await login()) !== before).toBe(true);
        await page.evaluate<unknown>("__wire.sent=[]");
        if (channel === "pagination") release.resolve();
        else
          await page.evaluate<unknown>(
            channel === "replacement" ? "__wire.release()" : "__wire.drop()",
          );
        await until(
          page,
          "f.phase()==='locked' || f.listed()>0 && " +
            (channel === "pagination" ? "true" : "window.__wire.hellos===2 && f.connected()"),
        );
        expect(await page.evaluate<unknown>("__local.phase()")).toBe("locked");
        expect(await page.evaluate<unknown>("__local.titles()")).toEqual([]);
        expect(
          await page.evaluate<unknown>(
            "__wire.sent.filter(m=>m.type==='session_resume'||m.type==='chat_message'||m.type==='draft_save_and_send')",
          ),
        ).toEqual([]);
        if (channel === "pagination") expect(reads).toBe(2);
      } finally {
        release.resolve();
        await page.close();
      }
    });

  test("startup works without Promise.withResolvers and disposes every socket", async () => {
    const page = await startupPage("compat");
    await page.addInitScript(() =>
      Object.defineProperty(Promise, "withResolvers", { value: undefined }),
    );
    try {
      await page.goto(origin);
      await until(page, "f.connected() && f.listed()===1");
      await page.evaluate<unknown>("__local.dispose()");
      await until(page, "window.__wire.closed>=1");
      expect(await page.evaluate<unknown>("[__wire.opened,__wire.closed]")).toEqual([1, 1]);
    } finally {
      await page.close();
    }
  });

  for (const login of ["same", "other", "denied"])
    test(`persisted answers wait for the authenticated login, ${login}`, async () => {
      const page = await startupPage("queue");
      const gate = Promise.withResolvers<void>();
      try {
        await page.goto(origin);
        await until(page, "f.connected() && f.listed()===1");
        await page.evaluate<unknown>("__local.seedReply()");
        if (login === "other") await signIn(page);
        await page.route("**/api/vpn-check", async (route) => {
          const response = await route.fetch();
          await gate.promise;
          if (login === "denied") await route.fulfill({ status: 401 });
          else await route.fulfill({ response });
        });
        await page.reload();
        await until(page, "window.__wire.hellos===1");
        const saved = await page.evaluate<unknown>(
          "[__local.heldReplies(),__local.deliveries(),__local.accountKey()]",
        );
        expect(saved).toEqual([0, [], null]);
        expect(
          await page.evaluate(async () =>
            (await navigator.locks.query()).held?.some((lock) =>
              lock.name?.endsWith(":voyage-submission"),
            ),
          ),
        ).toBe(false);
        gate.resolve();
        if (login === "same") {
          await until(page, "f.connected()");
          await until(
            page,
            "window.__wire.sent.some(m=>m.type==='ask_answer_status'&&m.submissionId==='voyage-submission')",
          );
        } else {
          await until(
            page,
            login === "denied" ? "f.vpn()==='unauthorized'" : "f.connected() && f.listed()===1",
          );
          if (login === "other") await page.evaluate<unknown>("__local.settleReplies()");
          expect(
            await page.evaluate<unknown>(
              "[__local.heldReplies(),__local.deliveries(),__wire.sent.filter(m=>m.type==='ask_answer_status')]",
            ),
          ).toEqual([0, [], []]);
        }
      } finally {
        gate.resolve();
        await page.close();
      }
    });
});

/** Replace an answer's body, dropping what described the old one. */
function altered(
  res: Response,
  body: BodyInit | null,
  headers: Record<string, string | null> = {},
) {
  const next = new Headers(res.headers);
  for (const name of ["content-length", "content-encoding", "etag"]) next.delete(name);
  for (const [name, value] of Object.entries(headers))
    if (value === null) next.delete(name);
    else next.set(name, value);
  // The page may revalidate a list it holds. A 304 carries no body, so the
  // browser would show its stored list in place of this one.
  return new Response(body, { status: res.status === 304 ? 200 : res.status, headers: next });
}
const TRUNCATED = '{"vpn":true,"accountKey":"tru';
const stalled = () =>
  new ReadableStream({
    start: (controller) => controller.enqueue(new TextEncoder().encode(TRUNCATED)),
  });

describe.skipIf(!executablePath)("inconclusive login evidence", () => {
  for (const [failure, body, headers] of [
    ["a truncated body", () => TRUNCATED, {}],
    ["a body that stalls past the deadline", stalled, {}],
    ["another service's page", () => "<!doctype html>", { "x-brain-principal": null }],
  ] as const)
    test(`a poll answered with ${failure} neither ends nor confirms the login`, async () => {
      const page = await startupPage("unreadable");
      try {
        await page.goto(origin);
        await until(page, "f.connected() && f.listed()===1");
        const key = await fixture(page, (f) => f.accountKey());
        expect(key).toBeTruthy();
        let polls = 0;
        const poll = async (change: typeof rewrite, answers: number) => {
          polls = 0;
          rewrite = (path, res) => {
            if (path !== "/api/vpn-check") return res;
            polls++;
            return change ? change(path, res) : res;
          };
          await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
          // The next poll starts only after the page has applied this one.
          while (polls < answers && (await fixture(page, (f) => f.phase())) === "active") {
            await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
            await page.waitForTimeout(25);
          }
        };
        const state = () =>
          page.evaluate<unknown>("[__local.phase(),__local.vpn(),__local.accountKey()]");
        await poll((_, res) => altered(res, body(), headers), 2);
        expect(await state()).toEqual(["active", "connected", key]);
        // Each stalled answer costs the full deadline; the others prove the rest.
        if (body === stalled) return;
        // A host that was unreachable stays so until an answer can be read.
        await poll(() => new Response(null, { status: 503 }), 2);
        await until(page, "f.vpn()==='unreachable'");
        await poll((_, res) => altered(res, body(), headers), 2);
        expect(await state()).toEqual(["active", "unreachable", key]);
        rewrite = undefined;
        await until(page, "f.vpn()==='connected'");
        expect(await state()).toEqual(["active", "connected", key]);
      } finally {
        await page.close();
      }
    }, 60_000);

  // Automatic polls stop while a page is hidden or offline (#2572). Neither the
  // startup probe nor the proof of a verified login may be lost to that.
  test("a page that opens hidden starts once, and one probe proves its login on return", async () => {
    const page = await startupPage("hidden");
    const show = (state: "hidden" | "visible") =>
      page.evaluate<unknown>(`(() => {
        window.__visibility = ${JSON.stringify(state)};
        document.dispatchEvent(new Event("visibilitychange"));
      })()`);
    try {
      await page.addInitScript(() => {
        Object.assign(window, { __visibility: "hidden" });
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          get: () => (window as unknown as { __visibility: string }).__visibility,
        });
      });
      const probes: (string | null)[] = [];
      let change: ((res: Response) => Response) | undefined;
      rewrite = (path, res) => {
        if (path !== "/api/vpn-check") return res;
        probes.push(res.headers.get("x-brain-principal"));
        return change ? change(res) : res;
      };
      await page.goto(origin);
      await until(page, "f.connected() && f.listed()===1");
      const state = () =>
        page.evaluate<unknown>("[__local.phase(),__local.vpn(),__local.accountKey()]");
      const key = await fixture(page, (f) => f.accountKey());
      expect(key).toBeTruthy();
      expect(await page.evaluate<unknown>("__wire.opened")).toBe(1);
      expect(probes).toEqual([expect.any(String)]);

      await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
      // Past the tighter cadence of a page without a connection.
      await page.waitForTimeout(3_500);
      expect(probes).toHaveLength(1);

      change = (res) => altered(res, TRUNCATED);
      await show("visible");
      for (let i = 0; i < 200 && probes.length < 2; i++) await page.waitForTimeout(25);
      await page.waitForTimeout(250);
      expect(probes).toEqual([probes[0]!, probes[0]!]);
      expect(await state()).toEqual(["active", "connected", key]);

      await show("hidden");
      change = (res) => altered(res, TRUNCATED, { "x-brain-principal": "another-login" });
      await show("visible");
      await until(page, "f.phase()==='locked'");
    } finally {
      await page.close();
    }
  });

  // An open socket keeps checks going while the browser reports offline
  // (#6701). What those checks may conclude about the login does not change.
  test("an offline page with an open socket keeps its login until a check can be read", async () => {
    const page = await startupPage("offline-socket");
    try {
      await page.goto(origin);
      await until(page, "f.connected() && f.listed()===1");
      const key = await fixture(page, (f) => f.accountKey());
      expect(key).toBeTruthy();
      const state = () =>
        page.evaluate<unknown>("[__local.phase(),__local.vpn(),__local.accountKey()]");
      let polls = 0;
      let change = (res: Response) => res;
      rewrite = (path, res) => {
        if (path !== "/api/vpn-check") return res;
        polls++;
        return change(res);
      };
      const nextPolls = async (count: number) => {
        const end = polls + count;
        for (let i = 0; i < 400 && polls < end; i++) await page.waitForTimeout(25);
        expect(polls).toBeGreaterThanOrEqual(end);
      };
      const loseHost = async () => {
        change = () => new Response(null, { status: 503 });
        await online(true);
        await until(page, "f.vpn()==='unreachable'");
        await online(false);
      };
      const online = (value: boolean) =>
        page.evaluate<unknown>(`(() => {
          Object.defineProperty(navigator, "onLine", { configurable: true, get: () => ${value} });
          window.dispatchEvent(new Event(${JSON.stringify(value ? "online" : "offline")}));
        })()`);
      await loseHost();

      change = (res) => altered(res, TRUNCATED);
      await nextPolls(2);
      expect(await state()).toEqual(["active", "unreachable", key]);

      // The socket is replaced, and the first readable answer settles it.
      change = (res) => res;
      const before = polls;
      await page.evaluate<unknown>("__wire.drop()");
      await until(page, "f.vpn()==='connected' && f.connected()");
      expect(await page.evaluate<unknown>("__wire.opened")).toBe(2);
      expect(polls).toBeGreaterThan(before);
      expect(await state()).toEqual(["active", "connected", key]);
      const settled = polls;
      await page.waitForTimeout(3_500);
      expect(polls, "a settled connection is not checked offline").toBe(settled);

      await loseHost();
      change = (res) => altered(res, TRUNCATED, { "x-brain-principal": "another-login" });
      await until(page, "f.phase()==='locked'");
    } finally {
      await page.close();
    }
  }, 60_000);

  // A long outage leaves no check pending, so only the returning socket can
  // start one. A verified login's socket opens before it is connected.
  test("an offline page checks once when its host returns after a long outage", async () => {
    const page = await startupPage("long-outage");
    // The same database, so the page's login survives the restart.
    const db = `ithaca-long-outage-${cell}.db`;
    try {
      await page.goto(origin);
      await until(page, "f.connected() && f.listed()===1");
      const key = await fixture(page, (f) => f.accountKey());
      expect(key).toBeTruthy();
      const probes: number[] = [];
      page.on("request", (request) => {
        if (request.url().endsWith("/api/vpn-check")) probes.push(Date.now());
      });
      await page.evaluate<unknown>(`(() => {
        Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
        window.dispatchEvent(new Event("offline"));
      })()`);
      const opens = await page.evaluate<number>("__local.opens()");

      await stopHost(host);
      host = undefined;
      await until(page, "f.vpn()==='unreachable'", 30_000);
      // Past the offline cadence of 3 s: no check is due.
      await page.waitForTimeout(3_500);
      const before = probes.length;
      const state = () =>
        page.evaluate<unknown>("[__local.phase(),__local.vpn(),__local.accountKey()]");
      expect(await state()).toEqual(["active", "unreachable", key]);

      host = await startHost(db);
      await until(page, "f.connected()", 45_000);
      await until(page, "f.vpn()==='connected'");
      expect(await state()).toEqual(["active", "connected", key]);
      expect(await page.evaluate<number>("__local.opens()")).toBe(opens + 1);
      await page.waitForTimeout(3_500);
      expect(probes.length - before, "one check settles it").toBe(1);
      expect(await page.evaluate<unknown>("navigator.onLine")).toBe(false);
    } finally {
      host ??= await startHost(db);
      await page.close();
    }
  }, 120_000);

  for (const [evidence, change] of [
    [
      "another login on a truncated body",
      (res: Response) => altered(res, TRUNCATED, { "x-brain-principal": "another-login" }),
    ],
    [
      "a complete answer without the login",
      (res: Response) => {
        res.headers.delete("x-brain-principal");
        return res;
      },
    ],
    ["a complete answer without the account", (res: Response) => altered(res, '{"vpn":true}')],
  ] as const)
    test(`a poll answered with ${evidence} locks the login`, async () => {
      const page = await startupPage("changed");
      try {
        await page.goto(origin);
        await until(page, "f.connected() && f.listed()===1");
        rewrite = (path, res) => (path === "/api/vpn-check" ? change(res) : res);
        await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
        await until(page, "f.phase()==='locked'");
        expect(await page.evaluate<unknown>("__local.titles()")).toEqual([]);
      } finally {
        await page.close();
      }
    });

  for (const [evidence, change, phase] of [
    [
      "another service's page",
      (res: Response) => altered(res, "<!doctype html>", { "x-brain-principal": null }),
      "active",
    ],
    [
      "another service's JSON",
      (res: Response) => altered(res, '{"status":"calm seas"}', { "x-brain-principal": null }),
      "active",
    ],
    ["a truncated list", (res: Response) => altered(res, '{"sessions":[{"id"'), "active"],
    [
      "another login on a truncated list",
      (res: Response) => altered(res, '{"sess', { "x-brain-principal": "another-login" }),
      "locked",
    ],
    [
      "a complete list without the login",
      (res: Response) => altered(res, '{"sessions":[]}', { "x-brain-principal": null }),
      "locked",
    ],
  ] as const)
    test(`a session refresh answered with ${evidence} leaves the login ${phase}`, async () => {
      const page = await startupPage("list");
      try {
        await page.goto(origin);
        await until(page, "f.connected() && f.listed()===1 && !f.listLoading()");
        rewrite = (path, res) => (path === "/api/sessions" ? change(res) : res);
        await page.evaluate<unknown>("__local.refresh()");
        if (phase === "locked") await until(page, "f.phase()==='locked'");
        else {
          expect(
            await page.evaluate<unknown>("[__local.phase(),__local.titles(),__local.warning()]"),
          ).toEqual(["active", ["Winds of Aeolus"], "Could not refresh sessions. Please retry."]);
          rewrite = undefined;
          await page.evaluate<unknown>("__local.refresh()");
          expect(await page.evaluate<unknown>("__local.warning()")).toBeNull();
        }
      } finally {
        await page.close();
      }
    });

  test("an answer submitted offline without a known login is shown as not saved", async () => {
    const page = await startupPage("anonymous");
    try {
      await page.goto(origin);
      await until(page, "f.connected() && f.listed()===1");
      // The replacement host sends no hello, so it names no login.
      await page.evaluate<unknown>("__wire.legacy=true;__wire.drop()");
      await until(page, "f.connected() && f.observed().includes('ITHACA_LEGACY')");
      await page.evaluate<unknown>(`__local.resume(${JSON.stringify(SESSION)})`);
      await until(page, "f.messages()>0");
      await page.evaluate<unknown>(
        `__wire.inject(${JSON.stringify({
          type: "ask_user_request",
          sessionId: SESSION,
          turnId: "sail",
          requestId: "harbour",
          questions: [
            {
              question: "Which harbour first?",
              header: "Harbour",
              multiSelect: false,
              options: [
                { label: "Ithaca", description: "Home" },
                { label: "Scheria", description: "Rest" },
              ],
            },
          ],
        })})`,
      );
      const option = page.getByText("Ithaca", { exact: true });
      await option.waitFor();
      await page.evaluate<unknown>("__wire.hold=true;__wire.drop()");
      await until(page, "!f.connected()");
      await option.click();
      await page.getByText("Submit", { exact: true }).click();
      await page.locator('[data-answer-delivery="notSaved"]').waitFor({ timeout: 5_000 });
      expect(await page.getByRole("button", { name: "Try again" }).count()).toBe(1);
      // Nothing is kept for a login nobody has named, and nothing is sent.
      expect(await page.evaluate<unknown>("__local.savedReplies()")).toBe(0);
      expect(await page.evaluate<unknown>("__local.heldReplies()")).toBe(0);
      expect(
        await page.evaluate<unknown>("__wire.sent.filter(m=>m.type.startsWith('ask_'))"),
      ).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe.skipIf(!executablePath)("session list revalidation in the mounted app", () => {
  // No page.route here: routing a request turns the browser's cache off.
  // The first hello asks for the list once more (#3231): for the chats already
  // shown, or again because the opening read may be older than the hello.
  for (const first of ["list", "hello"] as const)
    test(`refreshes reuse the unchanged list, see a changed one, and never cross a login, ${first} first`, async () => {
      const page = await startupPage("revalidate");
      let release = () => {};
      try {
        if (first === "hello") {
          const held = new Promise<void>((resolve) => (release = resolve));
          rewrite = async (path, res) => {
            if (path === "/api/sessions") await held;
            return res;
          };
        }
        await page.goto(first === "list" ? origin + "/?hold" : origin);
        if (first === "list") {
          await until(page, "f.listed()===1 && !f.listLoading() && window.__wire.pending.length>0");
          expect(
            listReads.map((r) => r.startup),
            "ONLY_THE_OPENING_READ",
          ).toEqual([true]);
          await page.evaluate<unknown>("__wire.release()");
        } else {
          await until(page, "f.connected() && f.observed().includes('ITHACA_TWO')");
          expect(await page.evaluate<unknown>("__local.listed()")).toBe(0);
          release();
          rewrite = undefined;
        }
        const later = () => listReads.filter((r) => !r.startup);
        const answers = () => later().map((r) => r.status);
        await until(page, "f.connected() && f.listed()===1 && !f.listLoading() && !f.checking()");
        // Startup stays outside the cache.
        expect(listReads.length).toBeGreaterThan(0);
        expect(
          listReads.filter((r) => r.startup).every((r) => r.cache === "private, no-store"),
        ).toBe(true);
        expect(answers(), "ONE_LIST_AFTER_THE_HELLO").toEqual([200]);
        const refresh = async () => {
          await page.evaluate<unknown>("__local.refresh()");
          return page.evaluate<unknown>("[__local.titles(),__local.warning(),__local.phase()]");
        };
        const current = (title: string) => [[title], null, "active"];
        expect(await refresh()).toEqual(current("Winds of Aeolus"));
        expect(await refresh()).toEqual(current("Winds of Aeolus"));
        expect(await refresh()).toEqual(current("Winds of Aeolus"));
        sessionTitle = "Sails of Ithaca";
        expect(await refresh()).toEqual(current("Sails of Ithaca"));
        expect(await refresh()).toEqual(current("Sails of Ithaca"));
        expect(answers()).toEqual([200, 304, 304, 304, 200, 304]);
        expect(new Set(later().map((r) => r.cache))).toEqual(new Set(["private, no-cache"]));
        // Each read proves the login, and offers the validator of the one before it.
        expect(later().every((r) => r.login)).toBe(true);
        expect(later().map((r) => r.condition)).toEqual([
          null,
          ...later()
            .slice(0, -1)
            .map((r) => r.validator),
        ]);
        // The same owner signs in again: same bytes, another login. The stored
        // list still names the first one. The host must not confirm it, or the
        // browser would reuse that name when the answer's own marker is lost.
        listReads.length = 0;
        await signIn(page);
        rewrite = (path, res) => {
          if (path === "/api/sessions") res.headers.delete("x-brain-principal");
          return res;
        };
        await page.evaluate<unknown>("__local.refresh()");
        await until(page, "f.phase()==='locked'");
        expect(listReads.map((r) => r.status)).toEqual([200]);
        expect(await page.evaluate<unknown>("__local.titles()")).toEqual([]);
      } finally {
        release();
        sessionTitle = "Winds of Aeolus";
        await page.close();
      }
    });

  for (const status of [401, 403, 503])
    test(`a stored list is not shown for a ${status}`, async () => {
      const page = await startupPage("denied");
      try {
        await page.goto(origin);
        await until(page, "f.connected() && f.listed()===1 && !f.listLoading()");
        await page.evaluate<unknown>("__local.refresh()");
        sessionTitle = "Sails of Ithaca";
        await page.evaluate<unknown>("__local.refresh()");
        rewrite = (path, res) => (path === "/api/sessions" ? new Response(null, { status }) : res);
        await page.evaluate<unknown>("__local.refresh()");
        if (status === 401) {
          await until(page, "f.phase()==='locked'");
          expect(await page.evaluate<unknown>("__local.titles()")).toEqual([]);
        } else {
          expect(await page.evaluate<unknown>("[__local.titles(),__local.warning()]")).toEqual([
            ["Sails of Ithaca"],
            "Could not refresh sessions. Please retry.",
          ]);
        }
      } finally {
        sessionTitle = "Winds of Aeolus";
        await page.close();
      }
    });
});

// A failed probe is about the network path. The socket and the login it was
// admitted for can both still be good.
describe.skipIf(!executablePath)(
  "session list while the probe fails and the socket stays up",
  () => {
    const vpn = { 503: "unreachable", 403: "forbidden" } as const;
    const opened = async (status: 503 | 403) => {
      const page = await startupPage("probe");
      await page.goto(origin);
      await until(page, "f.connected() && f.listed()===1 && !f.listLoading()");
      return {
        page,
        failProbe: async (sessions?: typeof rewrite, answer: keyof typeof vpn = status) => {
          rewrite = (path, res) =>
            path === "/api/vpn-check"
              ? new Response(null, { status: answer })
              : sessions
                ? sessions(path, res)
                : res;
          await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
          await until(page, `f.vpn()===${JSON.stringify(vpn[answer])}`);
        },
        /** Drop the socket and keep every replacement from opening. */
        cutSocket: async () => {
          await page.evaluate<unknown>(`(() => {
            const Native = window.WebSocket;
            window.WebSocket = class extends Native { constructor() { super("ws://127.0.0.1:1/ws"); } };
            __wire.drop();
          })()`);
          await until(page, "!f.connected()");
        },
      };
    };
    const list = "[__local.titles(),__local.warning(),__local.phase(),__local.connected()]";

    for (const status of [503, 403] as const) {
      test(`a turn that ends after a ${status} probe refreshes the list, and recovery keeps the login`, async () => {
        const { page, failProbe } = await opened(status);
        try {
          const key = await fixture(page, (f) => f.accountKey());
          const opens = await page.evaluate<unknown>("__local.opens()");
          await fixture(page, (f) => f.resume("odysseus-ithaca"));
          await until(page, `f.messages()===${transcript.length}`);
          await failProbe();
          listReads.length = 0;
          sessionTitle = "Sails of Ithaca";
          await field(page).fill("Sail on");
          await pressSend(page);
          await until(
            page,
            `f.phase()!=='active' || (f.messages()>${transcript.length} && !f.streaming() && !f.listLoading() && (f.warning() || f.titles()[0]==='Sails of Ithaca'))`,
          );
          expect(await page.evaluate<unknown>(list)).toEqual([
            ["Sails of Ithaca"],
            null,
            "active",
            true,
          ]);
          expect(await fixture(page, (f) => f.vpn())).toBe(vpn[status]);
          // Every read still has to prove the login.
          expect(listReads.length).toBeGreaterThan(0);
          expect(listReads.every((r) => r.login && !r.startup)).toBe(true);

          rewrite = undefined;
          sessionTitle = "Shores of Scheria";
          await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
          await until(page, "f.vpn()==='connected'");
          await page.evaluate<unknown>("__local.refresh()");
          expect(await page.evaluate<unknown>(list)).toEqual([
            ["Shores of Scheria"],
            null,
            "active",
            true,
          ]);
          expect(await fixture(page, (f) => f.accountKey())).toBe(key);
          expect(await page.evaluate<unknown>("__local.opens()")).toBe(opens);
        } finally {
          sessionTitle = "Winds of Aeolus";
          await page.close();
        }
      });

      test(`a refresh already waiting when a ${status} probe arrives still lands`, async () => {
        const { page, failProbe } = await opened(status);
        const held = Promise.withResolvers<void>();
        try {
          sessionTitle = "Sails of Ithaca";
          let waiting = 0;
          const hold = async (path: string, res: Response) => {
            if (path !== "/api/sessions") return res;
            waiting++;
            await held.promise;
            return res;
          };
          rewrite = hold;
          await page.evaluate<unknown>("void (window.__refresh=__local.refresh())");
          while (!waiting) await page.waitForTimeout(25);
          await failProbe(hold);
          held.resolve();
          await page.evaluate<unknown>("window.__refresh");
          expect(await page.evaluate<unknown>(list)).toEqual([
            ["Sails of Ithaca"],
            null,
            "active",
            true,
          ]);
        } finally {
          held.resolve();
          sessionTitle = "Winds of Aeolus";
          await page.close();
        }
      });

      test(`another account named after a ${status} probe locks before the next frame is read`, async () => {
        const { page, failProbe } = await opened(status);
        try {
          await failProbe();
          // One task: a changed account also reloads the page straight after.
          // Wait for that reload: Chromium can hang on a close that meets it.
          const [evaluated] = await Promise.all([
            page.evaluate<unknown>(`(() => {
          __local.switchAccount();
          __wire.inject({ type: "error", code: "ITHACA_LATE", message: "Ithaca" });
          return [__local.phase(), __local.observed()];
        })()`),
            page.waitForEvent("load", { timeout: 15_000 }),
          ]);
          const [phase, observed] = evaluated as [string, string[]];
          expect(observed).not.toContain("ITHACA_LATE");
          expect(phase).not.toBe("active");
        } finally {
          await page.close();
        }
      });

      for (const [change, act] of [
        ["another login's cookie", signIn],
        [
          "a revoked cookie",
          (page: Page) =>
            page.evaluate<unknown>("fetch('/api/auth/logout',{method:'POST'}).then(r=>r.status)"),
        ],
      ] as const)
        test(`a refresh after a ${status} probe locks on ${change}`, async () => {
          const { page, failProbe } = await opened(status);
          try {
            await failProbe();
            sessionTitle = "Sails of Ithaca";
            await act(page);
            await page.evaluate<unknown>("__local.refresh()");
            await until(page, "f.phase()==='locked'");
            expect(await page.evaluate<unknown>("__local.titles()")).toEqual([]);
          } finally {
            sessionTitle = "Winds of Aeolus";
            await page.close();
          }
        });
    }

    // The refusal clears the page's account. What follows must not turn that
    // into the end of the login, nor hide the evidence that does end it.
    for (const sequence of [
      [403, 503],
      [503, 403],
      [403, 503, 403],
    ] as const) {
      const failed = async () => {
        const it = await opened(sequence[0]);
        for (const status of sequence) await it.failProbe(undefined, status);
        return it;
      };
      const named = sequence.join(" then ");
      test(`${named} keeps the list, the socket and the login`, async () => {
        const { page } = await failed();
        try {
          sessionTitle = "Sails of Ithaca";
          await page.evaluate<unknown>("__local.refresh()");
          await page.evaluate<unknown>(
            "__wire.inject({ type: 'error', code: 'ITHACA_LATE', message: 'Ithaca' })",
          );
          expect(await page.evaluate<unknown>(`[...${list},__local.observed().at(-1)]`)).toEqual([
            ["Sails of Ithaca"],
            null,
            "active",
            true,
            "ITHACA_LATE",
          ]);
          rewrite = undefined;
          await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
          await until(page, "f.vpn()==='connected'");
          expect(await fixture(page, (f) => f.accountKey())).not.toBeNull();
          expect(await page.evaluate<unknown>("[__local.phase(),__local.opens()]")).toEqual([
            "active",
            1,
          ]);
        } finally {
          sessionTitle = "Winds of Aeolus";
          await page.close();
        }
      });
      test(`${named} still locks when a refresh names another login`, async () => {
        const { page } = await failed();
        try {
          sessionTitle = "Sails of Ithaca";
          await signIn(page);
          await page.evaluate<unknown>("__local.refresh()");
          await until(page, "f.phase()==='locked'");
          expect(await page.evaluate<unknown>("__local.titles()")).toEqual([]);
        } finally {
          sessionTitle = "Winds of Aeolus";
          await page.close();
        }
      });
      test(`${named} still signs out on request`, async () => {
        const { page } = await failed();
        try {
          rewrite = undefined;
          await Promise.all([
            page.waitForNavigation(),
            page.evaluate<unknown>("void __local.signOut()"),
          ]);
          await until(page, "f.vpn()==='unauthorized'");
          expect(
            await page.evaluate<unknown>("[__local.accountKey(),__local.listed(),__local.opens()]"),
          ).toEqual([null, 0, 0]);
        } finally {
          await page.close();
        }
      });
      // With the socket down too, no store names the login any more. The page
      // still shows its work, so it is not a page that never signed in.
      for (const evidence of ["a probe for another login", "a list for another login", "a 401"])
        test(`${named}, then a lost socket, locks on ${evidence} and saves the draft`, async () => {
          const { page, cutSocket } = await failed();
          try {
            await cutSocket();
            await field(page).fill("Bound for Pylos");
            if (evidence === "a 401")
              await page.evaluate<unknown>(
                "fetch('/api/auth/logout',{method:'POST'}).then(r=>r.status)",
              );
            else await signIn(page);
            if (evidence === "a list for another login")
              await page.evaluate<unknown>("__local.refresh()");
            else {
              rewrite = undefined;
              await page.evaluate<unknown>("window.dispatchEvent(new Event('online'))");
            }
            await until(page, "f.phase()==='locked'");
            expect(
              await page.evaluate<unknown>(
                "[__local.titles(),__local.snapshotFailed(),__local.hasSnapshot()]",
              ),
            ).toEqual([[], false, true]);
            // The same account signs in again and gets its draft back.
            rewrite = undefined;
            await loginForm(page);
            await until(page, "f.phase()==='active'");
            await field(page).waitFor();
            expect(await field(page).inputValue()).toBe("Bound for Pylos");
          } finally {
            await page.close();
          }
        });
    }
  },
);

// A Send is one command (#6281), so the login can end on either side of it.
describe.skipIf(!executablePath)("a login that ends around a send (#6269)", () => {
  const text = "Telemachus asks which ship to take";
  /** A phone whose socket passes `relay`, which sees each command before the host does. */
  async function phone(relay: {
    up(frame: ClientMessage, pass: () => void): void;
    down(frame: ServerMessage): boolean;
    /** Whether a socket may open. The phone's requests get through without one. */
    online?(): boolean;
  }) {
    const context = await browser!.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    let cut = () => {};
    await context.routeWebSocket("ws://127.0.0.1:*/**", (socket) => {
      if (relay.online?.() === false) return void socket.close();
      const server = socket.connectToServer();
      cut = () => {
        void socket.close();
        void server.close();
      };
      socket.onMessage((raw) =>
        relay.up(JSON.parse(String(raw)) as ClientMessage, () => server.send(raw)),
      );
      server.onMessage((raw) => {
        if (relay.down(JSON.parse(String(raw)) as ServerMessage)) socket.send(raw);
      });
    });
    const page = await context.newPage();
    await boot(page);
    turns.length = 0;
    return { context, page, cut: () => cut() };
  }
  const end = () => {
    seedServingDb(host!.app.db, (seeding) =>
      seeding.run("UPDATE principals SET revoked_at = ? WHERE kind = 'owner'", [Date.now()]),
    );
    const ids = host!.app.db.query("SELECT id FROM principals WHERE kind='owner'").all() as {
      id: string;
    }[];
    host!.app.wsHost.revokePrincipals(
      ids.map(({ id }) => id),
      1008,
      "Principal revoked",
    );
  };

  /** Enter does nothing while the chat is checked or Send is not available yet. */
  async function sendText(page: Page, words: string) {
    await until(page, "!f.checking()");
    await field(page).fill(words);
    await pressSend(page);
  }
  /** A chat this host started, so that it takes the next message too. */
  async function started(page: Page) {
    await page.evaluate("__local.newChat()");
    await sendText(page, "Mentor rigs the ship");
    await until(
      page,
      "f.activeSessionId() === 'odysseus-new' && !f.streaming() && f.sends().every(([, state]) => state === 'accepted')",
    );
    await untilTurns(1);
  }
  async function untilTurns(count: number) {
    await untilHost(
      () => turns.length >= count,
      () => turns,
      watchdogMs(30_000),
    );
    expect(turns).toHaveLength(count);
  }
  const savedDrafts = () =>
    JSON.stringify(host!.app.db.query("SELECT * FROM session_drafts").all()).includes(text);

  test("before it: the host saves nothing and starts nothing, and the next message goes through", async () => {
    let armed = false;
    let commands = 0;
    const { context, page } = await phone({
      up(frame, pass) {
        // The command reaches a host that has just ended the login.
        if (armed && frame.type === "draft_save_and_send" && ++commands === 1) end();
        pass();
      },
      down: () => true,
    });
    try {
      await started(page);
      armed = true;
      await sendText(page, text);
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      expect(commands).toBe(1);
      expect(turns).toHaveLength(1);
      expect(savedDrafts()).toBe(false);
      expect(await page.locator("body").textContent()).not.toContain(text);
      await page.waitForTimeout(400); // login entrance settled
      await loginForm(page);
      await until(page, "f.phase() === 'active' && f.connected()");
      await field(page).waitFor();
      // Signing in sends nothing by itself: the next turn is the next message's.
      // The text does not come back, because no device record keeps a message on
      // its way (#6776).
      await sendText(page, "Eumaeus keeps the gate");
      await untilTurns(2);
      expect(turns).toEqual(["Mentor rigs the ship", "Eumaeus keeps the gate"]);
    } finally {
      await context.close();
    }
  }, 120_000);

  /**
   * A draft of another chat, older than the message's own. The page takes the
   * host's drafts in newest first, so once it has this one it has them all.
   */
  const LAST_LISTED = "mentor-oars";
  function saveLastListed() {
    const owner = host!.app.db
      .query("SELECT id FROM principals WHERE kind = 'owner' AND revoked_at IS NULL")
      .get() as { id: string };
    seedServingDb(host!.app.db, (seeding) => {
      const row = seeding
        .query("SELECT revision FROM session_drafts WHERE draft_id = ?")
        .get(LAST_LISTED) as { revision: number } | null;
      const revision = row?.revision ?? 0;
      createDraftStore(seeding).save(owner.id, LAST_LISTED, {
        ifMatch: revision,
        idempotencyKey: `${LAST_LISTED}-${revision}`,
        sessionId: "mentor-chat",
        text: "Count the oars",
        attachmentIds: [],
      });
    });
  }

  /** The page signs in once its login has ended, reads the host's drafts, and has nothing left to send or ask about. */
  async function asksNothingAfterSignIn(page: Page, hear: () => void) {
    // Both reads the new login starts with come back late: the one that says
    // whether the open chat still exists (#3231), and the host's drafts (#6830).
    const late = {
      "/api/sessions": Promise.withResolvers<void>(),
      "/api/drafts": Promise.withResolvers<void>(),
    };
    const held = new Set<string>();
    const answered = new Set<string>();
    try {
      await until(page, "f.phase() === 'locked' && f.accountKey() === null");
      expect(await page.locator("body").textContent()).not.toContain(text);
      hear();
      rewrite = async (path, res) => {
        if (path !== "/api/sessions" && path !== "/api/drafts") return res;
        held.add(path);
        await late[path].promise;
        answered.add(path);
        return res;
      };
      await page.waitForTimeout(400); // login entrance settled
      await loginForm(page);
      // The chat's cover has a "Check again" of its own, about the chat and no message.
      const buttons = page.getByRole("button", { name: /^(Check|Send again)/ });
      await until(page, "f.phase() === 'active' && f.connected() && f.checking()");
      await page.getByText("Checking whether this chat is still available…").waitFor();
      expect(await buttons.allTextContents(), "ASKS_ABOUT_THE_CHAT").toEqual(["Check again"]);
      await untilHost(() => held.has("/api/sessions"), "the chat's check to be held", 15_000);
      expect([...answered], "BOTH_ANSWERS_ARE_STILL_LATE").toEqual([]);
      expect(await page.evaluate<boolean>("__local.checking()"), "STILL_CHECKING").toBe(true);
      late["/api/sessions"].resolve();
      // The chat's check does not wait for the drafts.
      await until(page, "f.connected() && !f.checking()");
      await field(page).waitFor();
      await untilHost(() => held.has("/api/drafts"), "the host's drafts to be held", 15_000);
      expect([...answered], "ONLY_THE_CHAT_CHECK_IS_ANSWERED").toEqual(["/api/sessions"]);
      const { revision } = host!.app.db
        .query("SELECT revision FROM session_drafts WHERE draft_id = ?")
        .get(LAST_LISTED) as { revision: number };
      expect(
        await page.evaluate<number>(`__local.hostRevision("${LAST_LISTED}")`),
        "THE_DRAFTS_ARE_STILL_LATE",
      ).toBeLessThan(revision);
      late["/api/drafts"].resolve();
      await until(page, `f.hostRevision("${LAST_LISTED}") === ${revision}`);
      // The host says the message was accepted, so nothing is left to send or to ask about.
      await until(page, "f.connected() && f.sends().every(([, state]) => state === 'accepted')");
      expect(await field(page).inputValue()).toBe("");
      expect(await buttons.count(), "NOTHING_LEFT_TO_ASK").toBe(0);
      expect(savedDrafts()).toBe(false);
    } finally {
      rewrite = undefined;
      for (const { resolve } of Object.values(late)) resolve();
    }
  }

  /** Where the login ends after the host has started the turn of its message. */
  const orders = ["", "before the agent names the chat", "before the acceptance is written"];
  for (const queued of [false, true])
    for (const order of queued ? orders.slice(0, 2) : orders)
      test(`after it, with every answer lost${queued ? ", the message queued first" : ""}${order && `, ${order}`}: the page finds its message accepted and never sends it again`, async () => {
        let armed = false;
        let deaf = false;
        const earlier = "Eurycleia lights the lamp";
        const before = ["Mentor rigs the ship", ...(queued ? [earlier] : [])];
        const releases = new Map<string, () => void>();
        const { context, page } = await phone({
          up(frame, pass) {
            if (armed && frame.type === "draft_save_and_send") deaf = true;
            pass();
          },
          down: () => !deaf,
        });
        const drafts = host!.app.wsHost.drafts!;
        const accept = drafts.accept;
        const other = writableTestConnection(host!.app.db);
        try {
          await started(page);
          saveLastListed();
          pause = (prompt, before) => {
            const held =
              before === "answer" ? prompt === earlier : prompt === text && order === orders[1];
            if (!held) return;
            const gate = Promise.withResolvers<void>();
            releases.set(prompt, gate.resolve);
            return gate.promise;
          };
          if (queued) {
            await sendText(page, earlier);
            await untilTurns(2);
            // The page hands over one message at a time: the next leaves once this one is accepted.
            await until(page, "f.sends().every(([, state]) => state === 'accepted')");
            await untilHost(() => releases.has(earlier), "the earlier turn to wait", 15_000);
          }
          let accepted = 0;
          drafts.accept = (input) => {
            accepted++;
            // The write lock is taken before the acceptance is submitted: the revocation commits first.
            if (order === orders[2]) other.exec("BEGIN IMMEDIATE");
            return accept(input);
          };
          armed = true;
          if (queued) {
            await field(page).fill(text);
            // A running turn has Stop in Send's place; Enter queues the message.
            await page.getByRole("button", { name: "Stop generating" }).waitFor();
            await field(page).press("Enter");
            await untilHost(() => accepted === 1, "the host to queue the message", 15_000);
            releases.get(earlier)!();
          } else await sendText(page, text);
          await untilTurns(before.length + 1);
          if (order === orders[2]) {
            expect(savedDrafts()).toBe(true);
            other.run("UPDATE principals SET revoked_at = ? WHERE kind = 'owner'", [Date.now()]);
            other.exec("COMMIT");
          }
          end();
          releases.get(text)?.();
          await asksNothingAfterSignIn(page, () => {
            deaf = false;
            drafts.accept = accept;
          });
          // A turn after it: one started by signing in would precede it.
          await sendText(page, "Eumaeus keeps the gate");
          await untilTurns(before.length + 2);
          expect(turns).toEqual([...before, text, "Eumaeus keeps the gate"]);
        } finally {
          pause = undefined;
          drafts.accept = accept;
          other.close();
          for (const release of releases.values()) release();
          await context.close();
        }
      }, 120_000);

  // The connection goes before the save that adds two uploaded files to their
  // messages, so both are handed over in one save later and leave one by one. The second goes from
  // the revision the first one's acceptance made, which no save has.
  test("after it, the message being the second of two that waited for their files: the page finds it accepted and never sends it again", async () => {
    const first = "Eurycleia lights the lamp";
    let online = true;
    let deaf = false;
    let sent: { draftRef?: { draftId: string; revision: number } } | undefined;
    const stored = Promise.withResolvers<void>();
    const gone = Promise.withResolvers<void>();
    const named = Promise.withResolvers<void>();
    const { context, page, cut } = await phone({
      up(frame, pass) {
        if (frame.type !== "chat_message" || frame.text !== text) return pass();
        sent = frame;
        // Once the first turn is over, so that this one starts its own at once.
        void untilHost(
          () => !host!.app.wsHost.coordinator.bySession.has("odysseus-new"),
          "the first turn to end",
          15_000,
        ).then(() => {
          deaf = true;
          pass();
        });
      },
      down: () => !deaf,
      online: () => online,
    });
    const snapshots = () =>
      (
        host!.app.db
          .query("SELECT outgoing_snapshots AS list FROM session_drafts WHERE deleted_at IS NULL")
          .all() as { list: string }[]
      ).flatMap(
        ({ list }) => JSON.parse(list) as { text: string; state: string; fileIds: string[] }[],
      );
    try {
      await page.evaluate("__local.newChat()");
      await page.route("**/api/drafts/*/files", async (route) => {
        await stored.promise;
        await route.continue();
      });
      for (const [i, message] of [first, text].entries()) {
        await page
          .locator('input[type="file"][accept="image/*"][multiple]')
          .setInputFiles(resolve(scratch!, "shroud.png"));
        await field(page).fill(message);
        await pressSend(page);
        await untilHost(
          () => snapshots().filter((s) => s.state === "held").length === i + 1,
          "the message to be saved, waiting for its file",
          15_000,
        );
      }
      // The files arrive, and the save that says so waits until the connection is gone.
      await page.route("**/api/drafts/*", async (route) => {
        await gone.promise;
        await route.continue();
      });
      expect(await page.evaluate<number>("__local.uploading()")).toBe(2);
      stored.resolve();
      await until(page, "f.uploading() === 0");
      online = false;
      cut();
      await until(page, "!f.connected()");
      gone.resolve();
      await untilHost(
        () => snapshots().filter((s) => s.fileIds.length === 1).length === 2,
        "both files to be saved with their messages",
        15_000,
      );
      expect(turns).toEqual([]);
      pause = (prompt, before) =>
        before === "name" && prompt.includes(text) ? named.promise : undefined;
      online = true;
      await untilTurns(2);
      const { last } = host!.app.db
        .query(
          "SELECT MAX(json_extract(response_json, '$.revision')) AS last FROM session_draft_receipts WHERE operation = 'save' AND draft_id = ?",
        )
        .get(sent!.draftRef!.draftId) as { last: number };
      expect(sent!.draftRef!.revision, "no save made it").toBeGreaterThan(last);
      expect(snapshots().map((s) => [s.text, s.state])).toEqual([[text, "dispatched"]]);
      // Since the page last read the host's drafts, on its way back.
      saveLastListed();
      end();
      named.resolve();
      await asksNothingAfterSignIn(page, () => {
        deaf = false;
      });
      // A turn after it, from a new chat: the late list leaves the old one's empty
      // composer to choose a version, whether or not a login ended.
      await page.evaluate("__local.newChat()");
      await sendText(page, "Eumaeus keeps the gate");
      await untilTurns(3);
      expect(
        [first, text, "Eumaeus keeps the gate"].map((words, i) => turns[i]!.includes(words)),
      ).toEqual([true, true, true]);
    } finally {
      pause = undefined;
      for (const { resolve } of [stored, gone, named]) resolve();
      await context.close();
    }
  }, 120_000);
});

// Only a refresh made as the page opens may take the list read at boot.
describe.skipIf(!executablePath)("a first list refresh after the page has opened", () => {
  for (const boot of ["finished", "pending"] as const)
    test(`reads the host again when the boot read is ${boot}`, async () => {
      const page = await startupPage("late-list");
      const held = Promise.withResolvers<void>();
      let boots = 0;
      try {
        if (boot === "pending")
          rewrite = async (path, res) => {
            if (path === "/api/sessions" && ++boots === 1) await held.promise;
            return res;
          };
        await page.goto(origin + "/?quiet");
        await until(page, "f.connected()");
        expect(await page.evaluate<unknown>("[__local.listed(),__local.listLoading()]")).toEqual([
          0,
          false,
        ]);
        listReads.length = 0;
        sessionTitle = "Sails of Ithaca";
        // A new chat in a narrow layout is what asks for the list first.
        await field(page).fill("Sail on");
        await pressSend(page);
        await until(page, "f.listLoading() || f.listed()>0");
        // The boot read's answer predates the change, whenever it arrives.
        held.resolve();
        await until(page, "f.listed()>0 && !f.listLoading()");
        expect(await page.evaluate<unknown>("[__local.titles(),__local.warning()]")).toEqual([
          ["Sails of Ithaca"],
          null,
        ]);
        expect(listReads.length).toBeGreaterThan(0);
        expect(listReads.every((r) => r.login && !r.startup)).toBe(true);
      } finally {
        held.resolve();
        sessionTitle = "Winds of Aeolus";
        await page.close();
      }
    });
});
