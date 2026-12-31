import { fakeCapabilities } from "../../ui-server/tests/helpers/fake-backend.js";
import { chromePath, startRuntimeHost, type RuntimeHost } from "./fixtures/runtime-host";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Browser, Page } from "playwright";
import { until } from "../../../tests/helpers/until";
import { createRecordingObservability } from "@schlessera/brain-ui-server";
import { testServerConfig } from "../../ui-server/tests/helpers/test-config.js";
import { expectRanGoverned } from "../../ui-server/tests/helpers/governed-turn.js";
import { SENTINEL, summary } from "../../ui-server/tests/helpers/compute-host-fixture.js";
import { createBoatProvider } from "../../compute-boat/src/provider.js";
import { fakeBoat } from "../../compute-boat/tests/helpers/fake-boat.js";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import type { AgentBackend, StartTurnRequest } from "@schlessera/brain-ui-sdk/server";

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
/** Prompts of turns whose host requests share one tool ID (#6832). */
const SHARED = "Check the ship:";
/** Each command such a turn asked about, with the owner's decision. */
const shared: Array<[command: string, behavior: string]> = [];
/** A prompt whose reply stops half way until the test lets it finish. */
const HALVES = "Report in two parts:";
let finishReply = Promise.withResolvers<void>();
/** A reply that stops part way, and the next message in its chat, whose
 * request waits before the backend saves anything of that turn. */
const LANDFALL = "Report the landfall";
const NEXT_LEG = "Ask before the next leg:";

/** A prompt whose reply has one step saved before it asks. The backend adds the
 * call to that step only when the chat's next turn starts. */
const STEPS = "Stow the oars, then ask:";
const unsavedCalls = new Map<string, () => void>();

/** A prompt whose reply is written in stages that the test starts. Nothing is
 * saved before the last one. */
const STAGES = "Row home in stages:";
let stages: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];

/** A prompt whose turn asks the real compute host for a run, on a fake vendor. */
const SURVEY = "Survey the coast";
const surveys: string[] = [];
/** The latest such turn as the host started it. */
let surveyTurn: StartTurnRequest | undefined;
/** What the owner answered to each request of a `NEXT_LEG` turn. */
const legs: Array<{ permission: unknown; answer: unknown }> = [];
const vendor = { now: Date.now() };
const boat = fakeBoat({ apiKey: SENTINEL, now: () => vendor.now });
const boatProvider = createBoatProvider({
  now: () => vendor.now,
  sleep: async (ms) => {
    vendor.now += ms;
  },
});

let host: RuntimeHost | undefined;

beforeAll(async () => {
  if (!executablePath) return;
  const backend: AgentBackend = {
    // The host offers compute to its own backends' governed turns only.
    id: "pi",
    bridgeToolPrefix: "",
    capabilities: fakeCapabilities({ permissions: true, askUser: true }),
    listProfiles: () => [{ id: "pi", label: "Local fixture" }],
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
    async startTurn(request) {
      const { prompt: contextPrompt, bridge, sessionId: resumed } = request;
      // Route the fixture command independently of appended host budget context.
      const prompt = contextPrompt.split("\n", 1)[0]!;
      const sessionId = resumed ?? `odysseus-recovery-${++sequence}`;
      bridge.emit({ type: "session_info", sessionId, isNew: !resumed });
      const transcript = transcripts.get(sessionId) ?? [];
      transcripts.set(sessionId, transcript);
      const end = () =>
        bridge.emit({
          type: "result",
          sessionId,
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
      if (prompt.startsWith(NEXT_LEG)) {
        const id = `leg-${sequence}-${transcript.length}`;
        const [permission, answer] = await Promise.all([
          prompt.includes("approval") &&
            bridge.requestPermission({
              toolUseId: `${id}-wax`,
              toolName: "Bash",
              input: { command: "stow --anchor" },
              kind: "command",
              description: "Stow the anchor.",
            }),
          prompt.includes("question") &&
            bridge.askUser!(id, [
              {
                question: "Which harbour first?",
                header: "Harbour",
                multiSelect: false,
                options: [
                  { label: "Pylos", description: "Nestor's court" },
                  { label: "Sparta", description: "Menelaus" },
                ],
              },
            ]),
        ]);
        legs.push({ permission: permission && permission.behavior, answer });
        const text = "The next leg is set.";
        transcript.push(
          { role: "user", content: prompt, toolCalls: [] },
          { role: "assistant", content: text, toolCalls: [] },
        );
        bridge.emit({ type: "text_delta", sessionId, text });
        end();
        return;
      }
      unsavedCalls.get(sessionId)?.();
      transcript.push({ role: "user", content: prompt, toolCalls: [] });
      if (prompt.startsWith(STEPS)) {
        const id = `steps-${sequence}`;
        const saved: SessionHistoryMessage = {
          role: "assistant",
          content: "The oars are stowed.",
          toolCalls: [],
        };
        transcript.push(saved);
        bridge.emit({ type: "text_delta", sessionId, text: saved.content });
        const input = { command: "seal --hatch" };
        const { behavior } = await bridge.requestPermission({
          toolUseId: id,
          toolName: "Bash",
          input,
          kind: "command",
          description: "Seal the hatch.",
        });
        const isError = behavior !== "allow";
        const output = isError ? "Denied by user" : "Hatch sealed.";
        bridge.emit({ type: "tool_result", sessionId, toolUseId: id, output, isError });
        unsavedCalls.set(sessionId, () => {
          saved.toolCalls = [{ id, name: "Bash", input, output, isError }];
        });
        end();
        return;
      }
      if (prompt.startsWith(LANDFALL)) {
        bridge.emit({ type: "text_delta", sessionId, text: "Land lies" });
        await finishReply.promise;
        transcript.push({ role: "assistant", content: "Land lies ahead.", toolCalls: [] });
        bridge.emit({ type: "text_delta", sessionId, text: " ahead." });
        end();
        return;
      }
      if (prompt.startsWith(STAGES)) {
        const id = `${sessionId}-log`;
        const input = { file_path: "log.md" };
        const say = (text: string) => bridge.emit({ type: "text_delta", sessionId, text });
        const step = (content: string): SessionHistoryMessage => ({
          role: "assistant",
          content,
          toolCalls: [],
        });
        const read = { sessionId, toolUseId: id, toolName: "Read" };
        bridge.emit({ type: "tool_use_start", ...read });
        bridge.emit({ type: "tool_use_complete", ...read, input });
        bridge.emit({ type: "tool_result", ...read, output: "Calm seas.", isError: false });
        say("Cast off at dawn. ");
        await stages[0]!.promise;
        say("Row past the rocks. ");
        await stages[1]!.promise;
        say("Count the oars, wake the crew and wax every rope. ");
        // The text of this stage is not saved yet.
        transcript.push(
          { ...step(""), toolCalls: [{ id, name: "Read", input, output: "Calm seas." }] },
          // Some backends name the turn on its last saved step only.
          { ...step("Cast off at dawn. Row past the rocks. "), turnId: request.turnId },
        );
        await stages[2]!.promise;
        transcript.push(step("Count the oars, wake the crew and wax every rope. "));
        end();
        return;
      }
      if (prompt.startsWith(SURVEY)) {
        surveyTurn = request;
        // Like a real backend, the call is saved as the model made it, before
        // it runs. The host builds the card.
        const id = `survey-${sequence}`;
        const input = {
          provider: "boat-small",
          argv: ["write", "out/log.txt", "Ithaca in sight"],
          source: ["notes/survey.md"],
          artifacts: [{ path: "out/log.txt" }],
        };
        const call: SessionHistoryMessage["toolCalls"][number] = {
          id,
          name: "brain_compute_run",
          input,
        };
        bridge.emit({ type: "tool_use_start", sessionId, toolUseId: id, toolName: call.name });
        bridge.emit({
          type: "tool_use_complete",
          sessionId,
          toolUseId: id,
          toolName: call.name,
          input,
        });
        transcript.push({ role: "assistant", content: "", toolCalls: [call] });
        if (!bridge.compute) throw new Error("The host offers this turn no compute");
        const result = await bridge.compute({
          tool: "brain_compute_run",
          input,
          toolUseId: id,
        });
        call.output = result.ok ? "The survey has begun." : "The survey was refused.";
        surveys.push(result.ok ? "started" : result.error.code);
        bridge.emit({
          type: "tool_result",
          sessionId,
          toolUseId: id,
          output: call.output,
          isError: !result.ok,
        });
        const text = `Completed ${prompt}`;
        transcript.push({ role: "assistant", content: text, toolCalls: [] });
        bridge.emit({ type: "text_delta", sessionId, text });
        bridge.emit({
          type: "result",
          sessionId,
          outcome: "success",
          durationMs: 0,
          numTurns: 1,
          isError: false,
        });
        return;
      }
      const reused = prompt.startsWith(SHARED);
      const toolUseId = reused ? "ship-check" : `wax-${sequence}`;
      const command = reused ? prompt.slice(SHARED.length + 1) : "seal --ears crew";
      // This backend saves such a turn's reply only when it saves the next one.
      if (reused)
        bridge.emit({ type: "text_delta", sessionId, text: "Looking over the ship.\n\n" });
      const decision = await bridge.requestPermission({
        toolUseId,
        toolName: "Bash",
        input: { command },
        kind: "command",
        description: reused ? "Check the ship." : "Seal the crew's ears with wax.",
      });
      decisions.set(toolUseId, decision.behavior);
      if (reused) shared.push([command, decision.behavior]);
      // The tool ran (or was refused), and every connection hears it.
      bridge.emit({
        type: "tool_result",
        sessionId,
        toolUseId,
        output: decision.behavior === "allow" ? "Ears sealed." : "Denied by user",
        isError: decision.behavior !== "allow",
      });
      const halves = prompt.startsWith(HALVES);
      if (halves) {
        bridge.emit({ type: "text_delta", sessionId, text: "The first part. " });
        await finishReply.promise;
      }
      const text = halves ? "The second part." : `Completed ${prompt}`;
      if (!reused)
        transcript.push({
          role: "assistant",
          content: halves ? `The first part. ${text}` : text,
          toolCalls: [],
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
  host = await startRuntimeHost({
    file: "approval-recovery-runtime",
    executablePath,
    packages: ["ui-react", "ui-server", "core"],
    scratchPrefix: "odysseus-approval-recovery-",
    // A governed turn needs a brain with no dependency link (#6216).
    linkDependencies: false,
    seed: ({ brain }) =>
      writeFile(resolve(brain, "notes/survey.md"), "Keep the Bear on the left hand.\n"),
    client: resolve(import.meta.dir, "fixtures/approval-recovery-client.ts"),
    page: '<!doctype html><html class="dark" data-theme="dark"><head><link rel="stylesheet" href="/kit.css"><link rel="stylesheet" href="/app.css"><style>html,body,#app{height:100%;margin:0}#app{display:flex;flex-direction:column}</style></head><body><div id="app"></div><script type="module" src="/client.js"></script></body></html>',
    app: {
      backend,
      config: ({ brain, db }) =>
        testServerConfig({ brain, db }, { BRAIN_UI_COMPUTE_KEYS: "boat=BOAT_CI_KEY" }),
      computeOverrides: {
        readConfig: async () => ({ ok: true, config: summary() }),
        credential: (name) => (name === "BOAT_CI_KEY" ? SENTINEL : undefined),
        serviceOptions: {
          registry: {
            boat: {
              load: async () => ({ provider: boatProvider, keyEnv: "BRAIN_COMPUTE_BOAT_API_KEY" }),
            },
          },
          fetch: boat.fetch,
          callTimeoutMs: 5_000,
          lockWaitMs: 2_000,
          clock: { now: () => vendor.now },
        },
        driver: { initialDelayMs: 5, maxDelayMs: 20 },
      },
      observability: createRecordingObservability(),
      // A turn waits here for a second page to act, so the limit only stops a hang.
      turnTimeoutMs: 120_000,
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
  test("#6832 a running reply that missed text shows its saved text and what is not saved", async () => {
    const context = await localContext();
    stages = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    try {
      const page = await context.newPage();
      const wire = await cuttable(page);
      await page.goto(origin);
      await connected(page);
      await send(page, STAGES);
      await page.getByText("Cast off at dawn.", { exact: false }).first().waitFor();
      await wire.leave();
      stages[0]!.resolve();
      await wire.back();
      await page.waitForFunction("window.__recoveryFixture.settled()");
      stages[1]!.resolve();
      await page.getByText("Count the oars, wake the crew", { exact: false }).first().waitFor();
      await wire.leave();
      const before = wire.replays();
      await wire.back();
      await until(() => wire.replays() > before, "the saved reply to arrive");
      await page.waitForFunction("window.__recoveryFixture.settled()");
      const { text } = await transcript(page);
      for (const said of ["Cast off at dawn.", "Row past the rocks.", "Count the oars, wake"])
        expect([said, text.split(said).length - 1], "SAVED_ONCE").toEqual([said, 1]);
      expect(
        await page.evaluate<number>("window.__recoveryFixture.streaming()"),
        "STILL_RUNNING",
      ).toBe(1);
    } finally {
      for (const waiting of stages) waiting.resolve();
      await context.close();
    }
  }, 120_000);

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

  /** Route the page's sockets so that a test can cut them and hold them off. */
  async function cuttable(page: Page) {
    let away = false;
    let cut = () => {};
    let replays = 0;
    await page.routeWebSocket(/\/ws(\?.*)?$/, (route) => {
      if (away) return void route.close({ code: 1006 });
      const upstream = route.connectToServer();
      cut = () => {
        void route.close({ code: 1006 });
        void upstream.close();
      };
      route.onMessage((message) => upstream.send(message));
      upstream.onMessage((message) => {
        route.send(message);
        // The host names the running turn after the whole history.
        if (String(message).includes("Session in progress")) replays++;
      });
    });
    return {
      replays: () => replays,
      leave: async () => {
        away = true;
        cut();
        await page.waitForFunction("!window.__recoveryFixture.connected()");
      },
      back: async () => {
        away = false;
        await connected(page);
      },
    };
  }

  async function send(page: Page, text: string) {
    const composer = page.locator("textarea.bk-composer");
    await composer.fill(text);
    await composer.locator("..").locator('[aria-label="Send"]').waitFor();
    await composer.press("Enter");
  }

  const localContext = async () => {
    const context = await browser!.newContext();
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    return context;
  };

  /**
   * A second chat that is waiting too. With two running chats the host sends
   * no connect snapshot, so a returning page gets history, then the pending
   * request, then the status that names the running turn.
   */
  async function waitingPeer() {
    const context = await localContext();
    const page = await context.newPage();
    await page.goto(origin);
    await connected(page);
    await send(page, "Watch for Charybdis");
    const card = page.locator("[data-approval-card]").filter({ hasText: "seal --ears" });
    await card.waitFor();
    return async () => {
      await card.getByRole("button", { name: "Deny", exact: true }).press("Enter");
      await page.getByText("Completed Watch for Charybdis", { exact: true }).waitFor();
      await context.close();
    };
  }

  for (const requests of ["question", "approval", "approval and question"]) {
    test(`#6832 a later turn's ${requests} follows the reply that ended while the page was away`, async () => {
      const context = await localContext();
      const from = legs.length;
      try {
        const page = await context.newPage();
        const wire = await cuttable(page);
        await page.goto(origin);
        await connected(page);
        finishReply = Promise.withResolvers();
        await send(page, `${LANDFALL}, ${requests}`);
        await page.getByText("Land lies", { exact: true }).waitFor();
        const other = await context.newPage();
        await other.goto(origin);
        await connected(other);
        const endPeer = await waitingPeer();
        await wire.leave();
        // Another page sends the next message, whose turn saves nothing yet.
        finishReply.resolve();
        await other.getByText("ahead.").waitFor();
        await send(other, `${NEXT_LEG} ${requests}`);
        const waiting = (on: Page) =>
          requests.includes("question")
            ? on.getByRole("radio", { name: /Pylos/ })
            : on.locator("[data-approval-card]");
        await waiting(other).waitFor();

        await wire.back();
        await waiting(page).waitFor();
        await page.waitForFunction("window.__recoveryFixture.settled()");
        const { text } = await transcript(page);
        expect(text.split("Land lies").length - 1, "ONE_EARLIER_REPLY").toBe(1);
        expect(text, "SAVED_REPLY").toContain("Land lies ahead.");
        const request = requests.includes("question") ? "Which harbour first?" : "stow --anchor";
        expect(await waiting(page).count(), "ONE_CARD").toBe(1);
        expect(text.indexOf(request), "CARD_BELOW_REPLY").toBeGreaterThan(
          text.indexOf("Land lies ahead."),
        );
        expect(
          await page.evaluate<number>("window.__recoveryFixture.streaming()"),
          "NO_STALE_STREAM",
        ).toBe(0);
        if (requests.includes("approval"))
          await page.getByRole("button", { name: "Allow", exact: true }).press("Enter");
        if (requests.includes("question")) {
          await waiting(page).press("Space");
          await page.getByRole("button", { name: "Submit", exact: true }).press("Enter");
        }
        await page.getByText("The next leg is set.", { exact: true }).waitFor();
        expect(legs.slice(from), "OWN_ANSWER").toMatchObject([
          {
            permission: requests.includes("approval") && "allow",
            answer: requests.includes("question") && {
              answers: { "Which harbour first?": "Pylos" },
            },
          },
        ]);
        expect((await transcript(page)).text.split("Land lies").length - 1, "STILL_ONE").toBe(1);
        await endPeer();
      } finally {
        finishReply.resolve();
        // A case that failed leaves no turn waiting for the next one.
        host!.app!.cancelActiveTurns();
        await context.close();
      }
    }, 120_000);
  }

  for (const choice of ["Allow", "Deny"] as const) {
    test(`#6832 after a disconnect the page shows and answers the current turn's request, ${choice}`, async () => {
      const context = await localContext();
      const from = shared.length;
      try {
        const page = await context.newPage();
        const wire = await cuttable(page);
        await page.goto(origin);
        await connected(page);
        await send(page, `${SHARED} count --oars`);
        const card = page.locator("[data-approval-card]");
        await card.waitFor();
        const endPeer = await waitingPeer();
        await wire.leave();

        // Another page ends that turn and starts the next one, whose request
        // comes under the same ID.
        const other = await context.newPage();
        await other.goto(origin);
        await connected(other);
        const theirs = other.locator("[data-approval-card]");
        await theirs.getByRole("button", { name: "Deny", exact: true }).press("Enter");
        await other.getByText(`Completed ${SHARED} count --oars`, { exact: true }).waitFor();
        await send(other, `${SHARED} read --chart`);
        await theirs.filter({ hasText: "read --chart" }).waitFor();
        expect(shared.slice(from)).toEqual([["count --oars", "deny"]]);

        await wire.back();
        await card.filter({ hasText: "read --chart" }).waitFor();
        expect(await card.count(), "ONE_CURRENT_CARD").toBe(1);
        const button = page.getByRole("button", { name: choice, exact: true });
        expect(await button.count(), "ONE_CONTROL").toBe(1);
        await button.press("Enter");
        await page.getByText(`Completed ${SHARED} read --chart`, { exact: true }).waitFor();
        expect(shared.slice(from), "OWN_ANSWER").toEqual([
          ["count --oars", "deny"],
          ["read --chart", choice === "Allow" ? "allow" : "deny"],
        ]);
        expect(await card.count()).toBe(0);
        await endPeer();
      } finally {
        await context.close();
      }
    }, 120_000);

    test(`#6832 a reply that follows a restored approval stays one reply, ${choice}`, async () => {
      const context = await localContext();
      try {
        const page = await context.newPage();
        const wire = await cuttable(page);
        await page.goto(origin);
        await connected(page);
        const prompt = `${HALVES} the Sirens, ${choice}`;
        finishReply = Promise.withResolvers();
        await send(page, prompt);
        await page.locator("[data-approval-card]").waitFor();
        const endPeer = await waitingPeer();
        await page.reload();
        await connected(page);
        await page.locator("[data-restored-approval]").waitFor();
        await page.getByRole("button", { name: choice, exact: true }).press("Enter");
        await page.getByText("The first part.", { exact: false }).first().waitFor();
        const sessionId = await page.evaluate<string>("window.__recoveryFixture.activeSessionId()");
        await wire.leave();
        // The turn ends and is saved while the page is away.
        finishReply.resolve();
        await until(
          () => transcripts.get(sessionId)?.at(-1)?.role === "assistant",
          "the reply to be saved",
        );
        await wire.back();
        await page.getByText("The second part.", { exact: false }).first().waitFor();
        expect((await transcript(page)).text.split("The first part.").length - 1, "ONE_REPLY").toBe(
          1,
        );
        await endPeer();
      } finally {
        await context.close();
      }
    }, 120_000);

    test(`#6832 a decided approval is drawn once when its step is saved during the next turn, ${choice}`, async () => {
      const context = await localContext();
      try {
        const page = await context.newPage();
        const wire = await cuttable(page);
        await page.goto(origin);
        await connected(page);
        finishReply = Promise.withResolvers();
        await send(page, `${STEPS} ${choice}`);
        await page.locator("[data-approval-card]").waitFor();
        const endPeer = await waitingPeer();
        await page.reload();
        await connected(page);
        await page.locator("[data-restored-approval]").waitFor();
        await page.getByRole("button", { name: choice, exact: true }).press("Enter");
        const output = choice === "Allow" ? "Hatch sealed." : "Denied by user";
        const calls = () => page.evaluate("window.__recoveryFixture.calls('Bash')");
        await page.waitForFunction(
          (text) =>
            (
              window as unknown as {
                __recoveryFixture: { calls(name: string): [string, string | null][] };
              }
            ).__recoveryFixture.calls("Bash")[0]?.[1] === text,
          output,
        );
        await send(page, `${LANDFALL} after ${choice}`);
        await page.getByText("Land lies", { exact: true }).waitFor();
        for (let i = 0; i < 2; i++) {
          await wire.leave();
          await wire.back();
          await page.waitForFunction("window.__recoveryFixture.settled()");
          expect(await calls(), "ONE_CALL").toEqual([["complete", output]]);
          expect(await page.locator("[data-tool-call]").count(), "ONE_CARD_DRAWN").toBe(1);
        }
        finishReply.resolve();
        await page.getByText("Land lies ahead.", { exact: true }).waitFor();
        const { text } = await transcript(page);
        expect(text.split("The oars are stowed.").length - 1, "ONE_STEP").toBe(1);
        expect(await calls(), "STILL_ONE_CALL").toEqual([["complete", output]]);
        await endPeer();
      } finally {
        finishReply.resolve();
        await context.close();
      }
    }, 120_000);

    test(`#6832 a waiting compute run is one call after a reload and holds its result, ${choice}`, async () => {
      const context = await localContext();
      const from = surveys.length;
      try {
        const page = await context.newPage();
        await page.goto(origin);
        await connected(page);
        await send(page, `${SURVEY}, ${choice}`);
        const card = page.locator("[data-approval-card]");
        await card.waitFor();
        const endPeer = await waitingPeer();
        const calls = () => page.evaluate("window.__recoveryFixture.calls('brain_compute_run')");
        for (let i = 0; i < 2; i++) {
          await page.reload();
          await connected(page);
          await page.locator("[data-restored-approval]").waitFor();
          expect(await calls(), "ONE_CALL_WAITING").toEqual([["pending_approval", null]]);
          expect(await card.count()).toBe(1);
        }
        expect(await card.textContent(), "HOST_CARD").toContain("notes/survey.md");
        expect(surveys.length, "NOTHING_RUNS_UNASKED").toBe(from);
        expectRanGoverned(surveyTurn, "SURVEY_TURN_GOVERNED");
        await page.getByRole("button", { name: choice, exact: true }).press("Enter");
        await page.getByText(`Completed ${SURVEY}, ${choice}`, { exact: true }).waitFor();
        const output = choice === "Allow" ? "The survey has begun." : "The survey was refused.";
        expect(surveys.slice(from), "HOST_DECIDES").toEqual([
          choice === "Allow" ? "started" : "policy_denied",
        ]);
        expect(await calls(), "ONE_CALL_DONE").toEqual([["complete", output]]);
        await page.reload();
        await connected(page);
        await page.getByText(`Completed ${SURVEY}, ${choice}`, { exact: true }).waitFor();
        expect(await calls(), "ONE_CALL_SAVED").toEqual([["complete", output]]);
        await endPeer();
      } finally {
        await context.close();
      }
    }, 120_000);
  }
});
