import { afterEach, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PROTOCOL_REV } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { INPUT, KINDS, TOOL, type Kind, requestFrame } from "../ask-request-fixtures.js";
import { BLOCKS } from "../block-fixtures.js";
import type { RecordedStep } from "../../../../tests/helpers/recorded-history.js";
import { installFaultNetwork } from "./offline/fault-network.ts";

/**
 * A question of a turn another client started is answered before the backend has
 * saved the step that asks. The chat keeps one settled card through every frame,
 * a second reconnect included, until history holds the step (#6950).
 */

const SESSION = "ithaca";
const PROMPT = "Set sail";

/** What each card asks, how a person answers it here, and what the host gets. */
const ANSWER: Record<Kind, { asks: string; press: string[]; shows: string[]; result: object }> = {
  ask_user: {
    asks: "Which harbour first?",
    press: ["Pylos"],
    shows: ["Pylos"],
    result: { answers: { "Which harbour first?": "Pylos" } },
  },
  ask_user_list: {
    asks: "Which stores are aboard?",
    press: ["Aboard", "Missing"],
    shows: ["Spare oars", "Aboard"],
    result: { answers: { oars: "Aboard", wine: "Missing" } },
  },
  ask_user_rank: {
    asks: "Rank the landings",
    press: [],
    shows: ["Aeolia", "Scheria"],
    result: { order: ["aeolia", "scheria"], unchanged: true },
  },
  ask_user_form: {
    asks: "Plan the crossing",
    press: ["Coast"],
    shows: ["Coast"],
    result: { answers: { course: { value: "Coast" } } },
  },
};

const cleanups: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const frame = () =>
  new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

const row = (role: "user" | "assistant", content: string, more: object = {}) => ({
  role,
  content,
  toolCalls: [],
  ...more,
});

async function openChat(paged = false) {
  const before = { width: innerWidth, height: innerHeight };
  await page.viewport(390, 800);
  cleanups.push(() => page.viewport(before.width, before.height));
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
    onOpen: (socket) =>
      socket.deliver({
        type: "server_hello",
        protocolRev: PROTOCOL_REV,
        capabilities: { askReceipts: true, ...(paged ? { historyPaging: true } : {}) },
        principalKey: "odysseus",
      }),
  });
  cleanups.push(() => net.restore());
  const ui = createBrainUiRoot({ storage: null, request: net.request });
  cleanups.push(() => ui.dispose());
  cleanups.push(() => localStorage.removeItem("brain-ui:notice-client"));
  const style = document.createElement("style");
  style.textContent = await commands.formConsumerStyles();
  document.head.append(style);
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const renderer = createRoot(host);
  cleanups.push(() => {
    flushSync(() => renderer.unmount());
    host.remove();
    style.remove();
  });
  ui.connection.connect();
  await expect.poll(() => net.socket()?.readyState).toBe(1);
  ui.stores.chat.getState().setActiveSession(SESSION);
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <ChatPage />
      </BrainUiProvider>,
    ),
  );
  return {
    ui,
    /** One frame of the host, drawn before the next one. */
    send: (body: object) =>
      flushSync(() => {
        net.socket()!.deliver({ sessionId: SESSION, ...body });
        ui.connection.flushChatDeltas();
      }),
    async reconnect() {
      net.drop({ announce: true });
      await frame();
      net.recover();
      ui.connection.reconnectNow();
      await expect.poll(() => net.socket()?.readyState).toBe(1);
    },
    /** A frame as the host encoded it. */
    raw: (data: string) =>
      flushSync(() => {
        net.socket()!.deliver(JSON.parse(data));
        ui.connection.flushChatDeltas();
      }),
    /** What the page last sent to read the history. */
    resume: () =>
      net
        .socket()!
        .frames("session_resume")
        .findLast((sent) => sent.sessionId === SESSION),
    answers: () =>
      net.frames
        .map((sent) => JSON.parse(String(sent.data)))
        .filter((sent) => /^ask_user.*_response$/.test(sent.type)),
    text: () => host.querySelector<HTMLElement>("[data-reading-column]")!.innerText,
    cards: () =>
      ui.stores.chat
        .getState()
        .buffers[SESSION]!.messages.flatMap((m) =>
          (m.askUserExchanges ?? []).map((e) => [
            e.requestId,
            m.turnId ?? m.streamTurnId,
            e.answers ?? e.order ?? e.formAnswers,
          ]),
        ),
  };
}

for (const kind of KINDS)
  for (const from of ["this page", "another page"])
    test(`${kind} answered on ${from} stays while history lacks its step`, async () => {
      const { asks, press, shows, result } = ANSWER[kind];
      const chat = await openChat();
      const status = { type: "status", turnId: "crossing", status: "thinking" };
      const earlier = [row("user", "Where?"), row("assistant", "Home.", { turnId: "harbour" })];
      const history = (messages: object[]) => {
        chat.send({ type: "session_history", messages });
        chat.send(status);
      };
      chat.send({ type: "session_history", messages: earlier });
      chat.send({ type: "status", status: "idle" });

      // Another client starts the turn while this page is away.
      await chat.reconnect();
      chat.send({ type: "session_info", isNew: false, turnId: "crossing" });
      chat.send(status);
      chat.send(requestFrame(kind, "sail", "crossing", SESSION));
      await frame();
      const submit = page.getByRole("button", { name: /submit|send answer|keep|confirm/i });
      if (from === "this page") {
        for (const [i, name] of press.entries())
          await userEvent.click(
            page
              .getByRole("radio", { name: new RegExp(name) })
              .nth(kind === "ask_user_list" ? i : 0),
          );
        await userEvent.click(submit);
        await expect.poll(() => chat.answers().length, { message: "SENT" }).toBe(1);
        const [sent] = chat.answers();
        expect(sent, "ANSWER").toMatchObject({ requestId: "sail", turnId: "crossing", ...result });
        const { submissionId } = sent;
        chat.send({
          type: "ask_answer_receipt",
          requestId: "sail",
          turnId: "crossing",
          submissionId,
          state: "accepted",
        });
      }
      const output = JSON.stringify(result);
      chat.send({
        type: "tool_result",
        turnId: "crossing",
        toolUseId: "sail",
        output,
        isError: false,
      });

      const settled = async (when: string) => {
        for (const painted of [false, true]) {
          if (painted) await frame();
          const label = `${when}, painted ${painted}`;
          expect(chat.cards(), `ONE_CARD, ${label}`).toEqual([
            ["sail", expect.toBeOneOf(["crossing", undefined]), Object.values(result)[0]],
          ]);
          const text = chat.text();
          expect(text.split(asks).length - 1, `ONE_QUESTION, ${label}`).toBe(1);
          for (const shown of shows) expect(text, `ITS_ANSWER, ${label}`).toContain(shown);
          expect(submit.elements(), `SETTLED, ${label}`).toHaveLength(0);
          expect(text.split(PROMPT).length - 1, `NO_SECOND_PROMPT, ${label}`).toBeLessThan(2);
        }
      };
      await settled("answered");
      for (const messages of [earlier, [...earlier, row("user", PROMPT)]]) {
        history(messages);
        await settled(`history of ${messages.length}`);
        await chat.reconnect();
        chat.send({ type: "session_info", isNew: false, turnId: "crossing" });
        chat.send(status);
        await settled("greeted again");
        history(messages);
        await settled(`history of ${messages.length} again`);
      }
      const call = { id: "sail", name: TOOL[kind], input: INPUT[kind], output, isError: false };
      const step = row("assistant", "", {
        parts: [{ kind: "tool", toolIndex: 0 }],
        toolCalls: [call],
      });
      history([...earlier, row("user", PROMPT), step]);
      await settled("history with the step");
      chat.send({ type: "text_delta", turnId: "crossing", text: "Oars out." });
      chat.send({
        type: "result",
        turnId: "crossing",
        outcome: "success",
        isError: false,
        durationMs: 0,
        numTurns: 1,
      });
      chat.send({ type: "status", turnId: "crossing", status: "idle" });
      const reply = {
        ...step,
        content: "Oars out.",
        parts: [
          ...(step as { parts: object[] } & typeof step).parts,
          { kind: "text", text: "Oars out." },
        ],
        turnId: "crossing",
      };
      chat.send({
        type: "session_history",
        messages: [...earlier, row("user", PROMPT), reply],
      });
      chat.send({ type: "status", status: "idle" });
      await settled("complete history");
      const text = chat.text();
      for (const once of ["Where?", "Home.", PROMPT, "Oars out."])
        expect(text.split(once).length - 1, `COMPLETE, ${once}`).toBe(1);
      expect(chat.answers(), "SENT_ONCE").toHaveLength(from === "this page" ? 1 : 0);
    });

const COURSE = "crossing";
const ended = [
  {
    type: "result",
    turnId: COURSE,
    outcome: "success",
    isError: false,
    durationMs: 0,
    numTurns: 1,
  },
  { type: "status", turnId: COURSE, status: "idle" },
];

/** A turn asks and is answered. This page started it and watched its `calls`, or
 * it was away while another client did. */
async function answered(earlier: object[], calls?: string[]) {
  const chat = await openChat();
  const { asks, result } = ANSWER.ask_user;
  const status = { type: "status", turnId: COURSE, status: "thinking" };
  chat.send({ type: "session_history", messages: earlier });
  chat.send({ type: "status", status: "idle" });
  const begin = (id: string, name: string, input: object) => {
    const named = { turnId: COURSE, toolUseId: id, toolName: name };
    chat.send({ type: "tool_use_start", ...named });
    chat.send({ type: "tool_use_complete", ...named, input });
  };
  if (calls) {
    const store = chat.ui.stores.chat.getState();
    store.addUserMessage(SESSION, PROMPT, "typed", undefined, { requestId: "send" });
    store.startAssistantMessage(SESSION, undefined, "send");
    chat.send({ type: "session_info", isNew: false, turnId: COURSE, requestId: "send" });
    for (const id of calls) {
      const { name, input, output } = call(id);
      begin(id, name, input);
      chat.send({ type: "tool_result", turnId: COURSE, toolUseId: id, output, isError: false });
    }
    begin("sail", TOOL.ask_user, INPUT.ask_user);
  } else {
    await chat.reconnect();
    chat.send({ type: "session_info", isNew: false, turnId: COURSE });
    chat.send(status);
  }
  chat.send(requestFrame("ask_user", "sail", COURSE, SESSION));
  const output = JSON.stringify(result);
  chat.send({ type: "tool_result", turnId: COURSE, toolUseId: "sail", output, isError: false });
  const one = async (when: string) => {
    await frame();
    expect(
      chat.cards().map(([id, , answer]) => [id, answer]),
      `ONE_CARD, ${when}`,
    ).toEqual([["sail", result && (result as { answers: object }).answers]]);
    const text = chat.text();
    expect(text.split(asks).length - 1, `ONE_QUESTION, ${when}`).toBe(1);
    expect(text, `ITS_ANSWER, ${when}`).toContain("Pylos");
    const ids = chat.ui.stores.chat.getState().buffers[SESSION]!.messages.map((m) => m.id);
    expect(new Set(ids).size, `UNIQUE_ROWS, ${when}`).toBe(ids.length);
    return text;
  };
  return { chat, status, output, one };
}

const call = (id: string, output = "Stowed") => ({
  id,
  name: "Write",
  input: { file_path: `${id}.md` },
  output,
  isError: false,
});
const toolPart = (toolIndex: number) => ({ kind: "tool", toolIndex });

for (const earlier of [
  [],
  [row("user", "Where?"), row("assistant", "Home.", { turnId: "harbour" })],
])
  for (const reads of ["while the turn runs", "once the turn has ended"])
    test(`an answered question stays single when history comes in parts ${reads}, ${earlier.length} earlier rows`, async () => {
      // The first part alone has more rows than the chat shows at once.
      const calls = Array.from({ length: 12 }, (_, i) => `oar-${i}`);
      const { chat, status, output, one } = await answered(
        earlier,
        reads === "while the turn runs" ? calls : undefined,
      );
      const step = (c: object) => row("assistant", "", { parts: [toolPart(0)], toolCalls: [c] });
      const sail = { ...call("sail", output), name: TOOL.ask_user, input: INPUT.ask_user };
      const history = (...last: object[]) => {
        chat.send({
          type: "session_history",
          messages: [...earlier, row("user", PROMPT), ...calls.map((id) => step(call(id)))],
        });
        chat.send({
          type: "session_history",
          append: true,
          messages: [step(sail), ...last],
        });
      };
      await one("answered");
      if (reads === "while the turn runs")
        for (const when of ["read", "read again"]) {
          history();
          chat.send(status);
          await one(when);
        }
      chat.send({ type: "text_delta", turnId: COURSE, text: "Oars out." });
      await one("text");
      for (const body of ended) chat.send(body);
      for (const when of ["ended", "ended, read again"]) {
        history(row("assistant", "Oars out.", { turnId: COURSE }));
        chat.send({ type: "status", status: "idle" });
        const text = await one(when);
        expect(text.split("Oars out.").length - 1, `COMPLETE, ${when}`).toBe(1);
      }
    });

test("an answered question the host cut from a long row stays, with the notice", async () => {
  const { chat, status, one } = await answered([]);
  const notice = "…[2 tool calls elided]";
  const long = (content: string, more: object = {}) => [
    row("user", PROMPT),
    row("assistant", `${content}\n${notice}`, {
      parts: [toolPart(0), toolPart(1), { kind: "text", text: `\n${notice}` }],
      toolCalls: [call("mast"), call("oars")],
      ...more,
    }),
  ];
  const read = async (when: string) => {
    const text = await one(when);
    expect(text.split(notice).length - 1, `NOTICE, ${when}`).toBe(1);
    return text;
  };
  await one("answered");
  for (const when of ["read", "read again"]) {
    chat.send({ type: "session_history", messages: long("") });
    chat.send(status);
    await read(when);
  }
  chat.send({ type: "text_delta", turnId: COURSE, text: "Oars out." });
  await read("text");
  for (const body of ended) chat.send(body);
  for (const when of ["ended", "ended, read again"]) {
    const messages = [...long(""), row("assistant", "Oars out.", { turnId: COURSE })];
    chat.send({ type: "session_history", messages });
    chat.send({ type: "status", status: "idle" });
    const text = await read(when);
    expect(text.split("Oars out.").length - 1, `COMPLETE, ${when}`).toBe(1);
  }
});

const textPart = (text: string) => ({ kind: "text", text });
const idle = { type: "status", status: "idle" };
const notice = (count: number) => `…[${count} tool calls elided]`;
/** The texts in the order they are shown, each of them once. */
const inOrder = (shown: string, texts: string[], when: string) => {
  for (const text of texts) expect(shown.split(text).length - 1, `ONCE, ${text}, ${when}`).toBe(1);
  const places = texts.map((text) => shown.indexOf(text));
  expect(places, `IN_ORDER, ${when}`).toEqual(places.toSorted((a, b) => a - b));
};

// A row with a question is shown in sections. Another is shown whole.
for (const asked of [true, false])
  test(`a table below the last call of a shortened row is drawn, above the notice, ${asked ? "in sections" : "whole"}`, async () => {
    const { chat } = asked ? await answered([]) : { chat: await openChat() };
    const source = "Nights on each island.";
    const block = {
      partIndex: 1,
      start: 0,
      end: source.length,
      block: BLOCKS.table,
      confidence: 1,
    };
    const texts = ["Oars out.", source, `\n${notice(2)}`];
    const reply = row("assistant", texts.join(""), {
      parts: [textPart(texts[0]!), toolPart(0), ...texts.slice(1).map(textPart)],
      toolCalls: [call("mast")],
      blocks: [block],
      turnId: COURSE,
    });
    if (asked) for (const body of ended) chat.send(body);
    for (const when of ["read", "read again"]) {
      chat.send({ type: "session_history", messages: [row("user", PROMPT), reply] });
      chat.send(idle);
      await expect.poll(chat.text, { message: `ITS_TABLE, ${when}` }).toContain("Ogygia");
      await frame();
      const shown = chat.text();
      expect(shown, `NOT_ITS_SOURCE, ${when}`).not.toContain(source);
      inOrder(shown, [PROMPT, "Oars out.", "Ogygia", notice(2)], when);
    }
  });

for (const asked of [true, false])
  test(`a table written below the notice of a running reply is drawn, ${asked ? "in sections" : "whole"}`, async () => {
    const { chat } = asked ? await answered([]) : { chat: await openChat() };
    if (!asked) {
      const store = chat.ui.stores.chat.getState();
      store.addUserMessage(SESSION, PROMPT, "typed", undefined, { requestId: "send" });
      store.startAssistantMessage(SESSION, undefined, "send");
      chat.send({ type: "session_info", isNew: false, turnId: COURSE, requestId: "send" });
      chat.send({ type: "text_delta", turnId: COURSE, text: "Oars out." });
    }
    const long = row("assistant", `Oars out.\n${notice(2)}`, {
      parts: [textPart("Oars out."), toolPart(0), textPart(`\n${notice(2)}`)],
      toolCalls: [call("mast")],
    });
    for (const _ of ["read", "read again"]) {
      chat.send({ type: "session_history", messages: [row("user", PROMPT), long] });
      chat.send({ type: "status", turnId: COURSE, status: "thinking" });
    }
    const source = "Nights on each island.";
    chat.send({ type: "text_delta", turnId: COURSE, text: source });
    for (const body of ended) chat.send(body);
    const block = {
      partIndex: 1,
      start: 0,
      end: source.length,
      block: BLOCKS.table,
      confidence: 1,
    };
    chat.send({ type: "message_blocks", turnId: COURSE, blocks: [block] });
    await expect.poll(chat.text, { message: "ITS_TABLE" }).toContain("Ogygia");
    expect(chat.text(), "NOT_ITS_SOURCE").not.toContain(source);
    inOrder(chat.text(), [PROMPT, "Oars out.", notice(2), "Ogygia"], "ended");
  });

test("reply text that looks like the notice stays in its place above the real one", async () => {
  const chat = await openChat();
  const texts = [`\n${notice(3)}\nSo says the log.`, "Oars out.", `\n${notice(2)}`];
  const reply = row("assistant", texts.join(""), {
    parts: [toolPart(0), textPart(texts[0]!), toolPart(1), ...texts.slice(1).map(textPart)],
    toolCalls: [call("mast"), call("sheet")],
    turnId: COURSE,
  });
  for (const when of ["read", "read again"]) {
    chat.send({ type: "session_history", messages: [row("user", PROMPT), reply] });
    chat.send(idle);
    await frame();
    inOrder(chat.text(), [notice(3), "So says the log.", "Oars out.", notice(2)], when);
  }
});

test("the next turn's call stands only below its own prompt when the reply above is shortened", async () => {
  const calls = ["mast", "sheet"];
  const { chat } = await answered([], calls);
  // The page does not hear that the turn ended, or of the next prompt.
  const next = { turnId: "landing", toolUseId: "crew" };
  chat.send({ type: "tool_use_start", ...next, toolName: "Write" });
  chat.send({ type: "tool_use_complete", ...next, toolName: "Write", input: call("crew").input });
  const reply = row("assistant", `\n${notice(3)}`, {
    parts: [toolPart(0), textPart(`\n${notice(3)}`)],
    toolCalls: [call("mast")],
    turnId: COURSE,
  });
  const messages = [row("user", PROMPT), reply, row("user", "Row on")];
  for (const when of ["read", "read again"]) {
    chat.send({ type: "session_history", messages });
    chat.send({ type: "status", turnId: "landing", status: "thinking" });
    await frame();
    const rows = chat.ui.stores.chat.getState().buffers[SESSION]!.messages;
    expect(
      rows.map((m) => m.toolCalls.map((t) => t.id)),
      `OWN_CALLS, ${when}`,
    ).toEqual([[], [...calls, "sail"], [], ["crew"]]);
    const shown = chat.text();
    expect(shown, `EVERY_CUT_CALL_BUT_ONE, ${when}`).toContain(notice(1));
    inOrder(shown, [PROMPT, notice(1), "Row on"], when);
  }
});

test("the notice of a shortened reply does not count the next turn's call while its prompt is not saved", async () => {
  const { chat } = await answered([], ["mast", "sheet"]);
  const next = { turnId: "landing", toolUseId: "crew" };
  chat.send({ type: "tool_use_start", ...next, toolName: "Write" });
  chat.send({ type: "tool_use_complete", ...next, toolName: "Write", input: call("crew").input });
  // The host cut three calls. This page has two of them.
  const reply = row("assistant", `\n${notice(3)}`, {
    parts: [toolPart(0), textPart(`\n${notice(3)}`)],
    toolCalls: [call("mast")],
    turnId: COURSE,
  });
  const saved = [row("user", PROMPT), reply];
  for (const [when, messages] of [
    ["prompt not saved", saved],
    ["prompt not saved, read again", saved],
    ["caught up", [...saved, row("user", "Row on")]],
    ["caught up, read again", [...saved, row("user", "Row on")]],
  ] as const) {
    chat.send({ type: "session_history", messages });
    chat.send({ type: "status", turnId: "landing", status: "thinking" });
    await frame();
    const shown = chat.text();
    expect(shown.match(/…\[\d+ tool calls elided\]/g), `COUNT, ${when}`).toEqual([notice(1)]);
    expect(chat.cards(), `ONE_CARD, ${when}`).toHaveLength(1);
    expect(shown.split("Which harbour first?").length - 1, `ONE_QUESTION, ${when}`).toBe(1);
    const rows = chat.ui.stores.chat.getState().buffers[SESSION]!.messages;
    const calls = rows.flatMap((m) => m.toolCalls.map((t) => t.id));
    expect(calls, `EACH_CALL_ONCE, ${when}`).toEqual(["mast", "sheet", "sail", "crew"]);
  }
});

/** A long reply of 80 stowed oars and a question below them, as its backend saved it. */
const STOWED = "x".repeat(30_000);
const OARS = Array.from({ length: 80 }, (_, i) => `oar-${i}`);
const sailed = (kind: Kind) => [
  ...OARS.map((id) => call(id, STOWED)),
  {
    id: "sail",
    name: TOOL[kind],
    input: INPUT[kind],
    output: JSON.stringify({
      ...ANSWER[kind].result,
      ...(kind === "ask_user_form" ? { visibleNodes: ["course"] } : {}),
    }),
    isError: false,
  },
];
/** The steps of a reply that makes `calls` in one step and ends with `text`. */
const reply = (
  calls: (Omit<ReturnType<typeof call>, "input"> & { input: object })[],
  text: string,
) =>
  [
    { calls: calls.map(({ id, name, input }) => ({ id, name, input })) },
    ...calls.map(({ id, output, isError }) => ({ result: id, output, isError })),
    { text },
  ] as RecordedStep[];
const voyage = (calls: Parameters<typeof reply>[0]) => ({
  turnId: COURSE,
  prompt: PROMPT,
  steps: reply(calls, "Oars out."),
});

for (const backend of ["claude", "pi"] as const) {
  for (const kind of KINDS)
    for (const flow of ["full", "paged", "compact"])
      test(`a fresh page shows an answered ${kind} below the cut calls of a long saved reply, ${flow} history, ${backend}`, async () => {
        const { asks, shows, result } = ANSWER[kind];
        const chat = await openChat(flow === "paged");
        const turns = [
          // A question of the same ID that no one answered.
          {
            turnId: "harbour",
            prompt: "Where?",
            steps: reply(
              [{ ...call("sail", "Dismissed"), name: TOOL.ask_user, input: INPUT.ask_user }],
              "Home.",
            ),
          },
          voyage(sailed(kind)),
        ];
        // Claude saves the text below the calls in their row, which ends at the cut.
        const last = backend === "pi" ? ["Oars out."] : [];
        const read = async (when: string) => {
          if (flow === "paged" && when === "read")
            expect(chat.resume()?.pageId, `PAGED, ${when}`).toBeTruthy();
          const frames = await commands.historyFrames({
            backend,
            sessionId: SESSION,
            turns,
            resume: chat.resume(),
            compact: flow === "compact",
          });
          for (const data of frames) chat.raw(data);
          chat.send(idle);
          // The first text of a fresh page waits for its renderer.
          await expect
            .poll(chat.text, { message: `TEXT, ${when}` })
            .toContain(last[0] ?? notice(16));
          for (const painted of [false, true]) {
            if (painted) await frame();
            const label = `${when}, painted ${painted}`;
            const answers = chat.cards().filter(([, , answer]) => answer);
            expect(
              answers.map(([id, , answer]) => [id, answer]),
              `ONE_ANSWER, ${label}`,
            ).toEqual([["sail", Object.values(result)[0]]]);
            const text = chat.text();
            // The rows above this long one are behind "Show earlier messages".
            inOrder(text, [asks, notice(16), ...last], label);
            for (const shown of shows) expect(text, `ITS_ANSWER, ${label}`).toContain(shown);
            const rows = chat.ui.stores.chat.getState().buffers[SESSION]!.messages;
            const prompt = rows.findIndex((m) => m.content === PROMPT);
            const holds = rows.findIndex((m) =>
              m.askUserExchanges?.some((e) => e.answers ?? e.order ?? e.formAnswers),
            );
            expect(holds, `ON_ITS_OWN_TURN, ${label}`).toBe(prompt + 1);
            expect(text, `NO_OMITTED_QUESTION, ${label}`).not.toContain("questions among them");
          }
          expect(chat.answers(), `NOTHING_SENT, ${when}`).toEqual([]);
        };
        await read("read");
        await read("read again");
        await chat.reconnect();
        await read("connected again");
      });

  test(`a page that showed an answered question keeps one copy of it when it reads the long saved reply, ${backend}`, async () => {
    const { chat, one } = await answered([], OARS);
    chat.send({ type: "text_delta", turnId: COURSE, text: "Oars out." });
    for (const body of ended) chat.send(body);
    await one("ended");
    for (const when of ["read", "read again"]) {
      await chat.reconnect();
      const turns = [voyage(sailed("ask_user"))];
      const resume = chat.resume();
      for (const data of await commands.historyFrames({
        backend,
        sessionId: SESSION,
        turns,
        resume,
      }))
        chat.raw(data);
      chat.send(idle);
      const text = await one(when);
      inOrder(text, ["Which harbour first?", "Oars out."], when);
      const rows = chat.ui.stores.chat.getState().buffers[SESSION]!.messages;
      expect(
        rows.flatMap((m) =>
          m.parts.flatMap((p) => (p.kind === "tool" ? [m.toolCalls[p.toolIndex]!.id] : [])),
        ),
        `CALLS_IN_ORDER, ${when}`,
      ).toEqual([...OARS, "sail"]);
      expect(text, `NO_NOTICE, ${when}`).not.toContain("elided");
      expect(chat.answers(), `NOTHING_SENT, ${when}`).toEqual([]);
    }
  });

  test(`a fresh page shows the first answers a long saved reply has room for, and how many it has not, ${backend}`, async () => {
    const chat = await openChat();
    const ask = (id: string, size: number) => ({
      ...call(
        id,
        JSON.stringify({
          answers: { [id]: "By sea" },
          annotations: { [id]: { notes: "w".repeat(size) } },
        }),
      ),
      name: TOOL.ask_user,
      input: {
        questions: [
          {
            question: id,
            header: "Course",
            multiSelect: false,
            options: [{ label: "By sea", description: "Two days" }],
          },
        ],
      },
    });
    const turns = [
      voyage([
        ...OARS.map((id) => call(id, STOWED)),
        ask("Pylos first?", 300_000),
        ask("Ithaca next?", 200_000),
        ask("Aeolia last?", 50_000),
      ]),
    ];
    for (const when of ["read", "read again"]) {
      for (const data of await commands.historyFrames({ backend, sessionId: SESSION, turns }))
        chat.raw(data);
      chat.send(idle);
      await frame();
      const text = chat.text();
      inOrder(text, ["Pylos first?", "Aeolia last?", "…[1 questions among them]"], when);
      expect(text, `NOT_HALF_A_QUESTION, ${when}`).not.toContain("Ithaca next?");
      const [row] = chat.ui.stores.chat
        .getState()
        .buffers[SESSION]!.messages.filter((m) => m.toolCalls.length > 1);
      expect(text, `OMITTED_CALLS, ${when}`).toContain(notice(83 - row!.toolCalls.length));
      expect(
        chat.cards().map(([, , answer]) => answer),
        `WHOLE_ANSWERS, ${when}`,
      ).toEqual([{ "Pylos first?": "By sea" }, { "Aeolia last?": "By sea" }]);
      expect(chat.answers(), `NOTHING_SENT, ${when}`).toEqual([]);
    }
  });

  for (const kind of KINDS)
    for (const flow of ["full", "paged", "compact"])
      test(`each turn shows its own answer when three ask an ${kind} with one ID, ${flow} history, ${backend}`, async () => {
        const { asks, shows, result } = ANSWER[kind];
        const other = {
          ask_user: { answers: { "Which harbour first?": "Ithaca Ἰθάκη" } },
          ask_user_list: { answers: { oars: "Missing", wine: "Missing" } },
          ask_user_rank: { order: ["scheria", "aeolia"], unchanged: false },
          ask_user_form: { answers: { course: { value: "Open sea" } } },
        }[kind];
        const visible = kind === "ask_user_form" ? { visibleNodes: ["course"] } : {};
        const [step] = reply([{ ...call("sail"), name: TOOL[kind], input: INPUT[kind] }], "");
        const turn = (turnId: string, prompt: string, answer: object | undefined) => ({
          turnId,
          prompt,
          steps: [
            step!,
            ...(answer
              ? [{ result: "sail", output: JSON.stringify({ ...answer, ...visible }) }]
              : []),
            { text: `${prompt} is done.` },
          ],
        });
        const chat = await openChat(flow === "paged");
        const turns = [
          turn("first", "Night one", result),
          turn("second", "Night two", undefined),
          turn("third", "Night three", other),
        ];
        for (const when of ["read", "read again", "connected again"]) {
          if (when === "connected again") await chat.reconnect();
          const frames = await commands.historyFrames({
            backend,
            sessionId: SESSION,
            turns,
            resume: chat.resume(),
            compact: flow === "compact",
          });
          for (const data of frames) chat.raw(data);
          chat.send(idle);
          await expect
            .poll(chat.text, { message: `TEXT, ${when}` })
            .toContain("Night three is done.");
          await frame();
          const rows = chat.ui.stores.chat.getState().buffers[SESSION]!.messages;
          const held: unknown[][] = [];
          for (const m of rows) {
            if (m.role === "user") held.push([]);
            for (const e of m.askUserExchanges ?? [])
              held.at(-1)!.push(e.answers ?? e.order ?? e.formAnswers ?? null);
          }
          expect(held, `OWN_ANSWERS, ${when}`).toEqual([
            [Object.values(result)[0]],
            [null],
            [Object.values(other)[0]],
          ]);
          const above = page.getByRole("button", { name: /earlier messages/ });
          if (above.elements().length) await userEvent.click(above);
          await expect
            .poll(chat.text, { message: `ALL_TURNS, ${when}` })
            .toContain("Night one is done.");
          const text = chat.text();
          inOrder(text, ["Night one is done.", "Night two is done.", "Night three is done."], when);
          const [first, second, third] = text.split(/Night \w+ is done\./);
          for (const shown of [first, second, third])
            expect(shown!.split(asks).length - 1, `ONE_QUESTION, ${when}`).toBe(1);
          for (const shown of shows) expect(first, `FIRST_ANSWER, ${when}`).toContain(shown);
          expect(
            [first, second, third].map((shown) => /unanswered/i.test(shown!)),
            `ONLY_THE_SECOND_IS_OPEN, ${when}`,
          ).toEqual([false, true, false]);
          expect(chat.answers(), `NOTHING_SENT, ${when}`).toEqual([]);
        }
      });
}
