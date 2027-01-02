import { carriedFrames } from "./fixtures/client-frames.ts";
import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import type { Browser, Page } from "playwright";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { watchdogMs } from "../../../scripts/test-deadlines.js";
import { until as untilCondition } from "../../../tests/helpers/until.js";
import { makeFakeBackend } from "../../ui-server/tests/helpers/fake-backend.js";
import type { SessionChat } from "../src/stores/chat-state.js";

// Real browser -> mounted share hook -> HTTP upload -> real host/WS echo ->
// root/store routing. A scripted keyless backend delays both announcements.
const executablePath = chromePath("share-draft-runtime.test.ts");
let host: RuntimeHost | undefined;
let app: NonNullable<RuntimeHost["app"]>;
let browser: Browser;
let origin: string;
const gates = new Map<string, () => void>();
const frames: Array<{ type: string; draftId?: string; requestId?: string; sessionId?: string }> =
  [];
const prompts: Array<{ sessionId: string; text: string; images: number }> = [];
let sequence = 0;
beforeAll(async () => {
  if (!executablePath) return;
  const backend = makeFakeBackend({
    id: "share-scripted",
    capabilities: { attachments: true },
    startTurn: async (req) => {
      const sessionId = `odysseus-share-${++sequence}`;
      prompts.push({ sessionId, text: req.prompt, images: req.attachments?.length ?? 0 });
      await new Promise<void>((resolve) => gates.set(sessionId, resolve));
      req.bridge.emit({ type: "session_info", sessionId, isNew: true });
      req.bridge.emit({ type: "text_delta", sessionId, text: "Athena has the plan." });
      req.bridge.emit({ type: "result", sessionId, isError: false, durationMs: 1, numTurns: 1 });
    },
  });
  // Browser bundles resolve the SDK and kit default dist exports.
  host = await startRuntimeHost({
    file: "share-draft-runtime.test.ts",
    executablePath,
    packages: ["ui-sdk", "ui-kit"],
    scratchPrefix: "odysseus-share-draft-",
    client: join(import.meta.dir, "fixtures/share-draft-client.tsx"),
    page: '<!doctype html><div id="app"></div><script src="/client.js"></script>',
    app: {
      backend,
      config: ({ brain, db }) => testServerConfig({ brain, db }),
    },
  });
  ({ browser, origin } = host);
  app = host.app!;
}, 180_000);
afterAll(async () => {
  for (const release of gates.values()) release();
  await host?.close();
});

type State = {
  pending: string | null;
  active: string | null;
  draft: SessionChat | null;
  detached: Record<string, SessionChat>;
  buffers: Record<string, SessionChat>;
  queue: number;
  busy: boolean;
  error: string | null;
};
async function action<T>(page: Page, method: string): Promise<T> {
  return page.evaluate(
    (method) =>
      (window as unknown as { shareDraft: Record<string, () => unknown> }).shareDraft[method]!(),
    method,
  ) as Promise<T>;
}
async function until(page: Page, predicate: string) {
  await page.waitForFunction(`window.shareDraft && (${predicate})`, undefined, {
    timeout: watchdogMs(8000),
  });
}
async function waiting(sessionId: string) {
  await untilCondition(() => gates.has(sessionId), `Backend did not reach ${sessionId}`, 8_000);
  return gates.get(sessionId)!;
}
async function release(sessionId: string) {
  const gate = await waiting(sessionId);
  gates.delete(sessionId);
  gate();
}

for (const scenario of ["same draft", "new chat B", "existing conversation"] as const) {
  const name = `direct share announcement preserves ownership: ${scenario}`;
  const runShareScenario = async () => {
    const context = await browser.newContext();
    const egress: string[] = [];
    await context.route("**/*", (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      egress.push(route.request().url());
      return route.abort();
    });
    try {
      const page = await context.newPage();
      // This test holds the host announcement while a second draft is
      // prepared. Keep that deliberate delay inside the ten-second admission
      // window even when a loaded runner stalls between browser commands.
      const now = Date.now();
      await page.clock.install({ time: now });
      await page.clock.pauseAt(now + 60_000);
      const start = prompts.length;
      page.on("websocket", (socket) =>
        socket.on("framereceived", ({ payload }) => {
          frames.push(JSON.parse(String(payload)));
        }),
      );
      const sent: Array<{
        type: string;
        draftId?: string;
        requestId?: string;
        attachments?: unknown[];
      }> = [];
      page.on("websocket", (socket) =>
        socket.on("framesent", ({ payload }) =>
          sent.push(...carriedFrames<(typeof sent)[number]>(payload)),
        ),
      );
      await page.goto(`${origin}/?scenario=${encodeURIComponent(scenario)}`);
      await until(page, "window.shareDraft.connected()");
      // Share intake discovers the stash on the redirect's landing page.
      // Writing a claim into an already mounted page used to rely on polling.
      const landing = await action<string>(page, "stash");
      expect(new URL(landing).searchParams.get("share")).toBeTruthy();
      await page.goto(landing);
      await until(page, "window.shareDraft.connected() && window.shareDraft.state().queue === 1");
      expect(new URL(page.url()).searchParams.has("share")).toBe(false);
      await action(page, "confirm");
      await until(page, "window.shareDraft.state().draft?.messages.length === 2");
      const aBefore = await action<State>(page, "state");
      const aDraft = aBefore.draft!;
      expect(aDraft.messages[0]!.attachments).toHaveLength(1);
      expect(aDraft.messages[0]!.content).toContain("Penelope keeps the original loom plan.");
      const aSession = `odysseus-share-${start + 1}`;
      await waiting(aSession);
      expect(prompts[start]!.text).toContain("Penelope keeps the original loom plan.");
      let bId: string | undefined;
      let bBefore: State | undefined;
      if (scenario === "new chat B") {
        bId = await action<string>(page, "sendB");
        bBefore = await action<State>(page, "state");
      }
      if (bBefore) {
        expect(bBefore.draft!.messages[0]!.content).toBe("Ask Penelope about provisions");
        expect(bBefore.draft!.messages[0]!.attachments).toHaveLength(1);
      }
      if (scenario === "existing conversation") await action(page, "navigate");
      if (scenario === "new chat B") {
        await waiting(`odysseus-share-${start + 2}`);
        expect(prompts[start + 1]!.text).toContain("Ask Penelope about provisions");
      }
      await release(aSession);
      await until(page, "!window.shareDraft.state().busy");
      const afterA = await action<State>(page, "state");
      if (scenario === "new chat B") {
        expect(afterA.pending, "A must not consume B's pending draft identity").toBe(bId!);
        expect(afterA.active, "A admission must not navigate away from B").toBeNull();
        // B's own turn moves on meanwhile, so its reply's host phase may differ (#4311).
        const withoutPhase = (draft: State["draft"]) =>
          draft && {
            ...draft,
            messages: draft.messages.map(({ hostPhase: _phase, ...message }) => message),
          };
        expect(withoutPhase(afterA.draft)).toEqual(withoutPhase(bBefore!.draft));
      } else expect(afterA.active).toBe(scenario === "same draft" ? aSession : "odysseus-existing");
      expect(afterA.buffers[aSession]!.messages[0]).toEqual(aDraft.messages[0]!);
      expect(
        afterA.buffers[aSession]!.messages.some(
          (m) => m.content === "Ask Penelope about provisions",
        ),
      ).toBe(false);
      expect(afterA.queue).toBe(0);
      expect(afterA.error).toBeNull();
      const aWire = sent.find((m) => m.type === "chat_message")!;
      expect(aWire.draftId, "share send carries the real pending identity").toBe(aBefore.pending!);
      expect(aWire.draftId).toBeString();
      expect(
        frames.find((f) => f.type === "session_info" && f.sessionId === aSession),
      ).toMatchObject({ draftId: aWire.draftId, requestId: aWire.requestId });
      expect(prompts[start]!.images).toBe(1);
      if (scenario === "new chat B") {
        const bSession = `odysseus-share-${start + 2}`;
        await release(bSession);
        await until(page, `window.shareDraft.state().active === "${bSession}"`);
        const afterB = await action<State>(page, "state");
        expect(afterB.buffers[bSession]!.messages[0]).toEqual(bBefore!.draft!.messages[0]!);
        expect(afterB.buffers[aSession]!.messages[0]).toEqual(aDraft.messages[0]!);
        expect(afterB.pending).toBeNull();
        expect(Object.keys(afterB.detached)).toHaveLength(0);
        expect(sent.filter((m) => m.type === "chat_message")).toHaveLength(2);
        expect(
          frames.find((f) => f.type === "session_info" && f.sessionId === bSession)?.draftId,
        ).toBe(bId!);
        expect(prompts[start + 1]!.images).toBe(1);
      }
      const previews = await action<Record<string, { width: number; pixel: number[] }>>(
        page,
        "previews",
      );
      expect(previews[aSession]!.width).toBe(64);
      expect(previews[aSession]!.pixel[0]!).toBeLessThan(60);
      expect(previews[aSession]!.pixel[2]!).toBeGreaterThan(140);
      if (scenario === "new chat B") {
        const sample = previews[`odysseus-share-${start + 2}`]!;
        expect(sample.width).toBe(64);
        expect(sample.pixel[0]!).toBeGreaterThan(140);
        expect(sample.pixel[2]!).toBeLessThan(60);
      }
      expect(egress).toEqual([]);
    } finally {
      for (const release of gates.values()) release();
      gates.clear();
      await Promise.all([...app.wsHost.turnTasks]);
      await context.close();
    }
  };
  test.skipIf(!executablePath)(name, runShareScenario, 30_000);
}

test.skipIf(!executablePath)(
  "a share an open page was not told of stays on the device, and that page finds it within a minute",
  async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const now = Date.now();
      await page.clock.install({ time: now });
      await page.clock.pauseAt(now + 60_000);
      await page.goto(`${origin}/?scenario=${encodeURIComponent("open page")}`);
      await until(page, "window.shareDraft.connected()");
      await action(page, "stash");
      await page.clock.runFor(59_000);
      expect((await action<State>(page, "state")).queue).toBe(0);
      await page.clock.runFor(1_000);
      await until(page, "window.shareDraft.state().queue === 1");
      expect((await action<State>(page, "state")).error).toBeNull();
    } finally {
      await context.close();
    }
  },
  30_000,
);

test.skipIf(!executablePath)(
  "a confirmed share waits while the new sign-in's account is unknown, and resumes for the same account",
  async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const start = prompts.length;
      const uploads: string[] = [];
      page.on("request", (r) => {
        if (r.method() !== "GET") uploads.push(new URL(r.url()).pathname);
      });
      await page.goto(`${origin}/?scenario=${encodeURIComponent("another sign-in")}`);
      await until(page, "window.shareDraft.connected()");
      // As in the cases above, the share is found by the page its redirect opens.
      await page.goto(await action<string>(page, "stash"));
      await until(page, "window.shareDraft.connected() && window.shareDraft.state().queue === 1");
      await action(page, "unverified");
      await action(page, "confirm");
      await until(page, "window.shareDraft.state().error?.startsWith('Waiting for connection')");
      expect(uploads, "nothing of the share leaves for an unknown account").toEqual([]);
      expect(prompts).toHaveLength(start);

      await action(page, "verified");
      await until(page, "window.shareDraft.state().draft?.messages.length === 2");
      await waiting(`odysseus-share-${start + 1}`);
      expect(prompts[start]!.text).toContain("Penelope keeps the original loom plan.");
      expect(uploads).toHaveLength(1);
      await release(`odysseus-share-${start + 1}`);
      await until(page, "window.shareDraft.state().queue === 0");
    } finally {
      for (const release of gates.values()) release();
      gates.clear();
      await Promise.all([...app.wsHost.turnTasks]);
      await context.close();
    }
  },
  30_000,
);
