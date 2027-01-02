import { afterEach, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PROTOCOL_REV } from "@schlessera/brain-ui-sdk/protocol";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { TOOL, requestFrame } from "../ask-request-fixtures.js";
import { installFaultNetwork } from "./offline/fault-network.ts";

/**
 * A turn defers one question and asks a second one. After a reconnect the page
 * shows both: text typed in the composer answers the one the chat is asking
 * now, and the older one is still answered on its own card (#6925).
 */

const SESSION = "ithaca";
const TURN = "crossing";

const question = (text: string, header: string, options: string[]) => ({
  question: text,
  header,
  multiSelect: false,
  options: options.map((label) => ({ label, description: "" })),
});
const HARBOUR = question("Which harbour first?", "Harbour", ["Ithaca", "Pylos"]);
const CREW = question("How many rowers?", "Crew", ["Twenty", "Fifty"]);
const ask = (requestId: string, asked: typeof HARBOUR) => ({
  ...requestFrame("ask_user", requestId, TURN, SESSION),
  questions: [asked],
});
const WAITING = { ...ask("harbour", HARBOUR), awaiting: true };
const OPEN = ask("crew", CREW);

const HISTORY = {
  type: "session_history",
  messages: [
    { role: "user", content: "Set sail", toolCalls: [] },
    {
      role: "assistant",
      content: "",
      parts: [
        { kind: "tool", toolIndex: 0 },
        { kind: "tool", toolIndex: 1 },
      ],
      toolCalls: [
        {
          id: "harbour",
          name: TOOL.ask_user,
          input: { questions: [HARBOUR] },
          output: JSON.stringify(ASK_DEFERRED_PAYLOAD),
          isError: false,
        },
        { id: "crew", name: TOOL.ask_user, input: { questions: [CREW] } },
      ],
    },
  ],
};

const cleanups: (() => void | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const frame = () =>
  new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));

async function openChat() {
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
        capabilities: { askReceipts: true },
        principalKey: "odysseus",
      }),
  });
  cleanups.push(() => net.restore());
  const ui = createBrainUiRoot({ storage: null, request: net.request });
  cleanups.push(() => ui.dispose());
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
  const chat = ui.stores.chat.getState();
  chat.setActiveSession(SESSION);
  const send = (body: object) => net.socket()!.deliver({ sessionId: SESSION, ...body });
  const thinking = { type: "status", turnId: TURN, status: "thinking" };
  send({ type: "session_history", messages: HISTORY.messages.slice(0, 1) });
  chat.startAssistantMessage(SESSION);
  send(thinking);
  flushSync(() =>
    renderer.render(
      <BrainUiProvider root={ui}>
        <ChatPage />
      </BrainUiProvider>,
    ),
  );

  return {
    host,
    send,
    thinking,
    async reconnect() {
      net.drop({ announce: true });
      await frame();
      net.recover();
      ui.connection.reconnectNow();
      await expect.poll(() => net.socket()?.readyState).toBe(1);
      send({ type: "session_info", isNew: false, turnId: TURN });
      send(thinking);
    },
    /** Answers and messages the page has sent, in order. */
    sent: () =>
      net.frames
        .map(({ data }) => JSON.parse(data as string))
        .filter(({ type }) => type === "ask_user_response" || type === "chat_message"),
  };
}

for (const asked of ["after the reconnect", "while the page was away"] as const)
  test(`typed text answers the question asked ${asked}, and the older card keeps its own answer`, async () => {
    const h = await openChat();
    await h.reconnect();
    // The host sends the open question first, then the ones that wait.
    const requests = () => {
      if (asked === "while the page was away") h.send(OPEN);
      h.send(WAITING);
    };
    requests();
    h.send(HISTORY);
    requests();
    h.send(h.thinking);
    if (asked === "after the reconnect") h.send(OPEN);

    const cards = page.getByRole("radiogroup");
    await expect.poll(() => cards.elements().length, { message: "BOTH_CARDS" }).toBe(2);
    const composer = h.host.querySelector<HTMLTextAreaElement>("textarea[data-composer]")!;
    await userEvent.click(composer);
    await userEvent.keyboard("Forty rowers{Enter}");
    const crew = {
      type: "ask_user_response",
      requestId: "crew",
      sessionId: SESSION,
      turnId: TURN,
      answers: { "How many rowers?": "Forty rowers" },
    };
    await expect.poll(() => h.sent(), { message: "TYPED_ANSWER" }).toMatchObject([crew]);
    expect(composer.value, "COMPOSER_CLEARED").toBe("");
    h.send({
      type: "ask_answer_receipt",
      requestId: "crew",
      turnId: TURN,
      submissionId: h.sent()[0].submissionId,
      state: "accepted",
    });

    // Only the older question is open now.
    await expect.poll(() => cards.elements().length, { message: "OLDER_OPEN" }).toBe(1);
    await userEvent.click(page.getByRole("radio", { name: /Pylos/ }));
    await userEvent.click(page.getByRole("button", { name: /submit|send answer/i }));
    await expect
      .poll(() => h.sent(), { message: "OLDER_ANSWER" })
      .toMatchObject([
        crew,
        {
          type: "ask_user_response",
          requestId: "harbour",
          sessionId: SESSION,
          turnId: TURN,
          answers: { "Which harbour first?": "Pylos" },
        },
      ]);
  });
