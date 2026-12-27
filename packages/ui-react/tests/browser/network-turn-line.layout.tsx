/**
 * What a turn did on the network is one line at that turn (#6570). A standing
 * grant can allow a hundred connections in a turn; one row each, below the last
 * message, pushed the conversation off a phone's screen while the turn ran.
 *
 * The real ChatPage, connection, decoder, handlers and store; only the
 * network is scripted.
 */
import { expect, test, type TestContext } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import type { ServerToolResolution } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { installFaultNetwork } from "./offline/fault-network.ts";

const SESSION = "ithaca-voyage";
const EARLIER = "turn-ithaca-6";
const TURN = "turn-ithaca-7";
const SITES = [
  "ithaca.example",
  "pylos.example",
  "sparta.example",
  "ogygia.example",
  "aeaea.example",
  "phaeacia.example",
];
const ANSWER = "Pylos confirms berths for twelve ships.";
const PARAGRAPH = "The harbour master answered before the evening tide, and the berths are held. ";

const frame = () =>
  new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

/** An earlier turn that used the network, and a prompt after it. */
const HISTORY: object[] = [
  { role: "user", content: "Which harbours can take the fleet?", toolCalls: [] },
  {
    role: "assistant",
    turnId: EARLIER,
    content: `Three can.\n\n${`${PARAGRAPH.repeat(4)}\n\n`.repeat(4)}`,
    toolCalls: [],
  },
  { role: "user", content: "Before autumn?", toolCalls: [] },
];

async function openChat(ctx: TestContext, width: number, history = HISTORY) {
  const before = { width: innerWidth, height: innerHeight };
  const outer = await commands.formViewport(width, 800);
  await page.viewport(width, 800);
  const net = installFaultNetwork({
    routes: () =>
      Response.json({
        entries: [],
        providers: [],
        backends: {},
        slugs: {},
        models: [],
        sessions: [],
      }),
  });
  const ui = createBrainUiRoot({ storage: null, request: net.request });
  const style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const renderer = createRoot(host);
  ctx.onTestFinished(async () => {
    flushSync(() => renderer.unmount());
    ui.dispose();
    localStorage.removeItem("brain-ui:notice-client");
    net.restore();
    host.remove();
    style.remove();
    await page.viewport(before.width, before.height);
    await commands.formViewport(outer.width - 100, outer.height - 120);
  });
  ui.connection.connect();
  await expect.poll(() => net.socket()?.readyState).toBe(1);
  ui.stores.chat.getState().setActiveSession(SESSION);
  const socket = net.socket()!;
  socket.deliver({
    type: "session_history",
    sessionId: SESSION,
    messages: history,
  });
  socket.deliver({ type: "status", sessionId: SESSION, status: "idle" });
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <ChatPage />
      </BrainUiProvider>,
    ),
  );
  await frame();

  let connections = 0;
  const scroller = host.querySelector<HTMLElement>("[data-reading-column]")!.parentElement!;
  return {
    host,
    scroller,
    say: (text: string) =>
      socket.deliver({ type: "text_delta", sessionId: SESSION, turnId: TURN, text }),
    think: () =>
      socket.deliver({ type: "status", sessionId: SESSION, turnId: TURN, status: "thinking" }),
    settle() {
      socket.deliver({
        type: "result",
        sessionId: SESSION,
        turnId: TURN,
        durationMs: 900,
        numTurns: 1,
        isError: false,
        outcome: "success",
      });
      socket.deliver({ type: "status", sessionId: SESSION, turnId: TURN, status: "idle" });
    },
    /** `count` connections a standing grant allowed, round the six sites. */
    connect(count: number, turnId = TURN, over: Partial<ServerToolResolution> = {}) {
      for (let i = 0; i < count; i++)
        socket.deliver({
          type: "tool_resolution",
          sessionId: SESSION,
          turnId,
          toolUseId: `connection-${++connections}`,
          outcome: "granted",
          grantedByGrant: true,
          networkScope: "session",
          host: SITES[i % SITES.length],
          ...over,
        });
    },
    /** A card the reader leaves open until it settles with `outcome`. */
    settleCard(outcome: Partial<ServerToolResolution>, at: string) {
      const toolUseId = `card-${++connections}`;
      ui.stores.chat
        .getState()
        .requestToolApproval(
          SESSION,
          toolUseId,
          "Network",
          { host: at, port: 443, method: "GET", protocol: "https:" },
          `Allow GET to ${at}?`,
          "command",
          false,
          TURN,
          undefined,
          {
            origin: `https://${at}:443`,
            revision: "rev-1",
            network: { transport: "http", scheme: "https", host: at, port: 443, scopes: ["once"] },
          },
        );
      socket.deliver({
        type: "tool_resolution",
        sessionId: SESSION,
        turnId: TURN,
        toolUseId,
        outcome: "denied",
        ...outcome,
      });
    },
    deliver: (message: object) => socket.deliver(message as never),
    /** What a browser that never had scroll anchoring does. */
    dropScrollAnchoring() {
      const rule = ":has(> [data-reading-column]) { overflow-anchor: none; }";
      style.append(rule);
      expect(getComputedStyle(scroller).overflowAnchor).toBe("none");
    },
    lines: () => [...host.querySelectorAll<HTMLElement>("[data-kit-network-turn]")],
    /** The transcript row whose words hold `text`. */
    row: (text: string) =>
      [...host.querySelectorAll<HTMLElement>("[data-arrival-key]")].find((r) =>
        r.textContent?.includes(text),
      )!,
    /** The painted box of `text` itself. */
    words(text: string) {
      const walk = document.createTreeWalker(scroller, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode(); node; node = walk.nextNode()) {
        const at = node.textContent!.lastIndexOf(text);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + text.length);
        return range.getBoundingClientRect();
      }
      throw new Error(`"${text}" is not in the transcript`);
    },
  };
}

const button = (line: HTMLElement) => line.querySelector<HTMLElement>("[aria-expanded]")!;
/** The line's words as drawn at this width. */
const drawn = (line: HTMLElement) => button(line).innerText.replace(/\s+/g, " ").trim();

for (const width of [320, 1280]) {
  const noun = width === 320 ? "" : "connections ";

  test(`${width}: a hundred connections in a running turn leave the newest words right above the composer`, async (ctx) => {
    const chat = await openChat(ctx, width);
    chat.think();
    chat.say(ANSWER);
    await expect.poll(() => chat.host.textContent).toContain(ANSWER);
    await frame();
    const under = () => chat.scroller.getBoundingClientRect().bottom - chat.words(ANSWER).bottom;
    const underBefore = under();
    chat.connect(1);
    await frame();
    const words = chat.words(ANSWER);
    const scrollTop = chat.scroller.scrollTop;
    chat.connect(49);
    await frame();
    chat.connect(50);
    await frame();

    expect(chat.words(ANSWER).top, "the newest words are on screen").toBeGreaterThan(0);
    expect(under(), "with nothing new under them").toBe(underBefore);
    expect(chat.words(ANSWER).top, "more connections move no text").toBe(words.top);
    expect(chat.scroller.scrollTop, "or the transcript").toBe(scrollTop);
    const [line, ...others] = chat.lines();
    expect(others, "one line, however many connections").toEqual([]);
    expect(drawn(line!)).toBe(`Network · 100 ${noun}allowed · 6 sites`);
    expect(button(line!).getBoundingClientRect().height).toBe(44);
    expect(chat.scroller.scrollWidth).toBe(chat.scroller.clientWidth);
    const live = '[role="status"], [role="alert"], [role="log"], [aria-live]';
    expect(line!.closest(live), "no live region announces the line").toBeNull();
    expect(line!.querySelector(live), "and nothing in it is one").toBeNull();
  });

  test(`${width}: a turn's line sits under its header, stays there when it settles, and keeps its own count`, async (ctx) => {
    const chat = await openChat(ctx, width);
    chat.connect(3, EARLIER);
    chat.think();
    chat.say(ANSWER);
    await expect.poll(() => chat.host.textContent).toContain(ANSWER);
    chat.connect(150);
    await frame();

    const place = () => {
      const row = chat.row(ANSWER);
      const line = row.querySelector<HTMLElement>("[data-kit-network-turn]")!;
      return {
        fromTop: line.getBoundingClientRect().top - row.getBoundingClientRect().top,
        toWords: chat.words(ANSWER).top - line.getBoundingClientRect().bottom,
        text: drawn(line),
      };
    };
    const running = place();
    expect(running.toWords, "above the answer").toBeGreaterThanOrEqual(0);
    expect(running.text).toBe(`Network · 150 ${noun}allowed · 6 sites`);
    chat.settle();
    await frame();
    expect(place(), "the same place and words once settled").toEqual(running);

    const earlier = chat.row("Three can.").querySelector<HTMLElement>("[data-kit-network-turn]")!;
    expect(drawn(earlier), "the earlier turn keeps its own").toBe(
      `Network · 3 ${noun}allowed · 3 sites`,
    );
    expect(chat.lines()).toHaveLength(2);
  });

  test(`${width}: a refused connection among fifty allowed ones is on the closed line`, async (ctx) => {
    const chat = await openChat(ctx, width);
    chat.think();
    chat.say(ANSWER);
    await expect.poll(() => chat.host.textContent).toContain(ANSWER);
    chat.connect(50);
    chat.settleCard({ outcome: "denied" }, "troy.example");
    await frame();
    const line = chat.lines()[0]!;
    expect(drawn(line)).toBe(
      width === 320
        ? "Network · 50 allowed 1 denied"
        : "Network · 50 connections allowed · 6 sites 1 denied",
    );
    expect(button(line).getAttribute("aria-expanded")).toBe("false");
    const denied = chat.words("1 denied");
    expect(denied.right).toBeLessThanOrEqual(button(line).getBoundingClientRect().right);

    chat.settleCard({ outcome: "expired", expiryCause: "operation_cancelled" }, "troy.example");
    await frame();
    expect(drawn(line)).toContain("2 exceptions");
    await userEvent.click(button(line));
    const outcomes = [...line.querySelectorAll<HTMLElement>("[data-network-turn-outcome]")];
    expect(outcomes.map((row) => row.innerText.trim())).toEqual([
      "Denied · troy.example",
      "Withdrawn · troy.example",
    ]);
  });

  test(`${width}: opening the line at the bottom leaves it under the finger, and it stays open`, async (ctx) => {
    const chat = await openChat(ctx, width);
    chat.think();
    chat.say(ANSWER);
    await expect.poll(() => chat.host.textContent).toContain(ANSWER);
    chat.connect(12);
    // An older host names no site, and it is not given one.
    chat.connect(1, TURN, { host: undefined, reason: "Allowed · network" });
    await frame();
    const line = chat.lines()[0]!;
    expect(drawn(line)).toBe(`Network · 13 ${noun}allowed · 6 known sites`);
    expect(chat.host.querySelector('[aria-label="Scroll to latest"]')).toBeNull();
    const { top } = button(line).getBoundingClientRect();

    button(line).focus();
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => button(line).getAttribute("aria-expanded")).toBe("true");
    await frame();
    expect(button(line).getBoundingClientRect().top, "the pressed row did not move").toBe(top);
    await expect
      .element(page.elementLocator(chat.host).getByRole("button", { name: "Scroll to latest" }))
      .toBeVisible();

    chat.connect(6);
    chat.say(" More to follow.");
    await frame();
    expect(button(line).getBoundingClientRect().top, "nor when more arrives").toBe(top);
    expect(button(line).getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(button(line));
    const rows = [...line.querySelectorAll<HTMLElement>("[data-network-turn-site]")];
    expect(rows.map((row) => row.innerText.replace(/\s+/g, " ").trim())).toEqual([
      ...SITES.map((site) => `${site} all-sites grant 3`),
      "Site not reported all-sites grant 1",
    ]);
    expect(line.textContent).toContain("The host doesn't report which one opened a connection.");
  });

  for (const anchoring of ["with", "without"])
    test(`${width}: the first connection moves nothing for a reader further down a long answer, ${anchoring} the browser's scroll anchoring`, async (ctx) => {
      const chat = await openChat(ctx, width);
      if (anchoring === "without") chat.dropScrollAnchoring();
      chat.think();
      chat.say(`${`${PARAGRAPH.repeat(4)}\n\n`.repeat(12)}Berth nine is free.`);
      await expect.poll(() => chat.host.textContent).toContain("Berth nine is free.");
      await frame();
      chat.scroller.scrollTop -= 200;
      await expect
        .element(page.elementLocator(chat.host).getByRole("button", { name: "Scroll to latest" }))
        .toBeVisible();
      await frame();
      const { top } = chat.words("Berth nine is free.");
      chat.connect(1);
      await expect.poll(() => chat.lines().length).toBe(1);
      await frame();
      await frame();
      expect(chat.lines()[0]!.getBoundingClientRect().bottom).toBeLessThan(0);
      expect(chat.words("Berth nine is free.").top).toBe(top);
    });

  test(`${width}: a resumed chat shows the host's counts at their turns, and a live one is not added again`, async (ctx) => {
    const chat = await openChat(ctx, width);
    chat.deliver({
      type: "network_turns",
      sessionId: SESSION,
      turns: [
        {
          turnId: EARLIER,
          sites: [
            { host: "ithaca.example", session: 40 },
            { host: "pylos.example", session: 1, once: 1 },
          ],
          exceptions: [{ outcome: "expired", host: "troy.example", count: 1 }],
        },
      ],
    });
    chat.think();
    chat.say(ANSWER);
    await expect.poll(() => chat.host.textContent).toContain(ANSWER);
    chat.connect(2);
    chat.deliver({
      type: "network_turns",
      sessionId: SESSION,
      turns: [
        {
          turnId: TURN,
          sites: [
            { host: "ithaca.example", session: 1 },
            { host: "pylos.example", session: 1 },
          ],
          exceptions: [],
        },
      ],
    });
    await frame();
    expect(chat.lines().map(drawn)).toEqual([
      width === 320
        ? "Network · 42 allowed 1 expired"
        : "Network · 42 connections allowed · 2 sites 1 expired",
      `Network · 2 ${noun}allowed · 2 sites`,
    ]);
  });

  test(`${width}: a turn that comes back as one message per tool step has its line above all of them`, async (ctx) => {
    const chat = await openChat(ctx, width);
    chat.deliver({
      type: "session_history",
      sessionId: SESSION,
      messages: [
        { role: "user", content: "Which harbours can take the fleet?", toolCalls: [] },
        { role: "assistant", content: "I will ask at Pylos first.", toolCalls: [] },
        { role: "assistant", content: "Sparta has answered too.", toolCalls: [] },
        { role: "assistant", turnId: EARLIER, content: "Three can.", toolCalls: [] },
      ],
    });
    chat.deliver({
      type: "network_turns",
      sessionId: SESSION,
      turns: [{ turnId: EARLIER, sites: [{ host: "pylos.example", session: 2 }], exceptions: [] }],
    });
    await expect.poll(() => chat.lines().length).toBe(1);
    const line = chat.lines()[0]!.getBoundingClientRect();
    expect(line.top, "under the prompt").toBeGreaterThan(
      chat.words("Which harbours can take the fleet?").bottom,
    );
    expect(line.bottom, "above the turn's first words").toBeLessThanOrEqual(
      chat.words("I will ask at Pylos first.").top,
    );
  });
}

test("320: connections no turn claims share one line under the transcript", async (ctx) => {
  const chat = await openChat(ctx, 320);
  chat.connect(2, undefined, { turnId: undefined });
  chat.connect(3, "turn-ithaca-5");
  await frame();
  const [line, ...others] = chat.lines();
  expect(others).toEqual([]);
  expect(drawn(line!)).toBe("Network, no turn · 5 allowed · 3 sites");
  expect(button(line!).getAttribute("aria-label")).toBe(
    "Network, turn not reported, 5 connections allowed, 3 sites",
  );
  expect(line!.getBoundingClientRect().top).toBeGreaterThan(
    chat.row("Before autumn?").getBoundingClientRect().bottom - 1,
  );
});

test("320: a chat whose history came back empty still shows its network use", async (ctx) => {
  const chat = await openChat(ctx, 320, []);
  expect(chat.host.querySelector("[data-welcome]"), "nothing to read back").not.toBeNull();
  chat.deliver({
    type: "network_turns",
    sessionId: SESSION,
    turns: [
      {
        turnId: EARLIER,
        sites: [{ host: "pylos.example", session: 2 }],
        exceptions: [{ outcome: "denied", host: "troy.example", count: 1 }],
      },
    ],
  });
  await expect.poll(() => chat.lines().map(drawn)).toEqual(["No turn · 2 allowed 1 denied"]);
  const box = button(chat.lines()[0]!).getBoundingClientRect();
  const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  expect(button(chat.lines()[0]!).contains(at), "nothing covers it").toBe(true);
});

test("320: counts the host could not read are said to be incomplete", async (ctx) => {
  const chat = await openChat(ctx, 320);
  chat.deliver({
    type: "network_turns",
    sessionId: SESSION,
    turns: [{ turnId: "", sites: [], exceptions: [], incomplete: true }],
  });
  await expect.poll(() => chat.lines().map(drawn)).toEqual(["Network, no turn · count incomplete"]);
});
