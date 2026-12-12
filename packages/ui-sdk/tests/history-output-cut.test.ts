// A replayed tool call's `outputCut` marker (#4652) is additive: a history
// frame that carries it parses and keeps it, with or without the elided
// output beside it, and a frame without it parses exactly as before. A value
// this build cannot read is dropped on its own; it never costs the history.
import { describe, expect, test } from "bun:test";

import type { SessionHistoryMessage } from "../src/protocol.js";
import { parseServerMessage } from "../src/schemas.js";

const parse = (frame: unknown) => parseServerMessage(JSON.stringify(frame));

const history = (call: Record<string, unknown>) => ({
  type: "session_history",
  sessionId: "s1",
  messages: [
    {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "toolu_1", name: "brain_github_issue_read", input: { number: 388 }, ...call },
      ],
    },
  ],
});

function call(frame: unknown): SessionHistoryMessage["toolCalls"][number] {
  const out = parse(frame);
  if (!out.ok) throw new Error(`HISTORY_FRAME_KEPT: ${out.error}`);
  if (out.message.type !== "session_history") throw new Error("not a history frame");
  return out.message.messages[0]!.toolCalls[0]!;
}

describe("session_history tool calls: outputCut (#4652)", () => {
  test("a withheld typed output: the marker and no output", () => {
    const replayed = call(history({ outputCut: true }));
    expect(replayed.outputCut, "HISTORY_MARKER_KEPT").toBe(true);
    expect(replayed).not.toHaveProperty("output");
  });

  test("a cut plain-text output: the marker beside the elided text", () => {
    const output = "[00001] axe 1 lined up\n…[88000 chars elided]";
    const replayed = call(history({ output, outputCut: true }));
    expect(replayed.outputCut).toBe(true);
    expect(replayed.output).toBe(output);
  });

  test("an uncut output parses exactly as before", () => {
    const replayed = call(history({ output: '{"ok":true}' }));
    expect(replayed).toEqual({
      id: "toolu_1",
      name: "brain_github_issue_read",
      input: { number: 388 },
      output: '{"ok":true}',
    });
  });

  for (const bad of ["yes", false, 1, null, {}]) {
    test(`an unreadable marker (${JSON.stringify(bad)}) is dropped and the history kept`, () => {
      const replayed = call(history({ output: "text", outputCut: bad }));
      expect(replayed.outputCut, "HISTORY_BAD_MARKER_DROPPED").toBeUndefined();
      expect(replayed.output, "the call itself is kept").toBe("text");
    });
  }
});
