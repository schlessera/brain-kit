import { afterEach, expect, test } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PROTOCOL_REV } from "@schlessera/brain-ui-sdk/protocol";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot } from "../../src/root.js";
import { ChatPage } from "../../src/components/chat/chat-page.js";
import { INPUT, KINDS, TOOL, type Kind, requestFrame } from "../ask-request-fixtures.js";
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
