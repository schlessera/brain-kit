import { fakeCapabilities } from "../../ui-server/tests/helpers/fake-backend.js";
import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Browser, Page } from "playwright";
import { createRecordingObservability } from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { askUserFormSpec } from "@schlessera/brain-ui-sdk/internal/client";

// The same real-Chrome prerequisite enforced by the unit CI jobs. Focus is
// measured on the actual public ChatPage, never on a substitute textarea.
const executablePath = chromePath("chat-focus-runtime.test.ts");

const content = "Odysseus packed timber and rope for the raft.";
let browser: Browser | undefined;
let origin = "",
  brain = "";
let sequence = 0;
const replies = new Map<string, unknown>();
const histories = new Map<string, SessionHistoryMessage[]>();
/** The hosted handoff summary: what each run was asked, and its answer once released. */
const SUMMARY = "Odysseus packed the raft; the rope still has to be tarred.";
const summaries: string[] = [];
let summaryHeld: Promise<void> = Promise.resolve();

let host: RuntimeHost | undefined;

beforeAll(async () => {
  if (!executablePath) return;
  const backend: AgentBackend = {
    id: "focus-scripted",
    bridgeToolPrefix: "",
    capabilities: fakeCapabilities({
      resume: false,
      permissions: true,
      askUser: true,
      concurrentSessions: false,
      autonomous: true,
    }),
    listProfiles: () => [{ id: "focus-scripted", label: "Local fixture" }],
    listSessions: async () => [],
    getHistory: async (sessionId) => histories.get(sessionId) ?? [],
    async startTurn({ prompt: contextPrompt, bridge, autonomous }) {
      if (autonomous) {
        summaries.push(contextPrompt);
        await summaryHeld;
        bridge.emit({ type: "text_delta", sessionId: "summary", text: SUMMARY });
        bridge.emit({
          type: "result",
          sessionId: "summary",
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
          costUsd: 0.02,
        });
        return;
      }
      // The host appends admitted budget context; fixture routing uses only
      // the fictional first line while the backend still receives it in full.
      const prompt = contextPrompt.split("\n", 1)[0]!;
      const sessionId = `odysseus-focus-${++sequence}`;
      bridge.emit({ type: "session_info", sessionId, isNew: true });
      if (prompt === "list") {
        replies.set(
          prompt,
          await bridge.askUserList!(`list-${sequence}`, {
            prompt: "Choose raft supplies",
            items: [{ id: "rope", label: "Rope" }],
            scale: [{ label: "Pack" }, { label: "Leave" }],
            allowSkip: false,
            notes: false,
          }),
        );
      } else if (prompt === "rank") {
        replies.set(
          prompt,
          await bridge.askUserRank!(`rank-${sequence}`, {
            prompt: "Order raft supplies",
            items: [
              { id: "rope", label: "Rope" },
              { id: "timber", label: "Timber" },
            ],
          }),
        );
      } else if (prompt === "form") {
        replies.set(
          prompt,
          await bridge.askUserForm!(
            `form-${sequence}`,
            askUserFormSpec({
              prompt: "Record raft supplies",
              nodes: [{ id: "note", kind: "text", prompt: "Supply note", required: true }],
            }),
          ),
        );
      } else {
        const count = prompt === "pending" ? 2 : 1;
        await Promise.all(
          Array.from({ length: count }, async (_, i) => {
            const toolUseId = `write-${sequence}-${i}`,
              path = `notes/raft-${sequence}-${i}.md`,
              input = { file_path: path, content };
            bridge.emit({ type: "tool_use_start", sessionId, toolUseId, toolName: "Write" });
            bridge.emit({
              type: "tool_use_complete",
              sessionId,
              toolUseId,
              toolName: "Write",
              input,
            });
            const decision = await bridge.requestPermission({
              toolUseId,
              toolName: "Write",
              input,
              kind: "command",
              description: "Write the fictional raft note.",
            });
            if (decision.behavior === "allow") await writeFile(resolve(brain, path), content);
            replies.set(toolUseId, { decision: decision.behavior, path });
            bridge.emit({
              type: "tool_result",
              sessionId,
              toolUseId,
              output: `${decision.behavior}: ${path}`,
              isError: decision.behavior === "deny",
            });
          }),
        );
      }
      histories.set(sessionId, [
        { role: "user", content: prompt, toolCalls: [] },
        {
          role: "assistant",
          content: `Completed ${prompt}`,
          toolCalls: [],
        },
      ]);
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
    file: "chat-focus-runtime",
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-chat-focus-",
    client: resolve(import.meta.dir, "fixtures/chat-focus-client.ts"),
    page: '<!doctype html><html class="dark" data-theme="dark"><head><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
    app: {
      backend,
      config: ({ brain, db }) => testServerConfig({ brain, db }),
      observability: createRecordingObservability(),
      turnTimeoutMs: 20_000,
    },
  });
  ({ browser, origin, brain } = host);
}, 180_000);

afterAll(() => host?.close());

async function open(prompt: string): Promise<Page> {
  const context = await browser!.newContext();
  // Keep the real browser offline apart from this one local app.
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  await page.goto(origin);
  await page.waitForFunction("window.__focusFixture?.connected()");
  const composer = page.locator("textarea.bk-composer");
  expect(await composer.count()).toBe(1);
  await composer.fill(prompt);
  await composer.locator("..").locator('[aria-label="Send"]').waitFor();
  await composer.press("Enter");
  return page;
}

async function focus(page: Page) {
  return page.evaluate(() => ({
    tag: document.activeElement?.tagName,
    composer: document.activeElement === document.querySelector("textarea.bk-composer"),
  }));
}
async function completed(page: Page, prompt: string) {
  await page.getByText(`Completed ${prompt}`, { exact: true }).first().waitFor();
  expect((await focus(page)).composer, `active element: ${(await focus(page)).tag}`).toBe(true);
}

describe.skipIf(!executablePath)("mounted public chat decision focus", () => {
  for (const decision of ["allow", "deny"] as const)
    test(`${decision} of the final nonempty Write focuses the real composer after the result`, async () => {
      const page = await open("approval");
      try {
        const card = page.locator("[data-approval-card]");
        await card.waitFor();
        expect(await page.locator("body").textContent()).toContain(content);
        const turn = sequence;
        await card
          .getByRole("button", { name: decision === "allow" ? "Allow" : "Deny", exact: true })
          .click();
        await completed(page, "approval");
        expect(replies.get(`write-${turn}-0`)).toEqual({
          decision,
          path: `notes/raft-${turn}-0.md`,
        });
        const file = resolve(brain, `notes/raft-${turn}-0.md`);
        if (decision === "allow") expect(await readFile(file, "utf8")).toBe(content);
        else expect(existsSync(file)).toBe(false);
      } finally {
        await page.context().close();
      }
    });

  // An answer's focus stays on its delivery status (#910, design §6), which
  // supersedes D37 §6's composer handoff for the four ask cards.
  for (const prompt of ["list", "rank", "form"] as const)
    test(`${prompt} submit moves focus to the answer's status, which reads Answered once the backend has it`, async () => {
      const page = await open(prompt);
      try {
        if (prompt === "list") {
          await page.getByRole("radio", { name: "Pack, Rope", exact: true }).click();
          await page.getByRole("button", { name: "Submit 1", exact: true }).click();
        } else if (prompt === "rank") {
          await page.getByRole("button", { name: "Keep this order", exact: true }).click();
        } else {
          await page.getByRole("textbox", { name: "Supply note", exact: true }).fill(content);
          await page.getByRole("button", { name: "Submit", exact: true }).click();
        }
        await page.locator('[data-answer-delivery="answered"]').waitFor();
        await page.getByText(`Completed ${prompt}`, { exact: true }).first().waitFor();
        const status = await page.evaluate(() => ({
          heading: document.activeElement?.tagName,
          text: document.activeElement?.textContent,
          inStatus: !!document.activeElement?.closest("[data-answer-delivery]"),
        }));
        expect(status).toEqual({ heading: "H4", text: "ANSWERED", inStatus: true });
        const answer = replies.get(prompt);
        expect(answer).toBeDefined();
        if (prompt === "list") expect(answer).toMatchObject({ answers: { rope: "Pack" } });
        if (prompt === "rank")
          expect(answer).toMatchObject({ order: ["rope", "timber"], unchanged: true });
        if (prompt === "form") expect(answer).toMatchObject({ answers: { note: content } });
      } finally {
        await page.context().close();
      }
    });

  for (const first of [0, 1])
    test(`resolving card ${first + 1} keeps the ${first === 0 ? "next" : "previous"} handoff, then the final decision focuses the composer`, async () => {
      const page = await open("pending");
      try {
        const cards = page.locator("[data-approval-card]");
        await cards.nth(1).waitFor();
        const turn = sequence;
        await cards.nth(first).getByRole("button", { name: "Allow", exact: true }).click();
        await page.waitForFunction(
          () => document.querySelectorAll("[data-approval-card]").length === 1,
        );
        const remaining = await page.evaluate(
          () => document.activeElement === document.querySelector("[data-approval-card]"),
        );
        expect(remaining).toBe(true);
        expect((await focus(page)).composer).toBe(false);
        await cards.getByRole("button", { name: "Deny", exact: true }).click();
        await completed(page, "pending");
        expect(replies.get(`write-${turn}-${first}`)).toMatchObject({ decision: "allow" });
        expect(replies.get(`write-${turn}-${1 - first}`)).toMatchObject({ decision: "deny" });
      } finally {
        await page.context().close();
      }
    });
});

describe.skipIf(!executablePath)("the handoff sheet on a hosted server", () => {
  // The counterpart of the local case in local-development-runtime.test.ts (#3139).
  test("asks for the model's summary, says it spends while it runs, and shows it", async () => {
    let release!: () => void;
    summaryHeld = new Promise((done) => (release = done));
    const page = await open("pack the raft");
    try {
      const card = page.locator("[data-approval-card]");
      await card.getByRole("button", { name: "Allow", exact: true }).click();
      await completed(page, "pack the raft");
      await page.evaluate("window.__focusFixture.openHandoff()");
      const sheet = page.getByRole("dialog");
      await sheet.getByText(/^Drafting a summary with .+ · spends$/u).waitFor();
      expect(await sheet.innerText()).not.toContain("No summary:");
      release();
      await sheet.getByText(/^summarized by .+ · \$0\.02$/u).waitFor();
      expect(await sheet.locator("textarea").inputValue()).toBe(SUMMARY);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toContain("Completed pack the raft");
    } finally {
      release();
      await page.context().close();
    }
  });
});
