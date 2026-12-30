// A tool result the replayed history cut (#4652), as the transcript draws it.
// The host marks each call whose output it had to cut (`outputCut`): a JSON
// result comes back with no output at all, a plain-text one with its start.
// Each case sends the host's own `session_history` frame through the real
// client handler into the store and draws the stored message through its
// `MessageBubble`, opened as a reader opens it: the timeline row draws the
// kit's `ToolResultCut` in place of the renderer's output, for every renderer
// tier, offers no Copy output for a result it does not have, and a cut ask
// exchange reads as answered, with its answer not shown. Keyless, mounted in
// happy-dom.
import { registerToolResultCutDom, unregisterToolResultCutDom } from "./tool-result-cut-dom.js";

registerToolResultCutDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render as mount, within } from "@testing-library/react";
import * as framerMotion from "framer-motion";
import type { ReactNode } from "react";
import { GET_CURRENT_LOCATION_CONTRACT, visibleToolName } from "@schlessera/brain-ui-sdk/client";
import type { ServerMessage, SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { GITHUB_TOOL_NAMES, GMAIL_TOOL_NAMES } from "@schlessera/brain-ui-sdk/tool-contracts";
import { withSubmittedAnswer } from "../../src/components/chat/answer-text.js";
import { MessageBubble } from "../../src/components/chat/message-bubble.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import { BrainUiProvider, useRootStore } from "../../src/root-context.js";
import type { ChatMessage } from "../../src/stores/chat-store.js";

const SESSION = "s-cut";
const NO_MESSAGES: ChatMessage[] = [];
type HistoryCall = SessionHistoryMessage["toolCalls"][number];

const roots: BrainUiRoot[] = [];
/** Every request a root made, so a test can prove the card asked for nothing. */
const requested: string[] = [];
afterEach(async () => {
  await act(async () => {
    cleanup();
    for (const root of roots.splice(0)) root.dispose();
  });
  requested.length = 0;
});
afterAll(async () => {
  await act(async () => cleanup());
  await unregisterToolResultCutDom();
});

/**
 * The root's provider, with animations skipped: a row that opens animates its
 * height, and happy-dom rejects a cancelled animation's `finished` promise.
 * Read through the namespace: another render test in the same worker may have
 * replaced framer-motion with plain elements and no `MotionConfig`.
 */
const MotionConfig = (framerMotion as Partial<typeof framerMotion>).MotionConfig;
const Provided = ({ root, children }: { root: BrainUiRoot; children: ReactNode }) => (
  <BrainUiProvider root={root}>
    {MotionConfig ? <MotionConfig skipAnimations>{children}</MotionConfig> : children}
  </BrainUiProvider>
);

/** The transcript as the chat draws it: each stored message through its own `MessageBubble`. */
function Transcript() {
  const messages = useRootStore("chat", (s) => s.buffers[SESSION]?.messages ?? NO_MESSAGES);
  return (
    <>
      {messages.map((message) => (
        <MessageBubble
          key={message.id}
          message={message}
          onToolApproval={() => {}}
          onAskUserSubmit={() => {}}
          onAskUserCancel={() => {}}
          onAskUserListSubmit={() => {}}
          onAskUserRankSubmit={() => {}}
          onAskUserFormSubmit={() => {}}
        />
      ))}
    </>
  );
}

/** A session whose replayed history holds `toolCalls` in one answer, drawn from the store. */
function replay(toolCalls: HistoryCall[], backend?: "claude" | "pi") {
  const root = createBrainUiRoot({
    storage: null,
    request: async (url: string) => {
      requested.push(String(url));
      return new Response("{}", { status: 404 });
    },
  });
  roots.push(root);
  root.stores.chat.getState().setActiveSession(SESSION);
  if (backend)
    root.stores.chat.setState((s) => ({ backendIds: { ...s.backendIds, [SESSION]: backend } }));
  root.connection.handleServerMessage({
    type: "session_history",
    sessionId: SESSION,
    messages: [
      { role: "user", content: "Odysseus asks what the voyage left behind.", toolCalls: [] },
      {
        role: "assistant",
        content: "",
        toolCalls,
        parts: toolCalls.map((_, toolIndex) => ({ kind: "tool", toolIndex })),
      },
    ],
  } as unknown as ServerMessage);
  const view = mount(
    <Provided root={root}>
      <Transcript />
    </Provided>,
  );
  return { view, root };
}

/** Replay one call and open its row as a reader does: the run's summary row, then the call. */
function openRow(call: HistoryCall, backend?: "claude" | "pi") {
  const { view, root } = replay([call], backend);
  fireEvent.click(view.getByRole("button", { name: "1 step" }));
  const row = view.container.querySelector<HTMLElement>(`[data-tool-call='${call.id}']`)!;
  fireEvent.click(row.querySelector("button")!);
  return { view, root, row };
}

/** An element as its markup, so a failing assertion prints a string, not a DOM graph. */
const html = (el: Element | null | undefined) => el?.outerHTML ?? null;
const copyOutput = (row: HTMLElement) =>
  within(row)
    .queryAllByRole("button", { name: "Copy output" })
    .map((el) => html(el));
const controlsWith = (root: HTMLElement, words: string) =>
  [...root.querySelectorAll("a, button, [role='button'], [role='link'], [href]")]
    .filter((el) => el.textContent?.includes(words))
    .map(html);

/** The kit's words, as `ToolResultCut` draws them. */
const withheldWords = (source?: string) =>
  `${source ? `This ${source} result` : "This result"} is too large to show here: reloading the chat left it out. Brain received all of it when the tool ran.`;
const startWords =
  "This result is too large to show here in full: reloading the chat kept only its start, shown above. Brain received all of it when the tool ran.";
/** What a renderer's empty or failed state would say instead of the truth. */
const MISLEADING =
  /no output|returned nothing|no results|no matches|no files|can.t be shown|can.t load|not posted|no result|failed/i;

const claude = (name: string) => visibleToolName(name, "mcp__brain-ui__");

describe("the replayed marker reaches the store", () => {
  test("a cut call keeps `outputCut`, and an uncut one carries none", () => {
    const { root } = replay([
      { id: "cut", name: "Bash", input: { command: "brain search --json raft" }, outputCut: true },
      { id: "whole", name: "Bash", input: { command: "echo ithaca" }, output: "ithaca" },
    ]);
    const calls = root.stores.chat
      .getState()
      .buffers[SESSION]!.messages.flatMap((m) => m.toolCalls);
    expect(calls.find((t) => t.id === "cut")?.outputCut, "CUT_MARKER_REACHES_STORE").toBe(true);
    expect(calls.find((t) => t.id === "cut")?.output).toBeUndefined();
    expect("outputCut" in calls.find((t) => t.id === "whole")!, "CUT_MARKER_ONLY_WHEN_CUT").toBe(
      false,
    );
  });
});

describe("a withheld result: the row draws the note in place of the renderer's output", () => {
  const tiers: {
    tier: string;
    call: HistoryCall;
    source?: string;
    backend?: "claude" | "pi";
  }[] = [
    {
      tier: "bind: a GitHub issue read",
      call: {
        id: "gh-read",
        name: claude(GITHUB_TOOL_NAMES.read),
        input: { repository: "odysseus/ithaca", number: 12 },
        outputCut: true,
      },
      source: "GitHub",
    },
    {
      tier: "bind: a GitHub issue search",
      call: {
        id: "gh-search",
        name: claude(GITHUB_TOOL_NAMES.search),
        input: { repository: "odysseus/ithaca", query: "raft" },
        outputCut: true,
      },
      source: "GitHub",
    },
    {
      tier: "bind: the chat UI's own location tool",
      call: {
        id: "where",
        name: claude(GET_CURRENT_LOCATION_CONTRACT.name),
        input: {},
        outputCut: true,
      },
    },
    {
      tier: "Gmail: a message read",
      call: {
        id: "gm-read",
        name: claude(GMAIL_TOOL_NAMES.read),
        input: { target: "message", id: "m-raft", view: "content" },
        outputCut: true,
      },
      source: "Gmail",
    },
    {
      tier: "Gmail: a search",
      call: {
        id: "gm-search",
        name: visibleToolName(GMAIL_TOOL_NAMES.search, ""),
        input: { query: "from:calypso raft", view: "content" },
        outputCut: true,
      },
      source: "Gmail",
    },
    {
      tier: "Apify: an Actor's results",
      call: {
        id: "apify",
        name: "brain_apify_results",
        input: { run: "run-aeolus" },
        outputCut: true,
      },
      source: "Apify",
    },
    {
      tier: "search results: Claude's brain_search",
      call: {
        id: "search",
        name: "mcp__brain__brain_search",
        input: { query: "raft" },
        outputCut: true,
      },
    },
    {
      tier: "search results: pi's brain_search",
      call: { id: "pi-search", name: "brain_search", input: { query: "raft" }, outputCut: true },
      backend: "pi",
    },
    {
      tier: "Claude: Bash printing JSON",
      call: {
        id: "bash",
        name: "Bash",
        input: { command: "brain search --json raft" },
        outputCut: true,
      },
    },
    {
      tier: "pi: bash printing JSON",
      call: {
        id: "pi-bash",
        name: "bash",
        input: { command: "brain search --json raft" },
        outputCut: true,
      },
      backend: "pi",
    },
    {
      tier: "generic: an untyped MCP tool's JSON",
      call: {
        id: "oracle",
        name: "mcp__olympus__oracle_query",
        input: { question: "Which way home?" },
        outputCut: true,
      },
    },
  ];
  for (const { tier, call, source, backend } of tiers) {
    test(`${tier}: the note, no renderer state, no Copy output`, () => {
      const { row } = openRow(call, backend);
      const note = row.querySelector("[data-tool-result-cut]");
      expect(html(note), "CUT_ROW_DRAWS_NOTE").not.toBeNull();
      expect(note!.getAttribute("data-tool-result-cut"), "CUT_ROW_KEPT_NONE").toBe("none");
      expect(note!.textContent, "CUT_ROW_NOTE_WORDS").toBe(withheldWords(source));
      expect(row.textContent ?? "", "CUT_ROW_NOTHING_MISLEADING").not.toMatch(MISLEADING);
      expect(copyOutput(row), "CUT_NO_COPY_OUTPUT").toEqual([]);
    });
  }

  test("a withheld Gmail read offers no rest and asks the host for nothing", () => {
    const { view, row } = openRow({
      id: "gm-rest",
      name: claude(GMAIL_TOOL_NAMES.read),
      input: { target: "thread", id: "t-raft", view: "content" },
      outputCut: true,
    });
    expect(html(row.querySelector("[data-tool-result-cut]")), "CUT_ROW_DRAWS_NOTE").not.toBeNull();
    expect(
      html(row.querySelector("[data-gmail-message], [data-gmail-thread], [data-gmail-detail]")),
      "no Gmail card",
    ).toBeNull();
    expect(controlsWith(view.container, "Show the rest"), "CUT_GMAIL_NO_SHOW_REST").toEqual([]);
    expect(requested, "CUT_GMAIL_ASKS_NOTHING").toEqual([]);
  });
});

describe("a kept start: the renderer draws the start, the row draws the note below it", () => {
  const LOG = Array.from({ length: 400 }, (_, i) => `day ${i + 1}: the raft holds`).join("\n");
  const head = `${LOG.slice(0, 2000)}\n…[${LOG.length - 2000} chars elided]`;
  const tiers: { tier: string; call: HistoryCall; backend?: "claude" | "pi" }[] = [
    {
      tier: "Claude: Bash",
      call: {
        id: "log",
        name: "Bash",
        input: { command: "cat raft.log" },
        output: head,
        outputCut: true,
      },
    },
    {
      tier: "generic: an untyped MCP tool",
      call: {
        id: "log-mcp",
        name: "mcp__olympus__ship_log",
        input: { ship: "raft" },
        output: head,
        outputCut: true,
      },
    },
  ];
  for (const { tier, call, backend } of tiers) {
    test(`${tier}: the start as today, then the note`, () => {
      const { row } = openRow(call, backend);
      const pre = [...row.querySelectorAll("pre")].find((el) =>
        el.textContent?.includes("chars elided]"),
      );
      expect(html(pre), "CUT_START_DRAWN").not.toBeUndefined();
      const note = row.querySelector("[data-tool-result-cut]");
      expect(html(note), "CUT_START_NOTE").not.toBeNull();
      expect(note!.getAttribute("data-tool-result-cut"), "CUT_START_KEPT").toBe("start");
      expect(note!.textContent, "CUT_START_NOTE_WORDS").toBe(startWords);
      expect(
        pre!.compareDocumentPosition(note!) & Node.DOCUMENT_POSITION_FOLLOWING,
        "CUT_START_NOTE_BELOW_HEAD",
      ).toBeTruthy();
    });
  }
});

describe("a cut ask exchange reads answered, its answer not shown", () => {
  const WITHHELD = "you answered · reloading the chat left the answer out";
  const kinds: { kind: string; call: HistoryCall; labels: string[] }[] = [
    {
      kind: "ask_user, one question",
      call: {
        id: "ask-one",
        name: "mcp__brain-ui__ask_user",
        input: {
          questions: [
            {
              question: "Which harbour first?",
              header: "Harbour",
              multiSelect: false,
              options: [
                { label: "Ithaca", description: "Home" },
                { label: "Pylos", description: "Nestor's court" },
              ],
            },
          ],
        },
        outputCut: true,
      },
      labels: ["Ithaca", "Pylos"],
    },
    {
      kind: "ask_user, two questions",
      call: {
        id: "ask-two",
        name: "mcp__brain-ui__ask_user",
        input: {
          questions: [
            {
              question: "Which harbour first?",
              header: "Harbour",
              multiSelect: false,
              options: [{ label: "Ithaca" }, { label: "Pylos" }],
            },
            {
              question: "Who keeps watch?",
              header: "Watch",
              multiSelect: true,
              options: [{ label: "Eurylochus" }, { label: "Elpenor" }],
            },
          ],
        },
        outputCut: true,
      },
      labels: ["Ithaca", "Pylos", "Eurylochus", "Elpenor"],
    },
    {
      kind: "ask_user_list",
      call: {
        id: "ask-list",
        name: "mcp__brain-ui__ask_user_list",
        input: {
          prompt: "How did the gifts land?",
          scale: [{ label: "kept" }, { label: "given away" }],
          items: [
            { id: "bow", label: "The great bow" },
            { id: "cloak", label: "Purple cloak" },
          ],
        },
        outputCut: true,
      },
      labels: ["The great bow", "Purple cloak", "kept", "given away"],
    },
    {
      kind: "ask_user_rank",
      call: {
        id: "ask-rank",
        name: "mcp__brain-ui__ask_user_rank",
        input: {
          prompt: "Which landfall first?",
          items: [
            { id: "aeaea", label: "Aeaea" },
            { id: "ogygia", label: "Ogygia" },
            { id: "scheria", label: "Scheria" },
          ],
        },
        outputCut: true,
      },
      labels: ["Aeaea", "Ogygia", "Scheria"],
    },
    {
      kind: "ask_user_form",
      call: {
        id: "ask-form",
        name: "mcp__brain-ui__ask_user_form",
        input: {
          prompt: "How shall we sail?",
          nodes: [
            {
              id: "route",
              kind: "single",
              header: "Route",
              prompt: "Which strait?",
              options: [{ label: "Scylla's side" }, { label: "Charybdis's side" }],
            },
            {
              id: "order",
              kind: "rank",
              prompt: "Which crew rows first?",
              items: [
                { id: "port", label: "Port oars" },
                { id: "starboard", label: "Starboard oars" },
              ],
            },
          ],
        },
        outputCut: true,
      },
      labels: ["Scylla's side", "Charybdis's side", "Port oars", "Starboard oars"],
    },
  ];
  for (const { kind, call, labels } of kinds) {
    test(`${kind}: answered, with no answer it does not have`, () => {
      const { view, root } = replay([call]);
      const exchange = root.stores.chat
        .getState()
        .buffers[SESSION]!.messages.flatMap((m) => m.askUserExchanges ?? [])
        .find((e) => e.requestId === call.id);
      expect(exchange?.cancelled, "ASK_WITHHELD_NOT_CANCELLED").toBeUndefined();
      expect(
        html(view.container.querySelector("[data-ask-waiting]")),
        "ASK_WITHHELD_NOT_OPEN",
      ).toBeNull();
      const text = view.container.textContent ?? "";
      expect(text, "ASK_WITHHELD_READS_ANSWERED").toContain("Answered");
      expect(text, "ASK_WITHHELD_LINE").toContain(WITHHELD);
      expect(text, "ASK_WITHHELD_NOT_DISMISSED").not.toMatch(
        /unanswered|dismissed|needs your input/i,
      );
      for (const label of labels)
        expect(text, `ASK_WITHHELD_SHOWS_NO_ANSWER: ${label}`).not.toContain(label);
      expect(
        view.queryAllByRole("button", { name: /submit|dismiss|ask again/i }).map(html),
        "ASK_WITHHELD_TAKES_NO_ANSWER",
      ).toEqual([]);
    });
  }

  test("an answer this device still holds is shown over a withheld record", () => {
    const shown = withSubmittedAnswer(
      { requestId: "ask-one", questions: [], answers: {}, answerWithheld: true },
      {
        requestId: "ask-one",
        submissionId: "sub-1",
        sessionId: SESSION,
        state: "awaiting",
        payload: { kind: "ask_user", answers: { "Which harbour first?": "Ithaca" } },
        submittedAt: 0,
      },
    );
    expect(shown.answerWithheld, "ASK_WITHHELD_CLEARED_BY_OWN_ANSWER").toBeUndefined();
    expect(shown.answers).toEqual({ "Which harbour first?": "Ithaca" });
  });

  test("an answer the host confirmed and this device still holds is shown over a withheld record", () => {
    const shown = withSubmittedAnswer(
      { requestId: "ask-one", questions: [], answers: {}, answerWithheld: true },
      {
        requestId: "ask-one",
        submissionId: "sub-1",
        sessionId: SESSION,
        state: "answered",
        payload: { kind: "ask_user", answers: { "Which harbour first?": "Ithaca" } },
        submittedAt: 0,
      },
    );
    expect(shown.answerWithheld, "ASK_WITHHELD_CLEARED_BY_CONFIRMED_ANSWER").toBeUndefined();
    expect(shown.answers, "ASK_WITHHELD_SHOWS_CONFIRMED_ANSWER").toEqual({
      "Which harbour first?": "Ithaca",
    });
  });
});
