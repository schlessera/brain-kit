// Every renderer, built in or not, reads the public `ToolCallView` through the
// real registry and timeline (#1373). Each built-in case asserts something only
// that tool's own entry draws, so dropping an entry cannot pass by falling
// through to the generic renderer.
import { registerToolRowsDom, unregisterToolRowsDom } from "./tool-rows-dom.js";

registerToolRowsDom();

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ToolCallView } from "@schlessera/brain-ui-sdk/client";

import { BrainUiProvider } from "../../src/root-context.js";
import { createBrainUiRoot, type BrainUiRoot } from "../../src/root.js";
import type { ToolCall } from "../../src/stores/chat-store.js";
import { oarsPack } from "../fixtures/third-party-tool-renderer.js";
import { ToolMessage } from "../tool-message.js";

const CHAT = "ithaca";
const roots: BrainUiRoot[] = [];
afterEach(() => {
  cleanup();
  for (const root of roots.splice(0)) root.dispose();
});
afterAll(unregisterToolRowsDom);

/** The opened row of one call, as the timeline of a chat on `backend` draws it. */
function row(backend: string, call: Partial<ToolCallView> & { name: string }): HTMLElement {
  const root = createBrainUiRoot({ storage: null, request: async () => Response.json({}) });
  roots.push(root);
  root.renderers.register(oarsPack);
  root.stores.chat.setState({ backendIds: { [CHAT]: backend } });
  root.stores.chat.getState().setActiveSession(CHAT);
  // A replayed call has no `inputJson` and no timing, whatever the store's type says.
  const toolCall = { id: "loom", input: {}, status: "complete", ...call } as ToolCall;
  const { container } = render(
    <BrainUiProvider root={root}>
      <ToolMessage live toolCalls={[toolCall]} onApproval={() => {}} />
    </BrainUiProvider>,
  );
  const opened = container.querySelector<HTMLElement>('[data-tool-call="loom"]')!;
  fireEvent.click(opened.querySelector("button.bk-row")!);
  return opened;
}
const textOf = (view: HTMLElement) => view.textContent ?? "";

describe("a third-party renderer", () => {
  test("draws a settled call with its timing", () => {
    const text = textOf(
      row("odyssey", {
        name: "row_ship",
        input: { harbour: "Pylos" },
        inputJson: '{"harbour":"Pylos"}',
        output: "Nestor's beach",
        startedAt: 1000,
        endedAt: 4000,
      }),
    );
    for (const part of [
      "Rowing",
      "to Pylos",
      "3 seconds at the oars",
      'complete: {"harbour":"Pylos"}',
      "Landed: Nestor's beach",
    ])
      expect(text).toContain(part);
  });

  test("draws a call whose input is still streaming", () => {
    const text = textOf(
      row("odyssey", { name: "row_ship", inputJson: '{"harb', status: "streaming" }),
    );
    expect(text).toContain('streaming: {"harb');
    expect(text).not.toContain("Landed");
  });

  test("draws a replayed call without streamed input or timing", () => {
    const text = textOf(
      row("odyssey", { name: "row_ship", input: { harbour: "Ithaca" }, output: "Home" }),
    );
    expect(text).toContain("complete: no streamed input");
    expect(text).toContain("no timing");
    expect(text).toContain("Landed: Home");
  });

  test("draws a failed call", () => {
    const text = textOf(
      row("odyssey", { name: "row_ship", output: "Scylla", isError: true, status: "complete" }),
    );
    expect(text).toContain("Ran aground: Scylla");
  });

  test("keeps to its own backend", () => {
    expect(textOf(row("claude", { name: "row_ship", output: "Home" }))).not.toContain("Landed");
  });
});

/** One call per Claude tool, and what only its own entry draws. */
const CLAUDE_CALLS: Record<
  string,
  { input: Record<string, unknown>; output: string; shows: string[]; selector?: string }
> = {
  Bash: {
    input: { command: "ls hull/", description: "List the hull" },
    output: "keel",
    // The description also appears under the command, so the header is checked alone.
    shows: ["header:List the hull"],
  },
  Edit: {
    input: { file_path: "ithaca/raft.md", old_string: "20 logs", new_string: "21 logs" },
    output: "done",
    shows: ["header:raft.md", "-20 logs", "+21 logs"],
  },
  Write: {
    input: { file_path: "ithaca/raft.md", content: "Twenty logs" },
    output: "done",
    shows: ["header:raft.md", "Twenty logs"],
  },
  NotebookEdit: {
    input: { notebook_path: "ithaca/stars.ipynb", new_source: "1" },
    output: "done",
    shows: ["header:stars.ipynb"],
  },
  Read: {
    input: { file_path: "ithaca/raft.md", offset: 10, limit: 20 },
    output: "Twenty logs",
    shows: ["header:raft.md · 10–30", "header:1 lines"],
  },
  Grep: {
    input: { pattern: "log" },
    output: "raft.md:1:Twenty logs",
    shows: ["header:log", "header:1 matches"],
    selector: "mark",
  },
  Glob: {
    input: { pattern: "ithaca/*.md" },
    output: "ithaca/raft.md",
    shows: ["header:ithaca/*.md", "header:1 file"],
  },
  WebSearch: {
    input: { query: "trade winds" },
    output: '[{"title": "Winds", "url": "https://winds.example/now"}]',
    shows: ["header:trade winds"],
    selector: 'a[href="https://winds.example/now"]',
  },
  WebFetch: {
    input: { url: "https://winds.example/now?today=1" },
    output: "**Fair** wind",
    shows: ["header:winds.example/now"],
    selector: "strong",
  },
  Agent: {
    input: { description: "Scout the shore" },
    output: "**No** giants",
    shows: ["header:Scout the shore"],
    selector: "strong",
  },
  Skill: {
    input: { skill: "sail", args: "--fast" },
    output: "done",
    shows: ["header:sail --fast"],
  },
  LSP: {
    input: { operation: "definition", file_path: "ithaca/raft.ts" },
    output: "done",
    shows: ["header:definition · raft.ts"],
  },
};

describe("the Claude renderers", () => {
  for (const [name, { input, output, shows, selector }] of Object.entries(CLAUDE_CALLS)) {
    test(`${name} is drawn by its own entry`, () => {
      const view = row("claude", { name, input, output });
      const header = view.querySelector("button.bk-row")!.textContent ?? "";
      for (const expected of shows) {
        const inHeader = expected.startsWith("header:");
        expect(inHeader ? header : textOf(view), `${name}_ENTRY`).toContain(
          inHeader ? expected.slice("header:".length) : expected,
        );
      }
      if (selector) expect(view.querySelector(selector), `${name}_ENTRY`).not.toBeNull();
    });

    test(`${name} shows an error as its own text and a streaming input as pending`, () => {
      const failed = row("claude", { name, input, output: "The **mast** broke", isError: true });
      expect(textOf(failed)).toContain("The **mast** broke");
      cleanup();
      const streaming = row("claude", { name, inputJson: '{"par', status: "streaming" });
      expect(textOf(streaming), `${name}_STREAMING`).toContain("Preparing input…");
    });
  }
});
