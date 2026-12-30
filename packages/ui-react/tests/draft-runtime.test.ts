import { runtimePackageBuild } from "./fixtures/runtime-package-build";
import { runtimeHookPhases } from "./fixtures/runtime-hook-phases.ts";
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from "playwright";
import { launchTestBrowser } from "../../../tests/helpers/browser-launch";
import {
  createRecordingObservability,
  createStaticBackendRegistry,
} from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { until as untilCondition } from "../../../tests/helpers/until.js";
import { watchdogMs } from "../../../scripts/test-deadlines.ts";
import { createFixtureApp as createApp } from "../../ui-server/tests/helpers/native-app-fixture.js";
import type {
  AttachmentFile,
  DraftListResponse,
  Draft,
  SessionHistoryMessage,
} from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";
import { createFixtureBrain } from "../../../scripts/captures/core-fixture.ts";

// Per-session drafts end to end (#951, D52 §5), on the real public ChatPage
// in real Chrome against the real app and its #979 draft routes. Two browser
// contexts are two devices of the same operator. A draft is saved only when
// the host says so; a reload and the other device restore its text and
// image; a dirty edit meeting the other device's newer save is a conflict
// that keeps both; a send consumes exactly the revision it named, and
// newer edits stay. Keyless: the backend is scripted, and the first turn
// waits until the test lets it finish.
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
  throw new Error("Draft runtime proof requires real Chrome");
if (!executablePath)
  console.warn(
    "SKIPPING draft runtime proof: no Chrome; drafts are unverified in a browser locally.",
  );

const repo = resolve(import.meta.dir, "../../..");
let browser: Browser | undefined;
let app: Awaited<ReturnType<typeof createApp>> | undefined;
let server: ReturnType<typeof Bun.serve> | undefined;
let scratch: string | undefined;
let origin = "";
let sequence = 0;
const transcripts = new Map<string, SessionHistoryMessage[]>();
const gates = new Map<string, () => void>();
const prompts: string[] = [];
const turns: StartTurnRequest[] = [];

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
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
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
const HARBOUR = png([30, 90, 160]);

const hook = runtimeHookPhases("draft-runtime.test.ts");
beforeAll(
  () =>
    hook.phase("setup", async () => {
      if (!executablePath) return;
      const [out, err, code] = await runtimePackageBuild(
        repo,
        ["ui-react", "ui-server", "core"],
        hook,
      );
      if (code !== 0)
        throw new Error(`Draft fixture package build failed (${code}): ${out}\n${err}`);
      scratch = await mkdtemp(resolve(tmpdir(), "odysseus-drafts-"));
      const brain = resolve(scratch, "brain");
      await hook.phase("fixture-files", () => createFixtureBrain(repo, brain));
      const assets = resolve(scratch, "client");
      await mkdir(assets);
      const bundle = Bun.spawn(
        [
          process.execPath,
          "-e",
          'const result = await Bun.build({entrypoints:[process.argv[1]],target:"browser",outdir:process.argv[2],naming:"client.js"}); if(!result.success){console.error(result.logs);process.exit(1);}',
          resolve(import.meta.dir, "fixtures/draft-runtime-client.ts"),
          assets,
        ],
        { cwd: repo, stdout: "pipe", stderr: "pipe" },
      );
      const [bundleOut, bundleErr, bundleCode] = await hook.child("client-build", bundle);
      if (bundleCode !== 0)
        throw new Error(`Draft client build failed (${bundleCode}): ${bundleOut}\n${bundleErr}`);
      await hook.phase("fixture-assets", async () => {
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
      });
      const backend: AgentBackend = {
        id: "drafts-scripted",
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
        listProfiles: () => [{ id: "drafts-scripted", label: "Local fixture" }],
        listSessions: async () =>
          [...transcripts.keys()].map((id) => ({
            id,
            title: "Harbours of Ithaca",
            createdAt: 1,
            lastActiveAt: Date.now(),
            totalCostUsd: 0,
            numTurns: 1,
          })),
        getHistory: async (sessionId) => structuredClone(transcripts.get(sessionId) ?? []),
        async startTurn(turn) {
          turns.push(turn);
          const { prompt: contextPrompt, bridge, sessionId: resumed } = turn;
          // Route the fixture command independently of appended host budget context.
          const prompt = contextPrompt.split("\n", 1)[0]!;
          const sessionId = resumed ?? `odysseus-harbour-${++sequence}`;
          prompts.push(prompt);
          bridge.emit({ type: "session_info", sessionId, isNew: !resumed });
          const transcript = transcripts.get(sessionId) ?? [];
          transcripts.set(sessionId, transcript);
          transcript.push({ role: "user", content: prompt, toolCalls: [] });
          if (prompt.startsWith("Hold:"))
            await new Promise<void>((release) => gates.set(prompt, release));
          transcript.push({
            role: "assistant",
            content: "Phorcys' harbour, under the olive tree.",
            toolCalls: [],
          });
          bridge.emit({
            type: "text_delta",
            sessionId,
            text: "Phorcys' harbour, under the olive tree.",
          });
          bridge.emit({
            type: "result",
            sessionId,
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
          turnTimeoutMs: 60_000,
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
          timeout: 120_000,
        }),
      );
    }),
  180_000,
);

afterAll(() =>
  hook.phase("cleanup", async () => {
    for (const release of gates.values()) release();
    await browser?.close();
    server?.stop(true);
    app?.cancelActiveTurns();
    await app?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }),
);

type View = {
  draftId: string;
  text: string;
  images: number;
  revision: number | null;
  conflict: boolean;
};
type Fixture = {
  connected(): boolean;
  supported(): boolean | null;
  activeSessionId(): string | null;
  view(): View;
  unbound(): string[];
  sends(): Array<{
    requestId: string;
    state: string;
    draftRef: { draftId: string; revision: number } | null;
  }>;
  lastAssistant(): string | null;
  resume(sessionId: string): void;
  newChat(): void;
  away(): void;
  back(): void;
};

const fixture = <T>(page: Page, fn: (f: Fixture) => T) =>
  page.evaluate(`(${fn.toString()})(window.__drafts)`) as Promise<T>;
async function until(page: Page, predicate: string, timeout = 15_000) {
  await page.waitForFunction(
    `(() => { const f = window.__drafts; return ${predicate}; })()`,
    undefined,
    { timeout },
  );
}

/** What the host keeps, read past the UI. */
async function hostDrafts(): Promise<DraftListResponse["drafts"]> {
  const res = await fetch(`${origin}/api/drafts`, { headers: { origin } });
  if (!res.ok) throw new Error(`GET /api/drafts ${res.status}`);
  return ((await res.json()) as DraftListResponse).drafts;
}
async function hostUntil(
  predicate: (drafts: DraftListResponse["drafts"]) => boolean,
  timeout = 15_000,
) {
  const end = Date.now() + watchdogMs(timeout);
  for (;;) {
    const drafts = await hostDrafts();
    if (predicate(drafts)) return drafts;
    if (Date.now() > end) throw new Error(`host drafts never matched: ${JSON.stringify(drafts)}`);
    await Bun.sleep(100);
  }
}

async function release(prompt: string) {
  await untilCondition(() => gates.has(prompt), `No turn is waiting on ${prompt}`);
  const gate = gates.get(prompt)!;
  gates.delete(prompt);
  gate();
}

/** Inspect decoded pixels: a DOM image count also accepts an unreadable preview. */
async function expectHarbourImage(page: Page) {
  await page.waitForFunction(() => {
    const image = document.querySelector<HTMLImageElement>("[data-composer] img");
    return image?.complete;
  });
  const painted = await page.locator("[data-composer] img").evaluate((image) => {
    const img = image as HTMLImageElement;
    if (!img.naturalWidth) return { width: 0, height: 0, rgba: [] };
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    context.drawImage(img, 0, 0, 1, 1);
    return {
      width: img.naturalWidth,
      height: img.naturalHeight,
      rgba: [...context.getImageData(0, 0, 1, 1).data],
    };
  });
  expect(painted).toEqual({ width: 64, height: 64, rgba: [30, 90, 160, 255] });
}

const wide = (options: BrowserContextOptions) => (options.viewport?.width ?? 0) >= 1280;

async function device(
  options: BrowserContextOptions,
  theme: "dark" | "light",
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser!.newContext(options);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await context.addInitScript((t) => {
    document.documentElement.dataset.theme = t;
    if (t === "dark") document.documentElement.classList.add("dark");
  }, theme);
  const page = await context.newPage();
  await page.goto(origin);
  await until(page, "f?.connected() && f.supported() === true");
  return { context, page };
}

const press = async (page: Page, options: BrowserContextOptions, name: string) => {
  const target = page.getByRole("button", { name, exact: true }).first();
  if (options.hasTouch) await target.tap();
  else await target.click();
};

const runs: Array<{ name: string; theme: "dark" | "light"; options: BrowserContextOptions }> = [
  {
    name: "390 phone, dark, coarse pointer",
    theme: "dark",
    options: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
  },
  {
    name: "900 desktop, light, reduced motion",
    theme: "light",
    options: { viewport: { width: 900, height: 700 }, reducedMotion: "reduce" },
  },
  {
    name: "1440 desktop, dark",
    theme: "dark",
    options: { viewport: { width: 1440, height: 900 } },
  },
];

describe.skipIf(!executablePath)("mounted per-session drafts", () => {
  test("a message held before a reload keeps its files, and Send gives the agent its pictures again, once (#3987)", async () => {
    const draftId = "odysseus-held-draft";
    const text = "Which of the two sails is ours?";
    const { options, theme } = runs[2]!;
    const a = await device(options, theme);
    await a.page.locator("textarea.bk-composer").fill("The harbour is full.");
    await a.page.locator("textarea.bk-composer").press("Enter");
    await until(a.page, "f.lastAssistant() !== null && f.activeSessionId() !== null");
    const session = (await fixture(a.page, (f) => f.activeSessionId()))!;
    const upload = async (key: string, name: string, body: Buffer) => {
      const res = await fetch(`${origin}/api/drafts/${draftId}/files`, {
        method: "POST",
        headers: { origin, "idempotency-key": key, "x-file-name": name },
        body: new Uint8Array(body),
      });
      expect(res.status).toBe(201);
      return (await res.json()) as AttachmentFile;
    };
    // Two pictures of one name, with a text file between them.
    const files = [
      await upload("k1", "sail.png", HARBOUR),
      await upload("k2", "crew.txt", Buffer.from("Eurylochus\n")),
      await upload("k3", "sail.png", png([200, 40, 30])),
    ];
    const fileIds = files.map((file) => file.fileId);
    const saved = await fetch(`${origin}/api/drafts/${draftId}`, {
      method: "PUT",
      headers: {
        origin,
        "content-type": "application/json",
        "if-match": "0",
        "idempotency-key": "held",
      },
      body: JSON.stringify({
        sessionId: session,
        text: "",
        attachmentIds: [],
        fileIds: [],
        snapshots: [{ snapshotId: "held", requestId: "held", text, fileIds, state: "held" }],
      }),
    });
    expect(saved.status).toBe(200);
    try {
      await a.page.reload();
      await until(a.page, "f?.connected() && f.supported() === true");
      await until(a.page, `(f.resume(${JSON.stringify(session)}), true)`);
      const bubble = a.page.locator('[data-outgoing-snapshot="held"][data-snapshot-kind="paused"]');
      await bubble.waitFor();
      // A later edit of the composer is another revision, and no part of the message.
      await a.page.locator("textarea.bk-composer").fill("Hoist it at dawn.");
      await a.page.locator('[data-draft-save="saved"]').waitFor();
      const mine = () => turns.filter((turn) => turn.prompt.startsWith(text));
      expect(mine(), "a reload sends nothing").toHaveLength(0);
      await bubble.getByRole("button", { name: "Send", exact: true }).click();
      await untilCondition(() => mine().length > 0, "the message reaches the agent", 15_000);
      await until(a.page, `f.lastAssistant() === "Phorcys' harbour, under the olive tree."`);
      expect(mine()).toHaveLength(1);
      const { prompt, attachments = [] } = mine()[0]!;
      const at = fileIds.map((id) => prompt.indexOf(id));
      expect(at.every((i) => i > 0) && at.join() === at.toSorted((x, y) => x - y).join()).toBe(
        true,
      );
      const colours = await a.page.evaluate(
        (frames) =>
          Promise.all(
            frames.map(async (src) => {
              const image = new Image();
              image.src = src;
              await image.decode();
              const canvas = document.createElement("canvas");
              const context = canvas.getContext("2d")!;
              context.drawImage(image, 0, 0);
              const [r, , b] = context.getImageData(8, 8, 1, 1).data;
              return `${image.naturalWidth} ${r! > b! ? "red" : "blue"}`;
            }),
          ),
        attachments.map((f) => `data:${f.mediaType};base64,${f.data}`),
      );
      expect(colours, "RUNTIME_RESTORED_FRAMES").toEqual(["64 blue", "64 red"]);
      expect(await a.page.locator("textarea.bk-composer").inputValue()).toBe("Hoist it at dawn.");
    } finally {
      await a.context.close();
      for (const d of await hostDrafts())
        await fetch(`${origin}/api/drafts/${d.draftId}`, {
          method: "DELETE",
          headers: { origin, "if-match": String(d.revision) },
        });
    }
  }, 120_000);

  test("Send again of a message whose original the host lost sends nothing and leaves the first request to settle (#3987)", async () => {
    const draftId = "odysseus-lost-original";
    const text = "Which rock did Polyphemus throw?";
    const { options, theme } = runs[2]!;
    const a = await device(options, theme);
    try {
      await a.page.locator("textarea.bk-composer").fill("The strait is narrow.");
      await a.page.locator("textarea.bk-composer").press("Enter");
      await until(a.page, "f.lastAssistant() !== null && f.activeSessionId() !== null");
      const session = (await fixture(a.page, (f) => f.activeSessionId()))!;
      const uploaded = await fetch(`${origin}/api/drafts/${draftId}/files`, {
        method: "POST",
        headers: { origin, "idempotency-key": "rock", "x-file-name": "rock.png" },
        body: new Uint8Array(HARBOUR),
      });
      const { fileId } = (await uploaded.json()) as AttachmentFile;
      const lost = { snapshotId: "lost", requestId: "lost", text, fileIds: [fileId] };
      const saved = await fetch(`${origin}/api/drafts/${draftId}`, {
        method: "PUT",
        headers: {
          origin,
          "content-type": "application/json",
          "if-match": "0",
          "idempotency-key": "lost",
        },
        body: JSON.stringify({
          sessionId: session,
          text: "",
          attachmentIds: [],
          fileIds: [],
          snapshots: [{ ...lost, state: "dispatched" }],
        }),
      });
      expect(saved.status).toBe(200);
      await a.page.reload();
      await until(a.page, "f?.connected() && f.supported() === true");
      await until(a.page, `(f.resume(${JSON.stringify(session)}), true)`);
      const bubble = a.page.locator('[data-outgoing-snapshot="lost"]');
      const again = bubble.getByRole("button", { name: /^Send again/ });
      await again.waitFor();
      // Written since, so the first request names an earlier revision than the draft has now.
      await a.page.locator("textarea.bk-composer").fill("Keep the raft near.");
      await a.page.locator('[data-draft-save="saved"]').waitFor();
      // What the host's sweep records once the file is gone from its disk.
      const db = new Database(resolve(scratch!, "ui.db"));
      db.query("UPDATE attachment_files SET state = 'missing' WHERE file_id = ?").run(fileId);
      db.close();
      const stored = async () => {
        const res = await fetch(`${origin}/api/drafts/${draftId}`, { headers: { origin } });
        return (await res.json()) as Draft;
      };
      const held = await stored();
      const before = turns.length;
      await again.click();
      await bubble.locator("[data-snapshot-why]").waitFor();
      expect(await bubble.locator("[data-snapshot-why]").textContent()).toBe(
        "One of its files is no longer stored here, so it wasn't sent again. Check whether it was sent before.",
      );
      expect(await bubble.getAttribute("data-snapshot-kind")).toBe("unconfirmed");
      expect(await stored(), "RUNTIME_RESEND_MISSING").toEqual(held);
      expect(held.snapshots).toMatchObject([{ ...lost, state: "dispatched", files: [] }]);
      expect(turns.length, "nothing reached the agent").toBe(before);
      // The session's latest request is another one, so Check can't tell; the message stays.
      const check = bubble.getByRole("button", { name: "Check", exact: true });
      await check.click();
      await bubble.getByRole("status").filter({ hasText: "Can't check" }).waitFor();
      expect(await bubble.locator("[data-snapshot-why]").count(), "still says why").toBe(1);
      // The host takes the first request after all: its answer settles the message, with no tap.
      await a.page.evaluate(
        (message) =>
          new Promise<void>((sent, failed) => {
            const socket = new WebSocket(`ws://${location.host}/ws`);
            socket.onerror = () => failed(new Error("The late request's socket failed"));
            socket.onopen = () => {
              socket.send(JSON.stringify(message));
              sent();
            };
          }),
        {
          type: "chat_message",
          text,
          sessionId: session,
          requestId: lost.requestId,
          draftRef: { draftId, revision: 1 },
        },
      );
      await bubble.waitFor({ state: "detached" });
      const kept = await stored();
      expect(kept).toMatchObject({ text: "Keep the raft near." });
      expect(kept.revision, "RUNTIME_RELEASE_REVISION").toBeGreaterThan(held.revision);
      expect(kept.snapshots ?? []).toEqual([]);
      expect(await a.page.locator("textarea.bk-composer").inputValue()).toBe("Keep the raft near.");
      expect(
        turns.slice(before).filter((turn) => turn.prompt.startsWith(text)),
        "the agent got it once",
      ).toHaveLength(1);
    } finally {
      await a.context.close();
      for (const d of await hostDrafts())
        await fetch(`${origin}/api/drafts/${d.draftId}`, {
          method: "DELETE",
          headers: { origin, "if-match": String(d.revision) },
        });
    }
  }, 120_000);

  for (const run of runs) {
    test(`${run.name}: saved on the host, restored after reload and on another device, conflicts kept, sends consume their revision`, async () => {
      const tag = `(${run.name})`;
      const a = await device(run.options, run.theme);
      let b: Awaited<ReturnType<typeof device>> | undefined;
      const composer = (page: Page) => page.locator("textarea.bk-composer");
      // The draft indicator beside Attach (#3155): its state key and the summary its tooltip shows.
      const line = (page: Page) => page.locator("[data-draft-save]");
      const summary = (page: Page) => line(page).getAttribute("data-draft-summary");
      try {
        // An unbound draft, saved, then sent: the message names its revision.
        const first = `Hold: Which harbour on Ithaca is safest? ${tag}`;
        await composer(a.page).fill(first);
        await line(a.page).and(a.page.locator('[data-draft-save="saved"]')).waitFor();
        expect(await summary(a.page)).toMatch(/^Draft saved \d\d:\d\d: this text\.$/);
        const unboundId = await fixture(a.page, (f) => f.view().draftId);
        await hostUntil((d) =>
          d.some((x) => x.draftId === unboundId && x.sessionId === null && x.preview === first),
        );
        await composer(a.page).press("Enter");
        await until(a.page, "f.activeSessionId() !== null");
        const session = (await fixture(a.page, (f) => f.activeSessionId()))!;
        expect(await fixture(a.page, (f) => f.sends().at(-1)?.draftRef?.draftId)).toBe(unboundId);
        // Accepted: the host consumed exactly that revision.
        await hostUntil((d) => !d.some((x) => x.draftId === unboundId));
        expect(await composer(a.page).inputValue()).toBe("");

        // Typed while the first turn still runs: this session's next revision.
        const later = `Also ask about the harbour fees ${tag}`;
        await composer(a.page).fill(later);
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        await hostUntil((d) => d.some((x) => x.sessionId === session && x.preview === later));
        await release(first);
        await until(a.page, `f.lastAssistant() === "Phorcys' harbour, under the olive tree."`);

        // An image joins it as its stored original (#3155); the host binds it before it says saved.
        await a.page
          .locator('input[type="file"][accept="image/*"]:not([capture])')
          .setInputFiles({ name: "harbour.png", mimeType: "image/png", buffer: HARBOUR });
        await until(a.page, "f.view().images === 1");
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        await hostUntil((d) =>
          d.some((x) => x.sessionId === session && x.fileCount === 1 && !x.attachmentCount),
        );
        await expectHarbourImage(a.page);

        // New chat: an empty composer, the session's draft kept.
        await press(a.page, run.options, wide(run.options) ? "New conversation" : "New chat");
        await until(a.page, "f.activeSessionId() === null");
        expect(await composer(a.page).inputValue()).toBe("");
        const letter = `Letter to Penelope ${tag}`;
        await composer(a.page).fill(letter);
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        // Repeated New chats from here leave the letter and add nothing.
        await fixture(a.page, (f) => {
          f.newChat();
          f.newChat();
        });
        expect(await composer(a.page).inputValue()).toBe("");
        expect(await fixture(a.page, (f) => f.unbound())).toEqual([letter]);

        // Back to the session: its own text and image, nothing of the letter.
        await a.page.evaluate(
          (s) => (window as unknown as { __drafts: Fixture }).__drafts.resume(s),
          session,
        );
        await until(a.page, `f.activeSessionId() === ${JSON.stringify(session)}`);
        expect(await composer(a.page).inputValue()).toBe(later);
        expect(await a.page.locator("[data-composer] img").count()).toBe(1);
        await expectHarbourImage(a.page);
        // Unmounted and mounted again, as Actions does: still there.
        await fixture(a.page, (f) => f.away());
        await a.page.locator("[data-away]").waitFor();
        await fixture(a.page, (f) => f.back());
        await composer(a.page).waitFor();
        expect(await composer(a.page).inputValue()).toBe(later);
        expect(await a.page.locator("[data-composer] img").count()).toBe(1);
        await expectHarbourImage(a.page);

        // A reload: everything here was in memory; the host brings it back.
        await a.page.reload();
        await until(a.page, "f?.connected() && f.supported() === true");
        await until(a.page, `f.unbound().length === 1`);
        expect(await fixture(a.page, (f) => f.unbound())).toEqual([letter]);
        await a.page.evaluate(
          (s) => (window as unknown as { __drafts: Fixture }).__drafts.resume(s),
          session,
        );
        await until(a.page, `f.view().text === ${JSON.stringify(later)} && f.view().images === 1`);
        expect(await composer(a.page).inputValue()).toBe(later);
        await line(a.page).and(a.page.locator('[data-draft-save="saved"]')).waitFor();
        expect(await summary(a.page)).toMatch(/^Draft saved \d\d:\d\d: this text and 1 file\.$/);
        await expectHarbourImage(a.page);

        // The other device: the same text and image, and the letter's entry.
        b = await device(run.options, run.theme);
        await until(b.page, `f.unbound().length === 1`);
        await b.page.evaluate(
          (s) => (window as unknown as { __drafts: Fixture }).__drafts.resume(s),
          session,
        );
        await until(b.page, `f.view().text === ${JSON.stringify(later)} && f.view().images === 1`);
        expect(await composer(b.page).inputValue()).toBe(later);
        await expectHarbourImage(b.page);

        // Both edit: the other device saves first. This device's dirty edit
        // is never overwritten; the host refuses it and the reader chooses.
        const theirs = `Ask Eumaeus about the harbour fees ${tag}`;
        await composer(b.page).fill(theirs);
        await b.page.locator('[data-draft-save="saved"]').waitFor();
        const mine = `Ask Telemachus about the harbour fees ${tag}`;
        await composer(a.page).fill(mine);
        await a.page.locator('[data-draft-save="conflict"]').waitFor();
        expect(await summary(a.page)).toBe(
          "Draft changed on another device. Compare to choose which to keep.",
        );
        expect(await composer(a.page).inputValue()).toBe(mine);
        // Compare is the indicator's detail action.
        await press(a.page, run.options, "Draft: Draft changed on another device. Details.");
        await press(a.page, run.options, "Compare drafts");
        const sheet = a.page.locator("[data-compare-drafts]");
        await sheet.waitFor();
        expect(await sheet.locator('[data-compare-side="this"] p').textContent()).toBe(mine);
        expect(await sheet.locator('[data-compare-side="other"] p').textContent()).toBe(theirs);
        await press(a.page, run.options, "Keep both");
        await a.page.locator('[data-draft-save="saved"]').waitFor();
        await hostUntil(
          (d) =>
            d.some((x) => x.sessionId === session && x.preview === mine) &&
            d.some((x) => x.sessionId === null && x.preview === theirs),
        );
        expect(await fixture(a.page, (f) => f.unbound().sort())).toEqual([theirs, letter].sort());

        // No answer from the host: kept, and never called saved, until the
        // host answers again. A save with no answer may have been stored, so
        // the indicator says it couldn't confirm it (#3155).
        await a.context.route("**/api/drafts/**", (route) => route.abort());
        const offline = `${mine}, and the wind ${tag}`;
        await composer(a.page).fill(offline);
        await a.page.locator('[data-draft-save="unconfirmed"]').waitFor({ timeout: 20_000 });
        expect(await summary(a.page)).toBe("Couldn't confirm the draft was saved.");
        await a.context.unroute("**/api/drafts/**");
        await a.page.locator('[data-draft-save="saved"]').waitFor({ timeout: 20_000 });

        // Native proof owns the exact accepted revision and real host consumption.
        // The registered-clock cases cover retired saves and stale reads on both clients.
        const saved = await fixture(a.page, (f) => ({
          view: f.view(),
          priorRequests: f.sends().map((send) => send.requestId),
        }));
        expect(
          saved.view.revision,
          "the send starts with an acknowledged host revision",
        ).not.toBeNull();
        expect(saved.view.revision).toBeGreaterThan(0);
        await composer(a.page).press("Enter");
        await until(
          a.page,
          `f.sends().some(send => !${JSON.stringify(saved.priorRequests)}.includes(send.requestId) && send.state === "accepted")`,
        );
        const accepted = (await fixture(a.page, (f) => f.sends())).filter(
          (send) => !saved.priorRequests.includes(send.requestId),
        );
        expect(accepted).toHaveLength(1);
        // The draft holds an image original, so Send is a snapshot (#3155): it is
        // written in the one save that clears the composer, and the message names that revision.
        expect(accepted[0]?.draftRef).toEqual({
          draftId: saved.view.draftId,
          revision: saved.view.revision! + 1,
        });
        await hostUntil(
          (d) =>
            !d.some((x) => x.sessionId === session) &&
            prompts.filter((p) => p === offline).length >= 1,
        );
        expect((await hostDrafts()).some((x) => x.sessionId === session)).toBe(false);
        expect(await composer(a.page).inputValue()).toBe("");
        expect(prompts.filter((p) => p === offline)).toHaveLength(1);
      } finally {
        await b?.context.close();
        await a.context.close();
        for (const d of await hostDrafts())
          await fetch(`${origin}/api/drafts/${d.draftId}`, {
            method: "DELETE",
            headers: { origin, "if-match": String(d.revision) },
          });
      }
    }, 120_000);
  }
});
