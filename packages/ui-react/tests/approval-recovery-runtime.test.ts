import { fakeCapabilities } from "../../ui-server/tests/helpers/fake-backend.js";
import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import type { Browser, Page } from "playwright";
import { createRecordingObservability } from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";

// Approval recovery after a reload (#964, D52 §4), on the real public
// ChatPage in real Chrome against the real app, with a scripted backend that
// keeps the user's prompt in its transcript the moment a turn starts. The
// replay after the reload therefore ends on the user's message, with no
// answer to hold the card: before #964 the pending approval was dropped.
const executablePath = chromePath("approval-recovery-runtime.test.ts");

let browser: Browser | undefined;
let origin = "";
let sequence = 0;
const transcripts = new Map<string, SessionHistoryMessage[]>();
const decisions = new Map<string, string>();

let host: RuntimeHost | undefined;

beforeAll(async () => {
  if (!executablePath) return;
  const backend: AgentBackend = {
    id: "recovery-scripted",
    bridgeToolPrefix: "",
    capabilities: fakeCapabilities({ permissions: true }),
    listProfiles: () => [{ id: "recovery-scripted", label: "Local fixture" }],
    listSessions: async () =>
      [...transcripts.keys()].map((id) => ({
        id,
        title: "Past the Sirens",
        createdAt: 1,
        lastActiveAt: 2,
        totalCostUsd: 0,
        numTurns: 1,
      })),
    getHistory: async (sessionId) => structuredClone(transcripts.get(sessionId) ?? []),
    async startTurn({ prompt: contextPrompt, bridge, sessionId: resumed }) {
      // Route the fixture command independently of appended host budget context.
      const prompt = contextPrompt.split("\n", 1)[0]!;
      const sessionId = resumed ?? `odysseus-recovery-${++sequence}`;
      bridge.emit({ type: "session_info", sessionId, isNew: !resumed });
      const transcript = transcripts.get(sessionId) ?? [];
      transcripts.set(sessionId, transcript);
      transcript.push({ role: "user", content: prompt, toolCalls: [] });
      const toolUseId = `wax-${sequence}`;
      const decision = await bridge.requestPermission({
        toolUseId,
        toolName: "Bash",
        input: { command: "seal --ears crew" },
        kind: "command",
        description: "Seal the crew's ears with wax.",
      });
      decisions.set(toolUseId, decision.behavior);
      // The tool ran (or was refused), and every connection hears it.
      bridge.emit({
        type: "tool_result",
        sessionId,
        toolUseId,
        output: decision.behavior === "allow" ? "Ears sealed." : "Denied by user",
        isError: decision.behavior !== "allow",
      });
      transcript.push({ role: "assistant", content: `Completed ${prompt}`, toolCalls: [] });
      bridge.emit({ type: "text_delta", sessionId, text: `Completed ${prompt}` });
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
  host = await startRuntimeHost({
    file: "approval-recovery-runtime",
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-approval-recovery-",
    client: resolve(import.meta.dir, "fixtures/approval-recovery-client.ts"),
    page: '<!doctype html><html class="dark" data-theme="dark"><head><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
    app: {
      backend,
      config: ({ brain, db }) => testServerConfig({ brain, db }),
      observability: createRecordingObservability(),
      turnTimeoutMs: 20_000,
    },
  });
  ({ browser, origin } = host);
}, 180_000);

afterAll(() => host?.close());

async function connected(page: Page) {
  await page.waitForFunction("window.__recoveryFixture?.connected()");
}

/** What the transcript draws, in order: who speaks, and the cards. */
async function transcript(page: Page) {
  return page.evaluate(() => ({
    cards: document.querySelectorAll("[data-approval-card]").length,
    restored: document.querySelectorAll("[data-restored-approval]").length,
    text: document.querySelector("main")?.textContent ?? document.body.textContent ?? "",
  }));
}

describe.skipIf(!executablePath)("mounted approval recovery", () => {
  test("a reload whose replay ends on the user's message restores the pending card, marked restored and answerable", async () => {
    // The backend's decisions outlive each test: count only this test's own.
    const decided = decisions.size;
    const context = await browser!.newContext();
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    try {
      await page.goto(origin);
      await connected(page);
      const composer = page.locator("textarea.bk-composer");
      await composer.fill("Row past the Sirens");
      await composer.locator("..").locator('[aria-label="Send"]').waitFor();
      await composer.press("Enter");
      await page.locator("[data-approval-card]").waitFor();
      // Raised while this page watched the turn: not restored.
      expect((await transcript(page)).restored).toBe(0);
      const sessionId = await page.evaluate(() =>
        (
          window as unknown as { __recoveryFixture: { activeSessionId(): string | null } }
        ).__recoveryFixture.activeSessionId(),
      );
      expect(sessionId).toStartWith("odysseus-recovery-");
      expect(transcripts.get(sessionId!)?.map((m) => m.role)).toEqual(["user"]);

      await page.reload();
      await connected(page);
      await page.locator("[data-restored-approval]").waitFor();
      const restored = await transcript(page);
      expect(restored).toMatchObject({ cards: 1, restored: 1 });
      expect(restored.text).toContain("Row past the Sirens");
      expect(restored.text).not.toContain("Completed");
      // Nothing was answered by the reload itself.
      expect(decisions.size).toBe(decided);

      await page
        .locator("[data-approval-card]")
        .getByRole("button", { name: "Allow", exact: true })
        .click();
      await page.getByText("Completed Row past the Sirens", { exact: true }).first().waitFor();
      expect([...decisions.values()].slice(decided)).toEqual(["allow"]);
      expect((await transcript(page)).cards).toBe(0);
    } finally {
      await context.close();
    }
  });

  test("answered from a second page, the first page's restored card reads answered on another device and sends nothing", async () => {
    const context = await browser!.newContext();
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const first = await context.newPage();
    const decided = decisions.size;
    // Every approval frame the first page sends, from its first socket on.
    const replies: string[] = [];
    first.on("websocket", (ws) =>
      ws.on("framesent", ({ payload }) => {
        const text = typeof payload === "string" ? payload : payload.toString();
        if (/"type":"tool_(approval|denial)"/.test(text)) replies.push(text);
      }),
    );
    try {
      await first.goto(origin);
      await connected(first);
      const composer = first.locator("textarea.bk-composer");
      await composer.fill("Steer clear of Scylla");
      await composer.locator("..").locator('[aria-label="Send"]').waitFor();
      await composer.press("Enter");
      await first.locator("[data-approval-card]").waitFor();
      await first.reload();
      await connected(first);
      await first.locator("[data-restored-approval]").waitFor();
      // The host still lists it: the restored card is answerable here.
      expect((await transcript(first)).cards).toBe(1);

      // The same session, from a second page, answered there.
      const second = await context.newPage();
      await second.goto(origin);
      await connected(second);
      const card = second.locator("[data-approval-card]");
      await card.waitFor();
      // Entrances settle before the click (#992); the pending dot breathes forever.
      await second.waitForFunction(
        "document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity)",
      );
      await card.getByRole("button", { name: "Allow", exact: true }).click();
      await second.getByText("Completed Steer clear of Scylla", { exact: true }).first().waitFor();

      await first.locator("[data-restored-closure='answered']").waitFor();
      const after = await transcript(first);
      expect(after.text).toContain("answered on another device");
      expect(after.cards).toBe(0);
      expect(await first.getByRole("button", { name: "Allow", exact: true }).count()).toBe(0);
      expect(decisions.size).toBe(decided + 1);
      expect([...decisions.values()].at(-1)).toBe("allow");
      expect(replies).toEqual([]);
    } finally {
      await context.close();
    }
  });
});
