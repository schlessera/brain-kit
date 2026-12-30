// A backend that is neither Claude nor pi, with a bridge-tool prefix of its own
// (#1371): its calls get the same cards and rows, live, replayed and when the
// roster naming the prefix arrives late, and its declaration reads no other
// backend's calls and no other root's.
import { registerToolRowsDom, unregisterToolRowsDom } from "./tool-rows-dom.js";

registerToolRowsDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import type { ServerMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";

import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import type { BackendInfo } from "../../src/lib/api-client.js";
import { bridgeToolOf, isAskExchangeTool } from "../../src/lib/tool-names.js";
import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";

const PREFIX = "odyssey_";
const CHAT = "ithaca";
const PLACE = {
  latitude: 38.3653,
  longitude: 20.7169,
  accuracyMeters: 42,
  place: "Vathy",
  address: "Vathy, Ithaca, Greece",
  retrievedAt: "2026-07-12T09:15:00.000Z",
};
const QUESTIONS = [
  {
    question: "Which harbour first?",
    header: "Harbour",
    multiSelect: false,
    options: [
      { label: "Ithaca", description: "Home" },
      { label: "Pylos", description: "Nestor's court" },
    ],
  },
];
const ANSWERS = { answers: { "Which harbour first?": "Pylos" } };
const ITEMS = [
  { id: "wax", label: "Wax the ears" },
  { id: "mast", label: "Lash the mast" },
];

const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterToolRowsDom);

/** `backends`: each backend's declared prefix, or undefined as a host before the field sends it. */
function rosterOf(backends: Record<string, string | null | undefined>) {
  return Object.fromEntries(
    Object.entries(backends).map(([id, bridgeToolPrefix]) => [
      id,
      { id, ...(bridgeToolPrefix === undefined ? {} : { bridgeToolPrefix }) } as BackendInfo,
    ]),
  );
}
function makeRoot(backends: Record<string, string | null | undefined>, owner = "odyssey") {
  const root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  roots.push(root);
  root.stores.provider.setState({ backends: rosterOf(backends) });
  root.stores.chat.setState({ backendIds: { [CHAT]: owner } });
  root.stores.chat.getState().setActiveSession(CHAT);
  return root;
}
const messages = (root: BrainUiRoot) => root.stores.chat.getState().buffers[CHAT]?.messages ?? [];
const calls = (root: BrainUiRoot) => messages(root).flatMap((message) => message.toolCalls);
const asks = (root: BrainUiRoot) =>
  messages(root).flatMap((message) => message.askUserExchanges ?? []);
const frame = (root: BrainUiRoot, msg: Record<string, unknown>) =>
  root.connection.handleServerMessage({ sessionId: CHAT, ...msg } as ServerMessage);

/** One settled call, streamed as a backend's frames spell it. */
function live(root: BrainUiRoot, toolName: string, output: unknown = PLACE) {
  const call = { turnId: "voyage", toolUseId: "loom", toolName };
  frame(root, { type: "text_delta", turnId: "voyage", text: "Looking. " });
  frame(root, { type: "tool_use_start", ...call });
  frame(root, { type: "tool_use_complete", ...call, input: {} });
  frame(root, {
    type: "tool_result",
    turnId: "voyage",
    toolUseId: "loom",
    output: JSON.stringify(output),
    isError: false,
  });
  root.connection.flushChatDeltas();
}
const replayed = (spell: (name: string) => string): SessionHistoryMessage => ({
  role: "assistant",
  content: "",
  toolCalls: [
    { id: "ask", name: spell("ask_user"), input: { questions: QUESTIONS }, output: ANSWERS },
    {
      id: "rank",
      name: spell("ask_user_rank"),
      input: { prompt: "Which first?", items: ITEMS },
      output: { order: ["mast", "wax"], unchanged: false },
    },
    {
      id: "list",
      name: spell("ask_user_list"),
      input: { prompt: "Which?", scale: [{ label: "Yes" }], items: ITEMS },
      output: { answers: { wax: "Yes" }, skipped: ["mast"] },
    },
    { id: "place", name: spell("get_current_location"), input: {}, output: PLACE },
  ].map((call) => ({ ...call, output: JSON.stringify(call.output), isError: false })),
});
const replay = (root: BrainUiRoot, spell: (name: string) => string) =>
  frame(root, { type: "session_history", messages: [replayed(spell)] });

const noop = () => {};
function rows(root: BrainUiRoot) {
  const view = render(
    <BrainUiProvider root={root}>
      {messages(root).map((message) => (
        <MessageBubble
          key={message.id}
          message={message}

          onToolApproval={noop}
          onAskUserSubmit={noop}
          onAskUserCancel={noop}
          onAskUserListSubmit={noop}
        />
      ))}
    </BrainUiProvider>,
  );
  return view.container.textContent ?? "";
}

describe("a declared custom prefix", () => {
  test("gives a live call its card's summary, and leaves the streamed name alone", () => {
    const root = makeRoot({ odyssey: PREFIX });
    live(root, `${PREFIX}get_current_location`);
    expect(calls(root)[0]!.name, "STREAMED_NAME_KEPT").toBe(`${PREFIX}get_current_location`);
    const text = rows(root);
    expect(text, "THIRD_BACKEND_LOCATION_ROW").toContain("Vathy");
    expect(text).not.toContain(PREFIX);
  });

  test("rebuilds every ask card and row from a replayed transcript", () => {
    const root = makeRoot({ odyssey: PREFIX });
    replay(root, (name) => PREFIX + name);
    expect(
      asks(root).map((ask) => ask.requestId),
      "THIRD_BACKEND_REPLAYED_ASKS",
    ).toEqual(["ask", "rank", "list"]);
    expect(asks(root)[0]!.answers).toEqual(ANSWERS.answers);
    expect(asks(root)[1]!.order).toEqual(["mast", "wax"]);
    const text = rows(root);
    expect(text).toContain("Pylos");
    expect(text).toContain("Vathy");
  });

  test("applies to calls that arrived before the roster naming it", () => {
    const root = makeRoot({});
    replay(root, (name) => PREFIX + name);
    expect(asks(root)).toEqual([]);
    root.stores.provider.setState({ backends: rosterOf({ odyssey: PREFIX }) });
    expect(
      asks(root).map((ask) => ask.requestId),
      "LATE_ROSTER_RESTAMPS",
    ).toEqual(["ask", "rank", "list"]);
    expect(rows(root)).toContain("Vathy");
    cleanup();
    // And the reverse: a declaration that is withdrawn takes its cards with it.
    root.stores.provider.setState({ backends: rosterOf({ odyssey: "" }) });
    expect(asks(root)).toEqual([]);
  });

  test("applies to calls that arrived before the chat's owner was known", () => {
    const root = makeRoot({ odyssey: PREFIX });
    root.stores.chat.setState({ backendIds: {} });
    live(root, `${PREFIX}get_current_location`);
    expect(calls(root).map(bridgeToolOf)).toEqual([null]);
    root.stores.chat.setState({ backendIds: { [CHAT]: "odyssey" } });
    expect(calls(root).map(bridgeToolOf), "LATE_OWNER_RESTAMPS").toEqual(["get_current_location"]);
  });
});

describe("a question the host has raised, when the roster arrives after it", () => {
  const open = (id: string, name: string, output?: string): SessionHistoryMessage => ({
    role: "assistant",
    content: "",
    toolCalls: [{ id, name, input: { questions: QUESTIONS }, ...(output ? { output } : {}) }],
  });
  const raise = (root: BrainUiRoot, fields: Record<string, unknown> = {}) =>
    frame(root, {
      type: "ask_user_request",
      turnId: "voyage",
      requestId: "ask",
      questions: QUESTIONS,
      ...fields,
    });
  const arrive = (root: BrainUiRoot, prefix: string) =>
    root.stores.provider.setState({ backends: rosterOf({ odyssey: prefix }) });

  test("keeps its turn, which its answer must carry", () => {
    const root = makeRoot({});
    frame(root, { type: "session_history", messages: [open("ask", `${PREFIX}ask_user`)] });
    raise(root);
    const [before] = asks(root);
    expect(before?.turnId).toBe("voyage");
    arrive(root, PREFIX);
    expect(asks(root), "LATE_ROSTER_KEEPS_LIVE_QUESTION").toEqual([before!]);
    expect(calls(root).filter(isAskExchangeTool)).toHaveLength(1);
  });

  test("keeps the answer given before it", () => {
    const root = makeRoot({});
    frame(root, { type: "session_history", messages: [open("ask", `${PREFIX}ask_user`)] });
    raise(root);
    root.stores.chat.getState().submitAskUserAnswers(CHAT, "ask", ANSWERS.answers);
    arrive(root, PREFIX);
    expect(asks(root)[0]!.answers, "LATE_ROSTER_KEEPS_GIVEN_ANSWER").toEqual(ANSWERS.answers);
  });

  test("moves a deferred question onto its own call, once and still awaiting", () => {
    const root = makeRoot({});
    frame(root, {
      type: "session_history",
      messages: [
        open("ask", `${PREFIX}ask_user`, JSON.stringify(ASK_DEFERRED_PAYLOAD)),
        { role: "assistant", content: "The question stays open.", toolCalls: [] },
      ],
    });
    // Its call is not known to be a question yet, so the last answer draws it.
    raise(root, { awaiting: true });
    arrive(root, PREFIX);
    expect(
      messages(root).map((message) =>
        (message.askUserExchanges ?? []).map((ask) => [ask.requestId, ask.turnId, ask.awaiting]),
      ),
      "LATE_ROSTER_ONE_CARD_ON_ITS_CALL",
    ).toEqual([[["ask", "voyage", true]], []]);
  });

  test("stays when the prefix makes its call another tool: the host asked it", () => {
    const root = makeRoot({});
    frame(root, { type: "session_history", messages: [open("ask", "ask_user")] });
    raise(root);
    arrive(root, PREFIX);
    expect(
      asks(root).map((ask) => [ask.requestId, ask.turnId]),
      "HOST_QUESTION_OUTLIVES_ITS_NAME",
    ).toEqual([["ask", "voyage"]]);
  });

  test("keeps an answered one whose call becomes another tool", () => {
    const root = makeRoot({});
    frame(root, { type: "session_history", messages: [open("ask", "ask_user")] });
    raise(root);
    root.stores.chat.getState().submitAskUserAnswers(CHAT, "ask", ANSWERS.answers);
    arrive(root, PREFIX);
    expect(
      asks(root).map((ask) => [ask.turnId, ask.answers]),
      "ANSWERED_QUESTION_OUTLIVES_ITS_NAME",
    ).toEqual([["voyage", ANSWERS.answers]]);
  });

  test("leaves the card of a call whose meaning does not change", () => {
    const root = makeRoot({});
    const [bare] = open("bare", "ask_user").toolCalls;
    const [prefixed] = open("prefixed", "mcp__brain-ui__ask_user").toolCalls;
    frame(root, {
      type: "session_history",
      messages: [{ role: "assistant", content: "", toolCalls: [bare!, prefixed!] }],
    });
    expect(asks(root).map((ask) => ask.requestId)).toEqual(["bare", "prefixed"]);
    arrive(root, "");
    expect(
      asks(root).map((ask) => ask.requestId),
      "UNCHANGED_CALL_KEEPS_ITS_CARD",
    ).toEqual(["bare"]);
  });
});

describe("one backend's prefix", () => {
  test("classifies no call of another backend in the same root", () => {
    const backends = { odyssey: PREFIX, pi: "", claude: "mcp__brain-ui__", trireme: null };
    const recognized = (owner: string, name: string) => {
      const root = makeRoot(backends, owner);
      live(root, name);
      expect(calls(root)).toHaveLength(1);
      return bridgeToolOf(calls(root)[0]!);
    };
    const tool = "get_current_location";
    expect(recognized("odyssey", PREFIX + tool)).toBe(tool);
    expect(recognized("pi", tool)).toBe(tool);
    expect(recognized("claude", `mcp__brain-ui__${tool}`)).toBe(tool);
    // Its own tool that happens to share the bare name is not the bridge's.
    for (const [owner, name] of [
      ["pi", PREFIX + tool],
      ["claude", PREFIX + tool],
      ["odyssey", tool],
      ["odyssey", `mcp__brain-ui__${tool}`],
      ["trireme", tool],
      ["odyssey", `${PREFIX}${tool}s`],
      ["odyssey", `other_${PREFIX}${tool}`],
    ] as const)
      expect(recognized(owner, name), `FOREIGN_NAME ${owner} ${name}`).toBeNull();
  });

  test("a foreign tool that shares a bridge tool's name is drawn as any other tool", () => {
    const root = makeRoot({ odyssey: PREFIX });
    live(root, "get_current_location");
    expect(rows(root), "FOREIGN_BARE_NAME_ROW").not.toContain("±42 m");
    const own = makeRoot({ odyssey: PREFIX });
    live(own, `${PREFIX}get_current_location`);
    cleanup();
    expect(rows(own)).toContain("±42 m");
  });

  test("stays in the root whose host declared it", () => {
    const declared = makeRoot({ odyssey: PREFIX });
    const other = makeRoot({ odyssey: "" });
    for (const root of [declared, other]) replay(root, (name) => PREFIX + name);
    expect(asks(declared)).toHaveLength(3);
    expect(asks(other), "ANOTHER_ROOT_UNTOUCHED").toEqual([]);
  });
});

test("a host that sends no prefix, and old transcripts, keep today's recognition", () => {
  for (const [label, backends, owner, spell] of [
    ["Claude, older host", { claude: undefined }, "claude", (n: string) => `mcp__brain-ui__${n}`],
    ["pi, older host", { pi: undefined }, "pi", (n: string) => n],
    [
      "Claude, renamed server",
      { claude: "mcp__brain-ui__" },
      "claude",
      (n: string) => `mcp__brain_ui__${n}`,
    ],
    ["Claude", { claude: "mcp__brain-ui__" }, "claude", (n: string) => `mcp__brain-ui__${n}`],
    ["pi", { pi: "" }, "pi", (n: string) => n],
  ] as const) {
    const root = makeRoot(backends, owner);
    replay(root, spell);
    expect(asks(root), `${label}: ask cards`).toHaveLength(3);
    expect(calls(root).filter(isAskExchangeTool), `${label}: ask calls`).toHaveLength(3);
    // A first-party call carries no extra field: its name says what it is.
    expect(
      calls(root).some((call) => "bridgeTool" in call),
      `${label}: unstamped`,
    ).toBe(false);
    expect(rows(root), `${label}: location row`).toContain("Vathy");
    cleanup();
  }
});
