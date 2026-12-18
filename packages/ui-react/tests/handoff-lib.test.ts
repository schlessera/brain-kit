import { describe, expect, test } from "bun:test";
import { HANDOFF_MAX_CHARS, HANDOFF_UNANSWERED_NOTE } from "@schlessera/brain-ui-sdk/protocol";
import type { ChatMessage } from "../src/stores/chat-state.js";
import {
  countTurns,
  deterministicDraft,
  markerPosition,
  mentionedPaths,
  snapshotSource,
  suggestedReferences,
} from "../src/lib/handoff.js";

let id = 0;
function msg(
  role: "user" | "assistant",
  content: string,
  extra: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id: `m${++id}`,
    role,
    content,
    toolCalls: [],
    parts: [],
    isStreaming: false,
    timestamp: 0,
    ...extra,
  };
}

describe("snapshot at the latest settled turn (#61 §3)", () => {
  test("a running reply and the ask that started it are left out, and keep running", () => {
    const messages = [
      msg("user", "Plan the return."),
      msg("assistant", "Sail past the Sirens."),
      msg("user", "And Scylla?"),
      msg("assistant", "Hug the", { isStreaming: true }),
    ];
    const snapshot = snapshotSource({ messages, isStreaming: true });
    expect(snapshot.running).toBe(true);
    expect(snapshot.messages.map((m) => m.content)).toEqual([
      "Plan the return.",
      "Sail past the Sirens.",
    ]);
  });

  test("after a history reload, the host's running state still excludes the running turn", () => {
    // Replayed messages are never marked streaming.
    const messages = [
      msg("user", "Plan the return."),
      msg("assistant", "Sirens first."),
      msg("user", "Chart the strait."),
      msg("assistant", "Reading the chart"),
    ];
    const snapshot = snapshotSource({ messages, isStreaming: false }, "streaming");
    expect(snapshot.running).toBe(true);
    expect(snapshot.messages.map((m) => m.content)).toEqual(["Plan the return.", "Sirens first."]);
    expect(snapshotSource({ messages, isStreaming: false }, "idle").messages).toHaveLength(4);
  });

  test("turns and marker positions count asks, not assistant steps", () => {
    const messages = [
      msg("user", "a"),
      msg("assistant", "b"),
      msg("assistant", "c"),
      msg("user", "d"),
      msg("assistant", "e"),
    ];
    expect(countTurns(messages)).toBe(2);
    expect(markerPosition(messages, 1)).toBe(3);
    expect(markerPosition(messages, 2)).toBe(5);
    expect(markerPosition(messages, undefined)).toBe(5);
  });

  test("pending approvals are counted where they stay", () => {
    const tool = {
      id: "t",
      name: "Write",
      input: {},
      inputJson: "{}",
      status: "pending_approval" as const,
    };
    const snapshot = snapshotSource({
      messages: [msg("user", "Write it."), msg("assistant", "", { toolCalls: [tool] })],
      isStreaming: false,
    });
    expect(snapshot.pendingApprovals).toBe(1);
    expect(snapshot.messages).toHaveLength(2);
  });
});

describe("the deterministic fallback draft (R1/R2)", () => {
  test("the last six settled messages: asks verbatim, each reply's first paragraph", () => {
    const messages = [
      msg("user", "Too old to include."),
      msg("assistant", "Also too old."),
      msg("user", "Plan the return to Ithaca."),
      msg("assistant", "Sail past the Sirens.\n\nThen Scylla, then the cattle of the sun."),
      msg("user", "Who keeps the house?"),
      msg("assistant", "Penelope."),
      msg("user", "And the suitors?"),
      msg("assistant", "They wait in the hall."),
    ];
    const draft = deterministicDraft(messages);
    expect(draft).toBe(
      [
        "Asked: Plan the return to Ithaca.",
        "Answer: Sail past the Sirens.",
        "Asked: Who keeps the house?",
        "Answer: Penelope.",
        "Asked: And the suitors?",
        "Answer: They wait in the hall.",
      ].join("\n\n"),
    );
    expect(draft).not.toContain("Too old");
    expect(draft).not.toContain("cattle");
  });

  test("is held to the 4000-character limit", () => {
    expect(deterministicDraft([msg("user", "x".repeat(5000))]).length).toBe(4000);
  });

  // #5693: the reply text arrives as segments around tool calls. `content`
  // glues them live ("Step one.Analysis."); only `parts` keeps them apart.
  const tool = {
    id: "t1",
    name: "Read",
    input: { path: "plans/ithaca.md" },
    inputJson: "",
    status: "complete" as const,
  };
  const segmented = (first: string, second: string) =>
    msg("assistant", first + second, {
      toolCalls: [tool],
      parts: [
        { kind: "text", text: first },
        { kind: "tool", toolIndex: 0 },
        { kind: "text", text: second },
      ],
    });

  test("the newest reply keeps every text segment, each its own paragraph", () => {
    const draft = deterministicDraft([
      msg("user", "Chart the strait."),
      segmented("Step one.", "Analysis.\n\nConclusion."),
    ]);
    expect(draft).toBe(
      ["Asked: Chart the strait.", "Answer: Step one.\n\nAnalysis.\n\nConclusion."].join("\n\n"),
    );
    expect(draft).not.toContain("Step one.Analysis");
  });

  test("a replayed history gives the live store's draft", () => {
    const live = [
      msg("user", "Chart the strait."),
      segmented("Step one.", "Analysis.\n\nConclusion."),
    ];
    // Replay: one assistant entry per transcript entry, the tool call between them.
    const replayed = [
      msg("user", "Chart the strait."),
      msg("assistant", "Step one.", {
        toolCalls: [tool],
        parts: [
          { kind: "text", text: "Step one." },
          { kind: "tool", toolIndex: 0 },
        ],
      }),
      msg("assistant", "Analysis.\n\nConclusion.", {
        parts: [{ kind: "text", text: "Analysis.\n\nConclusion." }],
      }),
    ];
    // The merged replay `buildSessionHistory` sends: entries joined by a blank line.
    const merged = [
      msg("user", "Chart the strait."),
      msg("assistant", "Step one.\n\nAnalysis.\n\nConclusion.", {
        toolCalls: [tool],
        parts: [
          { kind: "text", text: "Step one." },
          { kind: "tool", toolIndex: 0 },
          { kind: "text", text: "Analysis.\n\nConclusion." },
        ],
      }),
    ];
    const draft = deterministicDraft(live);
    expect(draft).toContain("Conclusion.");
    expect(deterministicDraft(replayed)).toBe(draft);
    expect(deterministicDraft(merged)).toBe(draft);
  });

  test("an earlier reply keeps its first paragraph, read from its segments", () => {
    const draft = deterministicDraft([
      msg("user", "Chart the strait."),
      segmented("Step one.", "Analysis."),
      msg("user", "And then?"),
      msg("assistant", "Home."),
    ]);
    expect(draft).toContain("Answer: Step one.\n\nAsked: And then?");
    expect(draft).not.toContain("Step one.Analysis");
  });

  test("a newest reply over the limit keeps its end and marks the cut", () => {
    const body = "The wine-dark sea stretches on. ".repeat(200);
    const draft = deterministicDraft([
      msg("user", "Tell the whole voyage."),
      msg("assistant", `${body}Ithaca at last.`),
    ]);
    expect(draft.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(draft.endsWith("Ithaca at last.")).toBe(true);
    expect(draft.startsWith("Answer: [cut] …")).toBe(true);
    expect(draft).not.toContain("Asked:");
  });

  test("one oversized ask is cut instead of pushing newer messages out", () => {
    const paste = "Polyphemus counts his sheep. ".repeat(345).slice(0, 10_000);
    const reply = " The suitors wait.".padStart(500, "Penelope weaves and unweaves. ");
    const draft = deterministicDraft([
      msg("user", paste),
      msg("assistant", "Read the log."),
      msg("user", "Who keeps the house?"),
      msg("assistant", "Penelope."),
      msg("user", "And the suitors?"),
      msg("assistant", reply),
    ]);
    expect(reply).toHaveLength(500);
    expect(draft.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(draft.endsWith(`Answer: ${reply}`)).toBe(true);
    expect(draft).toContain("Asked: And the suitors?");
    expect(draft).toContain("Answer: Penelope.");
    expect(draft.startsWith("Asked: Polyphemus counts his sheep.")).toBe(true);
    expect(draft).toContain("… [cut]\n\nAnswer: Read the log.");
  });

  test("an ask after the newest reply is never pushed out by it", () => {
    // The last turn failed: its reply has no text, so the ask before it is newer than any reply.
    const failed = msg("assistant", "");
    const long = `${"The wine-dark sea stretches on. ".repeat(160)}Ithaca at last.`;
    const draft = deterministicDraft([
      msg("user", "Plan the return."),
      msg("assistant", long),
      msg("user", "Now chart the strait."),
      failed,
    ]);
    expect(long.length).toBeGreaterThan(HANDOFF_MAX_CHARS);
    expect(draft.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(draft.endsWith("Ithaca at last.\n\nAsked: Now chart the strait.")).toBe(true);
    expect(draft.startsWith("Answer: [cut] …")).toBe(true);

    // An oversized ask there is cut, and the reply before it still keeps its end.
    const paste = "Polyphemus counts his sheep. ".repeat(345);
    const pasted = deterministicDraft([msg("assistant", long), msg("user", paste), failed]);
    expect(pasted.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(pasted).toContain("Ithaca at last.\n\nAsked: Polyphemus counts his sheep.");
    expect(pasted.endsWith("… [cut]")).toBe(true);
  });

  test("an ask after the newest reply is cut only when the draft cannot hold it", () => {
    const failed = msg("assistant", "");
    const ask = "Polyphemus counts his sheep. ".repeat(87).slice(0, 2500);
    const draft = deterministicDraft([
      msg("user", "Plan."),
      msg("assistant", "Short."),
      msg("user", ask),
      failed,
    ]);
    expect(draft).toBe(["Asked: Plan.", "Answer: Short.", `Asked: ${ask}`].join("\n\n"));
  });

  test("cutting a newer ask after the newest reply leaves no gap before it", () => {
    const failed = msg("assistant", "");
    const paste = "Polyphemus counts his sheep. ".repeat(345);
    const draft = deterministicDraft([
      msg("user", "Plan."),
      msg("assistant", "Reply."),
      msg("user", "Ask one"),
      failed,
      msg("user", paste),
      failed,
    ]);
    expect(draft.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(draft).toContain(
      "Answer: Reply.\n\nAsked: Ask one\n\nAsked: Polyphemus counts his sheep.",
    );
    expect(draft.endsWith("… [cut]")).toBe(true);

    // Two long asks there: each keeps its front, marked.
    const second = "Scylla waits on the left. ".repeat(200);
    const both = deterministicDraft([
      msg("assistant", "Reply."),
      msg("user", paste),
      failed,
      msg("user", second),
      failed,
    ]);
    expect(both.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(both).toContain("Answer: Reply.\n\nAsked: Polyphemus counts his sheep.");
    expect(both).toContain("… [cut]\n\nAsked: Scylla waits on the left.");
    expect(both.endsWith("… [cut]")).toBe(true);
  });

  test("a cut never splits a character outside the BMP", () => {
    const wave = "\u{1F30A}";
    const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // Either parity of the text before the cut puts one boundary inside a pair.
    for (const pad of ["", "a"]) {
      const front = deterministicDraft([
        msg("user", pad + wave.repeat(3000)),
        msg("assistant", "Ithaca."),
      ]);
      const end = deterministicDraft([msg("assistant", wave.repeat(3000) + pad)]);
      for (const draft of [front, end]) {
        expect(draft.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
        expect(draft).not.toMatch(loneSurrogate);
      }
      expect(front).toContain(`${wave} … [cut]`);
      expect(end.startsWith(`Answer: [cut] … ${wave}`)).toBe(true);
    }
  });
});

describe("suggested references", () => {
  test("brain paths from text and tool inputs, newest first, never external links", () => {
    const tool = {
      id: "t",
      name: "Read",
      input: { path: "people/penelope.md" },
      inputJson: "",
      status: "complete" as const,
    };
    const messages = [
      msg("user", "See plans/ithaca.md and https://example.com/odyssey.md please."),
      msg("assistant", "Read it.", { toolCalls: [tool] }),
    ];
    expect(suggestedReferences(messages)).toEqual(["people/penelope.md", "plans/ithaca.md"]);
    expect(mentionedPaths("read notes about ithaca.md now")).toEqual(["ithaca.md"]);
  });

  test("at most eight", () => {
    const text = Array.from({ length: 12 }, (_, i) => `notes/n${i}.md`).join(" ");
    expect(suggestedReferences([msg("user", text)])).toHaveLength(8);
  });
});

describe("a source chat that still awaits an answer (#5691)", () => {
  const awaiting = (awaitingNow: boolean) =>
    msg("assistant", "Before we sail, one question.", {
      askUserExchanges: [
        {
          requestId: "toolu_harbour",
          questions: [
            {
              question: "Which harbour first?",
              header: "Harbour",
              multiSelect: false,
              options: [
                { label: "Ithaca", description: "Home" },
                { label: "Pylos", description: "Nestor’s court" },
              ],
            },
          ],
          deferred: true,
          ...(awaitingNow ? { awaiting: true as const } : { terminal: true as const }),
        },
      ],
    });

  test("the no-model draft ends with the fixed note, within the limit, quoting no question", () => {
    const draft = deterministicDraft([msg("user", "x".repeat(5000)), awaiting(true)]);
    expect(draft.endsWith(`\n\n${HANDOFF_UNANSWERED_NOTE}`)).toBe(true);
    expect(draft.length).toBeLessThanOrEqual(HANDOFF_MAX_CHARS);
    expect(draft).not.toContain("Which harbour");
  });

  test("a question that no longer awaits adds nothing", () => {
    expect(deterministicDraft([msg("user", "Sail"), awaiting(false)])).not.toContain(
      HANDOFF_UNANSWERED_NOTE,
    );
  });
});
