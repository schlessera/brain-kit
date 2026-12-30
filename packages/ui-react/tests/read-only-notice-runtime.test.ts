import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Page } from "playwright";
import { createRecordingObservability } from "@schlessera/brain-ui-server";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend } from "@schlessera/brain-ui-sdk/server";
import { requireTurnFreeSpace } from "../../ui-server/tests/helpers/turn-free-space.js";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";

// The read-only notice after a real reload (#6762): the public ChatPage in
// real Chrome against the real app, its admission, journal and history. The
// backend is scripted and keyless; every turn fails one write as read-only,
// and says so in the host's own words, which prove nothing.
const executablePath = chromePath("read-only-notice-runtime.test.ts");
const REFUSED =
  "EROFS: read-only file system\n\nIf this write was under workspaces/, the checkout is read-only in this turn: switch on code changes for this session (applies from the next message) or use a managed worktree.";

let host: RuntimeHost | undefined;
const transcripts = new Map<string, SessionHistoryMessage[]>();
/** Whether each turn's worker had a writable `workspaces/`, as the backend was handed it. */
const granted: (boolean | undefined)[] = [];

const backend: AgentBackend = {
  id: "notice-scripted",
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
  listProfiles: () => [{ id: "notice-scripted", label: "Local fixture" }],
  listSessions: async () =>
    [...transcripts.keys()].map((id) => ({
      id,
      title: "The loom",
      createdAt: 1,
      lastActiveAt: 2,
      totalCostUsd: 0,
      numTurns: 1,
    })),
  getHistory: async (sessionId) => structuredClone(transcripts.get(sessionId) ?? []),
  async startTurn({ prompt, bridge, sessionId: resumed, workerSandbox }) {
    granted.push(workerSandbox?.areas.find((area) => area.name === "workspaces")?.mount.writable);
    const sessionId = resumed ?? `penelope-loom-${transcripts.size + 1}`;
    bridge.emit({ type: "session_info", sessionId, isNew: !resumed });
    const transcript = transcripts.get(sessionId) ?? [];
    transcripts.set(sessionId, transcript);
    const call = { id: `edit-${granted.length}`, name: "Edit", input: { file_path: "loom.ts" } };
    const text = `I could not mend it (${granted.length}).`;
    transcript.push({ role: "user", content: prompt.split("\n", 1)[0]!, toolCalls: [] });
    transcript.push({
      role: "assistant",
      content: text,
      toolCalls: [{ ...call, output: REFUSED, isError: true }],
    });
    bridge.emit({
      type: "tool_use_start",
      sessionId,
      toolUseId: call.id,
      toolName: call.name,
    });
    bridge.emit({
      type: "tool_use_complete",
      sessionId,
      toolUseId: call.id,
      toolName: call.name,
      input: call.input,
    });
    bridge.emit({
      type: "tool_result",
      sessionId,
      toolUseId: call.id,
      output: REFUSED,
      isError: true,
    });
    bridge.emit({ type: "text_delta", sessionId, text });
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

beforeAll(async () => {
  if (!executablePath) return;
  host = await startRuntimeHost({
    file: "read-only-notice-runtime.test.ts",
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-notice-",
    client: resolve(import.meta.dir, "fixtures/tracker-runtime-client.ts"),
    seed: async ({ brain }) => requireTurnFreeSpace(brain),
    page: '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
    app: {
      backend,
      observability: createRecordingObservability(),
      turnTimeoutMs: 60_000,
      config: ({ brain, db }) => testServerConfig({ brain, db }),
    },
  });
}, 240_000);
afterAll(() => host?.close());

const settledTurn = (page: Page, n: number) =>
  page.getByText(`I could not mend it (${n}).`).waitFor();
async function send(page: Page, text: string) {
  const composer = page.locator("textarea.bk-composer");
  await composer.fill(text);
  await composer.locator("..").locator('[aria-label="Send"]').waitFor();
  await composer.press("Enter");
  await settledTurn(page, granted.length + 1);
}
/** A page that saw none of the chat's turns start, holding its stored history. */
async function reload(page: Page, sessionId: string, turns: number) {
  await page.reload();
  await page.waitForFunction("window.__trackers?.connected()");
  await page.evaluate(`window.__trackers.resume(${JSON.stringify(sessionId)})`);
  await settledTurn(page, turns);
  // The chat's own setting has been read: from here a missing notice is a decision, not a wait.
  await page.waitForFunction(
    "document.querySelector('button[aria-label^=\"Chat policy:\"]') !== null",
  );
  await page.waitForTimeout(500);
}
/** The setting's route, as another device uses it. */
async function allowElsewhere(sessionId: string, enabled: boolean) {
  const response = await fetch(`${host!.origin}/api/sessions/${sessionId}/code-changes`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: host!.origin },
    body: JSON.stringify({ enabled }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
}
const notices = (page: Page) =>
  page.evaluate(
    "[...document.querySelectorAll('[data-read-only-notice]')].map((el) => el.dataset.readOnlyNotice)",
  ) as Promise<string[]>;

describe.skipIf(!executablePath)("the read-only notice after a reload", () => {
  test("a reloaded chat judges its latest turn by what the host recorded at admission", async () => {
    const context = await host!.browser.newContext({ viewport: { width: 1280, height: 800 } });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === host!.origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    const workspaces = join(host!.brain, "workspaces");
    mkdirSync(workspaces, { recursive: true });
    try {
      await page.goto(host!.origin);
      await page.waitForFunction("window.__trackers?.connected()");
      await send(page, "Mend the loom.");
      const sessionId = (await page.evaluate("window.__trackers.activeSessionId()")) as string;

      await reload(page, sessionId, 1);
      expect(await notices(page), "RELOADED_READ_TURN_KEEPS_ITS_NOTICE").toEqual(["offered"]);
      await page.getByRole("button", { name: "Allow changes" }).waitFor();

      // Another device allows changes: the turn still started read only, and
      // the notice says that the next message can change code.
      await allowElsewhere(sessionId, true);
      await reload(page, sessionId, 1);
      expect(await notices(page), "REMOTE_CHOICE_NEVER_MOVES_THE_TURN").toEqual(["allowed"]);

      // A turn that could change repositories failed for another reason,
      // whatever its tool prints and whatever the setting is by now.
      await send(page, "Mend it again.");
      await allowElsewhere(sessionId, false);
      await reload(page, sessionId, 2);
      expect(await notices(page), "RELOADED_CHANGE_TURN_OFFERS_NOTHING").toEqual([]);

      // Changes were asked for and the host had no workspaces/ to give: the switch is no remedy.
      await allowElsewhere(sessionId, true);
      rmSync(workspaces, { recursive: true });
      await reload(page, sessionId, 2);
      await send(page, "And once more.");
      await allowElsewhere(sessionId, false);
      await reload(page, sessionId, 3);
      expect(await notices(page), "WITHHELD_ACCESS_OFFERS_NOTHING").toEqual([]);
      expect(granted, "EACH_TURN_RAN_WITH_THE_ACCESS_IT_WAS_JUDGED_BY").toEqual([
        false,
        true,
        false,
      ]);
    } finally {
      await context.close();
    }
  }, 120_000);
});
