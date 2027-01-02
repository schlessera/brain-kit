import { registerComposerDom, unregisterComposerDom } from "./composer-dom.js";
registerComposerDom();
import { afterAll, afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { PROTOCOL_REV, type ClientMessage } from "@schlessera/brain-ui-sdk/protocol";
import { Composer } from "../../src/components/chat/composer.js";
import { createMemoryAnswerStorage } from "../../src/lib/answer-delivery/storage.js";
import type { AnswerStorage } from "../../src/lib/answer-delivery/storage.js";
import type { TabCoordinator } from "../../src/lib/answer-delivery/tabs.js";
import type { PendingAttachment } from "../../src/lib/image-attachments.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

// A typed answer leaves the draft before the queue admits it (#1051). These
// cases hold a real admission in the mounted composer, write more meanwhile,
// then refuse it: both texts must be in the draft the answer was typed in.

const SESSION = "odysseus-ogygia";
const OTHER = "odysseus-pylos";
const QUESTION = "Which harbour first?";
/** Typed with room around it: a refused answer returns as it was written. */
const ANSWER = "  Pylos,\n  then Sparta \n";
const LATER = "  Ask Nestor about the ships ";
const BOTH = `${ANSWER}\n\n${LATER}`;
const image: PendingAttachment = {
  name: "ogygia-raft.gif",
  previewUrl: "data:image/gif;base64,R0lGODlh",
  attachment: { mediaType: "image/gif", data: "R0lGODlh" },
  bytes: 6,
};

class Socket {
  static last: Socket;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose = null;
  onerror = null;
  sent: string[] = [];
  constructor() {
    Socket.last = this;
  }
  send(raw: string) {
    this.sent.push(raw);
  }
  close() {
    this.readyState = 3;
  }
  frames(type: string) {
    return this.sent.map((raw) => JSON.parse(raw) as ClientMessage).filter((m) => m.type === type);
  }
}
const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
  if (realSocket) Object.defineProperty(globalThis, "WebSocket", realSocket);
  else Reflect.deleteProperty(globalThis, "WebSocket");
});
afterAll(unregisterComposerDom);

/** An answer store whose next step waits, so an admission can be held and then decided. */
function held(step: "load" | "put", outcome: () => unknown) {
  const memory = createMemoryAnswerStorage();
  const gate = Promise.withResolvers<void>();
  let armed = false;
  const storage: AnswerStorage = {
    ...memory,
    load: async () => {
      if (!armed || step !== "load") return memory.load();
      await gate.promise;
      return outcome() as unknown[];
    },
    put: async (item) => {
      if (!armed || step !== "put") return memory.put(item);
      await gate.promise;
      outcome();
      await memory.put(item);
    },
  };
  return {
    storage,
    arm: () => {
      armed = true;
    },
    release: gate.resolve,
  };
}
const noRoom = () => {
  throw new Error("No room in the hold");
};

async function settle() {
  for (let i = 0; i < 8; i++) await act(() => new Promise((done) => setTimeout(done, 0)));
}

async function mounted(options: {
  storage: AnswerStorage | null;
  tabs?: TabCoordinator | null;
  session?: string | null;
  receipts?: boolean;
}) {
  const session = options.session === undefined ? SESSION : options.session;
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: Socket,
  });
  const root = createBrainUiRoot({
    storage: null,
    answerStorage: options.storage,
    answerTabs: options.tabs ?? null,
    config: { backendUrl: "https://ithaca-harbour.example" },
    request: async () => Response.json({ providers: [], backends: {} }),
  });
  roots.push(root);
  root.connection.connect();
  const socket = Socket.last;
  socket.readyState = 1;
  socket.onopen?.();
  const deliver = (frame: object) =>
    socket.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  deliver({
    type: "server_hello",
    protocolRev: PROTOCOL_REV,
    principalKey: "odysseus",
    capabilities: { askReceipts: options.receipts ?? true },
  });
  await settle();
  const chat = root.stores.chat.getState();
  chat.setActiveSession(session);
  await settle();
  // The host's replies to the resume: until them the chat takes no send (#1328).
  for (const sessionId of session ? [session, OTHER] : []) {
    deliver({ type: "session_info", sessionId, isNew: false });
    deliver({ type: "session_history", sessionId, messages: [] });
    deliver({ type: "status", sessionId, status: "idle" });
  }
  chat.setActiveSession(session);
  await settle();
  chat.startAssistantMessage(session);
  chat.setAskUserRequest(
    session,
    "harbour",
    [
      {
        question: QUESTION,
        header: "Harbour",
        multiSelect: false,
        options: [{ label: "Ithaca", description: "Home" }],
      },
    ],
    "turn-1",
  );
  const view = render(
    <BrainUiProvider root={root}>
      <Composer send={(message) => root.connection.send(message)} />
    </BrainUiProvider>,
  );
  await settle();
  const field = () => view.getByRole("textbox") as HTMLTextAreaElement;
  const drafts = () => root.stores.drafts.getState();
  return {
    root,
    socket,
    field,
    drafts,
    draftOf: (id: string | null) => drafts().drafts[drafts().idFor(id)],
    texts: () =>
      Object.values(drafts().drafts)
        .map((d) => d.text)
        .filter(Boolean),
    delivery: () => root.stores.chat.getState().deliveries.harbour?.state,
    // As in composer.test.tsx: happy-dom does not drive React's input tracker.
    type(value: string) {
      const node = field();
      node.focus();
      const key = Object.keys(node).find((name) => name.startsWith("__reactProps$"))!;
      const props = (
        node as unknown as Record<string, { onChange(event: { target: { value: string } }): void }>
      )[key]!;
      act(() => props.onChange({ target: { value } }));
    },
    // While the question's turn runs the button is Stop: Enter sends.
    send() {
      fireEvent.keyDown(field(), { key: "Enter" });
    },
  };
}
/** Type the answer and send it, with its admission held. */
async function answering(hold: ReturnType<typeof held>, session?: string | null) {
  const page = await mounted({ storage: hold.storage, session });
  hold.arm();
  page.type(ANSWER);
  page.send();
  await settle();
  expect(page.delivery(), "ADMISSION_HELD").toBe("saving");
  expect(page.field().value, "THE_ANSWER_LEFT_THE_FIELD").toBe("");
  return page;
}

const REFUSALS: Array<[string, () => ReturnType<typeof held>, "full" | "notSaved"]> = [
  ["a full queue", () => held("load", () => Array.from({ length: 200 }, () => ({}))), "full"],
  ["a queue out of bytes", () => held("load", () => [{ log: "x".repeat(17_000_000) }]), "full"],
  ["an unreadable queue", () => held("load", noRoom), "notSaved"],
  ["a failed write", () => held("put", noRoom), "notSaved"],
];
for (const [name, hold, state] of REFUSALS)
  test(`#1051 ${name} returns the answer ahead of what was typed meanwhile`, async () => {
    const admission = hold();
    const page = await answering(admission);
    page.type(LATER);
    admission.release();
    await settle();
    expect(page.delivery()).toBe(state);
    expect(page.field().value, "BOTH_TEXTS_KEPT").toBe(BOTH);
    expect(page.texts()).toEqual([BOTH]);
    expect(page.socket.frames("ask_user_response")).toEqual([]);
  });

test("#1051 a lock that fails refuses the answer instead of leaving it saving", async () => {
  const gate = Promise.withResolvers<void>();
  let armed = false;
  const page = await mounted({
    storage: createMemoryAnswerStorage(),
    tabs: {
      post() {},
      subscribe: () => () => {},
      claim: (_id, onOwned) => {
        void onOwned();
        return () => {};
      },
      exclusive: async (_name, run) => {
        if (!armed) return run();
        await gate.promise;
        throw new Error("The lock is gone");
      },
      dispose() {},
    },
  });
  armed = true;
  page.type(ANSWER);
  page.send();
  await settle();
  page.type(LATER);
  gate.resolve();
  await settle();
  expect(page.delivery(), "LOCK_FAILURE_IS_NOT_SAVED").toBe("notSaved");
  expect(page.field().value, "BOTH_TEXTS_KEPT").toBe(BOTH);
  // Nothing is left in the way of answering again.
  armed = false;
  page.type("Pylos");
  page.send();
  await settle();
  expect(page.socket.frames("ask_user_response")).toHaveLength(1);
});

test.each([
  ["nowhere to save", true, "notSaved"],
  ["a host without receipts", false, "update"],
] as const)("#1051 %s returns the answer as it was written", async (_name, receipts, state) => {
  const page = await mounted({ storage: null, receipts });
  page.type(ANSWER);
  page.send();
  await settle();
  expect(page.delivery()).toBe(state);
  expect(page.field().value, "WRITTEN_WHITESPACE").toBe(ANSWER);
});

test("#1051 an answer the card's own submission overtook returns ahead of newer text", async () => {
  // The queue's first read is held, so both submissions wait for it.
  const admission = held("load", () => []);
  admission.arm();
  const page = await mounted({ storage: admission.storage });
  const card = page.root.answers.submit({
    requestId: "harbour",
    sessionId: SESSION,
    turnId: "turn-1",
    payload: { kind: "ask_user", answers: { [QUESTION]: "Ithaca" } },
  });
  page.type(ANSWER);
  page.send();
  page.type(LATER);
  admission.release();
  await settle();
  expect(await card).toBe("admitted");
  expect(page.field().value, "BOTH_TEXTS_KEPT").toBe(BOTH);
  expect(page.socket.frames("ask_user_response")).toMatchObject([
    { answers: { [QUESTION]: "Ithaca" } },
  ]);
});

test("#1051 a refused answer leaves images added meanwhile in the draft", async () => {
  const admission = held("put", noRoom);
  const page = await answering(admission);
  page.type(LATER);
  act(() => page.drafts().edit(page.drafts().idFor(SESSION), SESSION, { attachments: [image] }));
  admission.release();
  await settle();
  expect(page.draftOf(SESSION)).toMatchObject({ text: BOTH, attachments: [image] });
});

test("#1051 a refused answer returns to its own chat after the reader left it", async () => {
  const admission = held("put", noRoom);
  const page = await answering(admission);
  page.type(LATER);
  act(() => page.root.stores.chat.getState().setActiveSession(OTHER));
  page.type("Telemachus sails at dawn");
  admission.release();
  await settle();
  expect(page.field().value, "OTHER_CHAT_UNTOUCHED").toBe("Telemachus sails at dawn");
  expect(page.draftOf(SESSION)?.text, "ORIGIN_CHAT_KEEPS_BOTH").toBe(BOTH);
});

test("#1051 New chat keeps a refused answer out of the new draft", async () => {
  const admission = held("put", noRoom);
  const page = await answering(admission, null);
  const origin = page.drafts().idFor(null);
  act(() => page.drafts().newChat());
  page.type(LATER);
  admission.release();
  await settle();
  expect(page.field().value, "NEW_CHAT_UNTOUCHED").toBe(LATER);
  expect(page.drafts().drafts[origin]?.text, "ORIGIN_DRAFT_KEEPS_THE_ANSWER").toBe(ANSWER);
});

test("#1051 newer text already gone leaves only the refused answer to return", async () => {
  const admission = held("put", noRoom);
  const page = await answering(admission);
  page.type(LATER);
  page.type("");
  page.type("Hoist the sail");
  page.type("");
  admission.release();
  await settle();
  expect(page.field().value).toBe(ANSWER);
  expect(page.texts()).toEqual([ANSWER]);
});

test("#1051 a draft the host holds keeps both texts too", async () => {
  const admission = held("put", noRoom);
  const page = await mounted({ storage: admission.storage });
  admission.arm();
  page.type(ANSWER);
  const id = page.drafts().idFor(SESSION);
  act(() =>
    page.drafts().saved(
      id,
      {
        revision: 1,
        edit: page.drafts().drafts[id]!.edit,
        sessionId: SESSION,
        attachmentIds: [],
        updatedAt: 1,
      },
      new Map(),
    ),
  );
  page.send();
  page.type(LATER);
  admission.release();
  await settle();
  expect(page.drafts().idFor(SESSION)).toBe(id);
  expect(page.field().value).toBe(BOTH);
});

test("#1051 an admitted answer never returns", async () => {
  const admission = held("put", () => {});
  const page = await answering(admission);
  page.type(LATER);
  admission.release();
  await settle();
  expect(page.socket.frames("ask_user_response")).toMatchObject([
    { answers: { [QUESTION]: ANSWER.trim() } },
  ]);
  expect(page.field().value, "ONLY_NEWER_TEXT").toBe(LATER);
});

test("#1051 an answer over the limit stays in place, once", async () => {
  const page = await mounted({ storage: createMemoryAnswerStorage() });
  const long = `  ${"x".repeat(20_001)} \n`;
  page.type(long);
  page.send();
  await settle();
  expect(page.delivery()).toBe("tooLong");
  expect(page.field().value === long, "OVER_LIMIT_TEXT_UNCHANGED").toBe(true);
});

test("#1051 an answer refused after its sign-in ended reaches no draft", async () => {
  const admission = held("put", noRoom);
  const page = await answering(admission);
  await act(async () => {
    await page.root.authLock.expire("Signed out");
    page.root.authLock.dropContext();
  });
  admission.release();
  await settle();
  expect(page.texts(), "NO_TEXT_ACROSS_SIGN_INS").toEqual([]);
});
