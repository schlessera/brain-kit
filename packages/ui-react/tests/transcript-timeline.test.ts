import { test, expect } from "bun:test";
import { createBrainUiRoot } from "../src/root.js";
import type { ChatMessage } from "../src/stores/chat-state.js";
import {
  createTranscriptTimeline,
  transcriptMessage,
  transcriptRange,
  transcriptTimelineFor,
  type TranscriptEntry,
} from "../src/lib/transcript-timeline.js";

function entryText(e: TranscriptEntry) {
  if (e.kind === "history-notice") return e.label;
  if (e.kind === "voice-boundary" || e.kind === "voice-coverage") return "";
  if (e.kind === "recognition") return e.fragments.map((f) => f.text).join("");
  if (e.kind === "speech") return e.output.generated;
  const message = transcriptMessage(e);
  return e.section === "answer" ? message.content.slice(e.start, e.end) : message.content;
}

for (const source of [undefined, "voice-context"] as const)
  for (const chunked of [false, true])
    test(`recovered peer user precedes its retained ${source ?? "ordinary"} answer (${chunked ? "chunked" : "whole"} history)`, () => {
      const root = createBrainUiRoot({ storage: null });
      try {
        const chat = root.stores.chat.getState();
        const timeline = transcriptTimelineFor(root.stores.chat).state;
        const rows = () => timeline.getState().entries.filter((e) => e.sessionId === "ithaca");
        chat.addUserMessage("ithaca", "Sail past the Sirens.");
        chat.startAssistantMessage("ithaca", "old-turn");
        chat.appendText("ithaca", "The wax held.");
        chat.finishAssistantMessage("ithaca");
        const prefix = root.stores.chat.getState().buffers.ithaca!.messages;
        if (source)
          root.connection.conversation.state.setState({ active: true, sessionId: "ithaca" });
        // A peer's live frames precede the history that proves its user message.
        chat.startAssistantMessage("ithaca", "peer-turn");
        chat.appendText("ithaca", "The crew rowed.");
        const answer = root.stores.chat.getState().buffers.ithaca!.messages.at(-1)!;
        const answerKey = rows().at(-1)!.key;
        root.connection.conversation.state.setState({
          outputs: [
            {
              conversationId: "ithaca",
              epoch: 1,
              outputId: "sea",
              sessionId: "ithaca",
              generated: "A steady wind.",
              playback: "unknown",
            },
          ],
        });
        const speechKey = rows().at(-1)!.key;
        const user = {
          ...prefix[0]!,
          id: "recovered-peer-user",
          content: "Bind me to the mast.",
          parts: [{ kind: "text" as const, text: "Bind me to the mast." }],
          source,
        };
        const replay = [...prefix, user, { ...answer, id: "recovered-peer-answer", source }];
        chat.setMessages("ithaca", chunked ? replay.slice(0, -1) : replay);
        if (chunked) chat.appendMessages("ithaca", replay.slice(-1));
        chat.finishHistoryReplay("ithaca", true);
        expect(root.stores.chat.getState().buffers.ithaca!.messages.at(-1)!.id).toBe(answer.id);
        const primary = rows()
          .filter((e) => e.kind === "message")
          .filter((e) => e.section !== "answer");
        expect(primary.map((e) => e.index)).toEqual([0, 1, 2, 3]);
        expect(rows().findIndex((e) => e.key === answerKey)).toBeLessThan(
          rows().findIndex((e) => e.key === speechKey),
        );
        expect(
          rows().findIndex((e) => e.kind === "message" && e.message.id === user.id),
        ).toBeLessThan(rows().findIndex((e) => e.key === answerKey));
        chat.appendText("ithaca", " Rowing again.");
        const retained = rows().find((e) => e.key === answerKey);
        expect(retained?.kind === "message" && retained.message.id).toBe(answer.id);
        expect(
          rows()
            .filter((e) => e.kind === "message")
            .filter((e) => e.section !== "answer")
            .map((e) => e.index),
        ).toEqual([0, 1, 2, 3]);
      } finally {
        root.dispose();
      }
    });

test("arrival runs preserve streamed text across tasks, adoption, replay and selection without clock pairing", () => {
  const root = createBrainUiRoot({ storage: null });
  const chat = root.stores.chat;
  const voice = root.connection.conversation.state;
  const timeline = createTranscriptTimeline(chat, voice);
  const rows = () => timeline.state.getState().entries;
  const text = () =>
    rows()
      .map((e) => entryText(e))
      .filter(Boolean);
  const speech = (generated: string) =>
    voice.setState({
      outputs: [
        {
          conversationId: "ithaca",
          epoch: 1,
          outputId: "epoch-output",
          sessionId: null,
          generated,
          playback: "unknown",
        },
      ],
    });
  try {
    speech("Voyage A.");
    chat.getState().addUserMessage(null, "Find the departure note.", "voice-context");
    chat.getState().startAssistantMessage(null, "turn-one");
    speech("Voyage A.Voyage B.Voyage C.");
    chat.getState().appendText(null, "The bronze");
    const keys = rows().map((e) => e.key);
    speech("Voyage A.Voyage B.Voyage C.While we wait.");
    chat.getState().appendText(null, " owl.");
    expect(text()).toEqual([
      "Voyage A.",
      "Find the departure note.",
      "Voyage B.Voyage C.",
      "The bronze",
      "While we wait.",
      " owl.",
    ]);
    expect(
      rows()
        .filter((e) => keys.includes(e.key))
        .map((e) => e.key),
    ).toEqual(keys);
    const before = rows().map((e) => e.key);
    chat.getState().bindDraftSession("ithaca");
    voice.setState((s) => ({ outputs: s.outputs.map((o) => ({ ...o, sessionId: "ithaca" })) }));
    expect(rows().map((e) => e.key)).toEqual(before);
    const messages = chat.getState().buffers.ithaca!.messages;
    chat.getState().setMessages(
      "ithaca",
      messages.map((m) => ({ ...m, id: `replay-${m.id}` })),
    );
    expect(rows().map((e) => e.key)).toEqual(before);
    chat.getState().setActiveSession("pylos");
    chat.getState().addUserMessage("pylos", "A separate harbour.");
    expect(rows().filter((e) => e.sessionId === "pylos")).toHaveLength(1);
    chat.getState().setActiveSession("ithaca");
    expect(
      rows()
        .filter((e) => e.sessionId === "ithaca")
        .map((e) => e.key),
    ).toEqual(before);
    voice.setState((s) => ({
      outputs: s.outputs.map((o) => ({ ...o, generated: o.generated + "A quiet sea." })),
    }));
    const speechCount = rows().filter((e) => e.kind === "speech").length;
    chat.getState().addUserMessage("pylos", "A separate watch.");
    voice.setState((s) => ({
      outputs: s.outputs.map((o) => ({ ...o, generated: o.generated + "A steady wind." })),
    }));
    expect(rows().filter((e) => e.kind === "speech")).toHaveLength(speechCount);
    chat.getState().finishAssistantMessage("ithaca");
    chat.getState().addUserMessage("ithaca", "Find the watch note.", "voice-context");
    chat.getState().startAssistantMessage("ithaca", "turn-two");
    chat.getState().appendText("ithaca", "The watch is ready.");
    expect(text().filter((t) => t === "The watch is ready.")).toHaveLength(1);
  } finally {
    timeline.dispose();
    root.dispose();
  }
});

test("promoted links rebase display ranges without adding words or moving entries", () => {
  const root = createBrainUiRoot({ storage: null });
  const chat = root.stores.chat;
  const voice = root.connection.conversation.state;
  try {
    chat.getState().addUserMessage(null, "Find the raft note.", "voice-context");
    chat.getState().startAssistantMessage(null, "raft-turn");
    chat.getState().appendText(null, "See [raft](notes/raft.md)");
    voice.setState({
      outputs: [
        {
          conversationId: "ithaca",
          epoch: 1,
          outputId: "sea",
          sessionId: null,
          generated: "The sea is quiet.",
          playback: "unknown",
        },
      ],
    });
    chat.getState().appendText(null, " before sailing.");
    const timeline = transcriptTimelineFor(root.stores.chat).state;
    const keys = timeline.getState().entries.map((e) => e.key);
    chat
      .getState()
      .rewriteMessageLinks(
        null,
        [{ from: "notes/raft.md", to: "notes/odysseus-raft.md" }],
        "raft-turn",
      );
    const answers = timeline
      .getState()
      .entries.filter((e) => e.kind === "message" && e.section === "answer");
    expect(answers.map((e) => entryText(e)).join("")).toBe(
      "See [raft](notes/odysseus-raft.md) before sailing.",
    );
    expect(answers.map((e) => entryText(e))).toEqual([
      "See [raft](notes/odysseus-raft.md)",
      " before sailing.",
    ]);
    expect(timeline.getState().entries.map((e) => e.key)).toEqual(keys);
  } finally {
    root.dispose();
  }
});

for (const replacement of ["The bronze owl", "The bronze owl at dawn", "A silver olive branch"])
  test(`production replay retains all recovered range content: ${replacement}`, () => {
    const root = createBrainUiRoot({ storage: null });
    try {
      const chat = root.stores.chat.getState();
      chat.addUserMessage("ithaca", "Find the departure signal.", "voice-context");
      chat.startAssistantMessage("ithaca", "signal-turn");
      chat.appendText("ithaca", "bronze");
      root.connection.conversation.state.setState({
        outputs: [
          {
            conversationId: "ithaca",
            epoch: 1,
            outputId: "signal",
            sessionId: "ithaca",
            generated: "A calm sea.",
            playback: "unknown",
          },
        ],
      });
      chat.appendText("ithaca", " owl");
      if (replacement.startsWith("A silver")) chat.finishAssistantMessage("ithaca");
      const before = root.stores.chat.getState().buffers.ithaca!.messages;
      const id = before.at(-1)!.id;
      chat.setMessages(
        "ithaca",
        before.map((m, i) =>
          i === before.length - 1
            ? {
                ...m,
                id: "restored-signal",
                content: replacement,
                parts: [{ kind: "text", text: replacement }],
              }
            : m,
        ),
      );
      expect(root.stores.chat.getState().buffers.ithaca!.messages.at(-1)!.id).toBe(id);
      const answers = transcriptTimelineFor(root.stores.chat)
        .state.getState()
        .entries.filter((e) => e.kind === "message" && e.section === "answer");
      expect(answers.map(entryText).join("")).toBe(replacement);
      expect(answers[0]!.kind === "message" && answers[0]!.start).toBe(0);
    } finally {
      root.dispose();
    }
  });

test("classified source spans retain original text ordinals and tool bindings in exactly one projection", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.addUserMessage(null, "Find the departure watch.", "voice-context");
    chat.startAssistantMessage(null, "watch-turn");
    chat.appendText(null, "The watch note follows.");
    chat.startToolCall(null, "watch-read", "Read");
    chat.appendText(null, "| Island | Watch |\n");
    root.connection.conversation.state.setState({
      outputs: [
        {
          conversationId: "ithaca",
          epoch: 1,
          outputId: "watch",
          sessionId: null,
          generated: "The voyage continues.",
          playback: "unknown",
        },
      ],
    });
    chat.appendText(null, "| --- | --- |\n| Ithaca | Dawn |");
    const original = root.stores.chat.getState().draft!.messages.at(-1)!;
    const table = original.parts.filter((p) => p.kind === "text")[1]!.text;
    const block = {
      partIndex: 1,
      start: 0,
      end: table.length,
      confidence: 1,
      block: {
        kind: "table" as const,
        columns: [{ label: "Island" }],
        rows: [{ cells: [{ v: "Ithaca" }] }],
      },
    };
    chat.setMessageBlocks(null, [block], "watch-turn");
    const entries = transcriptTimelineFor(root.stores.chat)
      .state.getState()
      .entries.filter((e) => e.kind === "message");
    const answers = entries.filter((e) => e.section === "answer").map((e) => transcriptMessage(e));
    const toolIndex = entries.findIndex((e) => e.section === "tool");
    expect(entryText(entries[toolIndex - 1]!)).toBe("The watch note follows.");
    expect(entryText(entries[toolIndex + 1]!)).toBe("| Island | Watch |\n");
    expect(answers.flatMap((m) => m.blocks ?? [])).toEqual([block]);
    expect(answers.flatMap((m) => m.blocks ?? [])[0]).toBe(block);
    expect(answers.every((m) => m.parts.filter((p) => p.kind === "text")[1]!.text === table)).toBe(
      true,
    );
    expect(answers.every((m) => m.toolCalls.some((t) => t.id === "watch-read"))).toBe(true);
    expect(answers.flatMap((m) => m.parts).some((p) => p.kind === "tool")).toBe(false);
    expect(
      entries.flatMap((e) => transcriptMessage(e).parts).filter((p) => p.kind === "tool"),
    ).toHaveLength(1);
  } finally {
    root.dispose();
  }
});

test("multiple promoted edits retain both original arrival ranges", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.addUserMessage(null, "Find the raft and watch notes.", "voice-context");
    chat.startAssistantMessage(null, "two-links");
    chat.appendText(null, "See [raft](notes/raft.md)");
    root.connection.conversation.state.setState({
      outputs: [
        {
          conversationId: "ithaca",
          epoch: 1,
          outputId: "two-links",
          sessionId: null,
          generated: "The watch continues.",
          playback: "unknown",
        },
      ],
    });
    chat.appendText(null, " then [watch](notes/watch.md).");
    const timeline = transcriptTimelineFor(root.stores.chat).state;
    const keys = timeline.getState().entries.map((e) => e.key);
    chat.rewriteMessageLinks(
      null,
      [
        { from: "notes/raft.md", to: "notes/odysseus-raft.md" },
        { from: "notes/watch.md", to: "notes/harbour-watch.md" },
      ],
      "two-links",
    );
    expect(
      timeline
        .getState()
        .entries.filter((e) => e.kind === "message" && e.section === "answer")
        .map(entryText),
    ).toEqual(["See [raft](notes/odysseus-raft.md)", " then [watch](notes/harbour-watch.md)."]);
    expect(timeline.getState().entries.map((e) => e.key)).toEqual(keys);
  } finally {
    root.dispose();
  }
});

test("each arrival keeps the complete current semantic source for actions, including replay", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.addUserMessage("ithaca", "Find the watch note.", "voice-context");
    chat.startAssistantMessage("ithaca", "watch-turn");
    chat.appendText("ithaca", "The bronze owl. ");
    root.connection.conversation.state.setState({
      outputs: [
        {
          conversationId: "ithaca",
          epoch: 1,
          outputId: "sea",
          sessionId: "ithaca",
          generated: "A quiet sea.",
          playback: "unknown",
        },
      ],
    });
    chat.startToolCall("ithaca", "watch-read", "Read");
    chat.completeToolCall("ithaca", "watch-read", "Read", { path: "notes/watch.md" });
    chat.setToolResult("ithaca", "watch-read", "The watch note.", false);
    chat.appendText("ithaca", "The watch is ready.");
    for (const settled of [false, true]) {
      if (settled) chat.finishAssistantMessage("ithaca");
      const original = root.stores.chat.getState().buffers.ithaca!.messages.at(-1)!;
      const answers = transcriptTimelineFor(root.stores.chat)
        .state.getState()
        .entries.filter((e) => e.kind === "message" && e.section === "answer");
      expect(answers).toHaveLength(2);
      for (const entry of answers) {
        expect(transcriptRange(entry)!.source).toBe(original);
        expect(transcriptRange(entry)!.source.parts.some((p) => p.kind === "tool")).toBe(true);
        expect(transcriptRange(entry)!.source.toolCalls[0]!.output).toBe("The watch note.");
        expect(transcriptRange(entry)!.source.isStreaming).toBe(!settled);
      }
    }
    const before = root.stores.chat.getState().buffers.ithaca!.messages;
    chat.setMessages(
      "ithaca",
      before.map((m, i) =>
        i === before.length - 1
          ? {
              ...m,
              content: "Recovered watch.",
              parts: [{ kind: "text", text: "Recovered watch." }],
            }
          : m,
      ),
    );
    const original = root.stores.chat.getState().buffers.ithaca!.messages.at(-1)!;
    for (const entry of transcriptTimelineFor(root.stores.chat)
      .state.getState()
      .entries.filter((e) => e.kind === "message" && e.section === "answer")) {
      expect(transcriptRange(entry)!.source).toBe(original);
      expect(transcriptRange(entry)!.source.content).toBe("Recovered watch.");
    }
  } finally {
    root.dispose();
  }
});

test("recognition identity, exact deltas, late timing and finish-only evidence use the shared arrival timeline", () => {
  const root = createBrainUiRoot({ storage: null });
  const voice = root.connection.conversation.state;
  const rows = () => transcriptTimelineFor(root.stores.chat).state.getState().entries;
  const fragment = (sequence: number, text: string, extra = {}) => ({
    kind: "unassigned_input_fragment" as const,
    sequence,
    text,
    conversationId: "ithaca",
    epoch: 1,
    sessionId: null,
    providerId: "gpt-live",
    activation: 1,
    contextual: true,
    ...extra,
  });
  const first = fragment(0, "Which"),
    second = fragment(1, " note?");
  try {
    voice.setState({ recognition: [first, second] });
    expect(rows().map(entryText)).toEqual(["Which note?"]);
    const key = rows()[0]!.key;
    voice.setState({
      outputs: [
        {
          conversationId: "ithaca",
          epoch: 1,
          outputId: "wind",
          sessionId: null,
          generated: "The Sirens note.",
          playback: "unknown",
        },
      ],
    });
    const late = fragment(2, "Which note?", { sessionInterval: { startMs: 0, endMs: 100 } });
    const captured = {
      ...fragment(0, "Same sequence."),
      kind: "input_fragment" as const,
      utteranceId: "captured",
      finalization: "unknown" as const,
      certainty: "unknown" as const,
      origin: "unknown" as const,
    };
    voice.setState({ recognition: [first, second, late] });
    voice.setState((s) => ({ recognition: [...s.recognition, captured] }));
    expect(rows().map(entryText)).toEqual([
      "Which note?",
      "The Sirens note.",
      "Which note?",
      "Same sequence.",
    ]);
    expect(rows()[0]!.key).toBe(key);
    voice.setState((s) => ({
      recognition: [...s.recognition, fragment(3, "", { finalization: "final" })],
    }));
    expect(rows().map(entryText)).toEqual([
      "Which note?",
      "The Sirens note.",
      "Which note?",
      "Same sequence.",
    ]);
    const continued = rows()[2]!;
    expect(continued.kind === "recognition" && continued.fragments.at(-1)?.finalization).toBe(
      "final",
    );
    const keys = rows().map((e) => e.key);
    voice.setState((s) => ({
      recognition: s.recognition.map((f) => ({ ...f, sessionId: "ithaca" })),
      outputs: s.outputs.map((o) => ({ ...o, sessionId: "ithaca" })),
    }));
    expect(rows().map((e) => e.key)).toEqual(keys);
    voice.setState({ recognition: [] });
    expect(rows().map(entryText)).toEqual(["The Sirens note."]);
  } finally {
    root.dispose();
  }
});

test("finish-only evidence keeps its arrival position between contiguous deltas", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const fragment = (
      sequence: number,
      text: string,
      finalization: "unknown" | "final" = "unknown",
    ) => ({
      kind: "unassigned_input_fragment" as const,
      sequence,
      text,
      finalization,
      conversationId: "ithaca",
      epoch: 1,
      sessionId: null,
      providerId: "gemini-live",
      activation: 1,
      contextual: true,
    });
    root.connection.conversation.state.setState({
      recognition: [fragment(0, "Which"), fragment(1, "", "final"), fragment(2, " note?")],
    });
    const row = transcriptTimelineFor(root.stores.chat).state.getState().entries[0]!;
    expect(entryText(row)).toBe("Which note?");
    expect(row.kind === "recognition" && row.fragments.map((f) => f.sequence)).toEqual([0, 1, 2]);
  } finally {
    root.dispose();
  }
});

test("durable positions reconstruct mixed text without changing full semantic source or provider provenance", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.addUserMessage("ithaca", "Research the mast.", "voice-context", undefined, {
      requestId: "request",
    });
    chat.startAssistantMessage("ithaca", "turn");
    const first = "1. [Mast](notes/mast.md)\n",
      last = "2. Sail\n";
    chat.appendText("ithaca", first + last);
    chat.finishAssistantMessage("ithaca");
    const voice = root.connection.conversation.state;
    const recognition = (sequence: number, text: string) => ({
      sequence,
      identity: `rec-${sequence}`,
      evidence: {
        kind: "voice" as const,
        conversationId: "original",
        epoch: 1,
        providerId: "gemini-live",
        event: {
          kind: "unassigned_input_fragment" as const,
          sequence,
          text,
          timing: { kind: "unavailable" as const },
        },
      },
    });
    voice.setState({
      dialogue: {
        ithaca: {
          ownerId: "original",
          sessionId: "ithaca",
          generation: 1,
          through: 7,
          coverage: "complete",
          records: [
            recognition(1, "Find the mast."),
            {
              sequence: 2,
              identity: "request",
              evidence: { kind: "request", requestId: "request", turnId: "turn" },
            },
            {
              sequence: 3,
              identity: "range-1",
              evidence: {
                kind: "backend",
                turnId: "turn",
                start: 0,
                end: first.length,
                text: first,
                digest: "a".repeat(64),
              },
            },
            recognition(4, "While we wait."),
            {
              sequence: 5,
              identity: "range-2",
              evidence: {
                kind: "backend",
                turnId: "turn",
                start: first.length,
                end: first.length + last.length,
                text: last,
                digest: "b".repeat(64),
              },
            },
            {
              sequence: 6,
              identity: "output-1",
              evidence: {
                kind: "voice",
                conversationId: "original",
                epoch: 1,
                providerId: "gemini-live",
                event: {
                  kind: "output_transcript",
                  outputId: "reply",
                  sequence: 0,
                  text: "The mast ",
                },
              },
            },
            {
              sequence: 7,
              identity: "output-2",
              evidence: {
                kind: "voice",
                conversationId: "original",
                epoch: 1,
                providerId: "gemini-live",
                event: {
                  kind: "output_transcript",
                  outputId: "reply",
                  sequence: 1,
                  text: "is ready.",
                },
              },
            },
          ],
        },
      },
      dialogueRestoredThrough: { ithaca: 7 },
    });
    const entries = transcriptTimelineFor(root.stores.chat)
      .state.getState()
      .entries.filter((e) => e.sessionId === "ithaca");
    expect(entries.map(entryText).filter(Boolean)).toEqual([
      "Find the mast.",
      "Research the mast.",
      first,
      "While we wait.",
      last,
      "The mast is ready.",
    ]);
    const answers = entries.filter((e) => e.kind === "message" && e.section === "answer");
    expect(answers).toHaveLength(2);
    const progressIndex = entries.findIndex(
      (e) => e.kind === "message" && e.section === "progress",
    );
    expect(progressIndex).toBeGreaterThan(0);
    expect(progressIndex).toBeLessThan(entries.indexOf(answers[0]!));
    for (const e of answers) {
      expect(transcriptRange(e)?.source.content).toBe(first + last);
    }
    const reply = entries.find((e) => e.kind === "speech");
    expect(reply?.kind === "speech" && reply.output.providerId).toBe("gemini-live");
    expect(reply?.kind === "speech" && reply.restored).toBe(true);
    voice.setState((current) => ({
      dialogue: {
        ...current.dialogue,
        ithaca: {
          ...current.dialogue.ithaca!,
          records: current.dialogue.ithaca!.records.filter((r) => r.sequence !== 5),
        },
      },
    }));
    const partial = transcriptTimelineFor(root.stores.chat).state.getState().entries;
    expect(
      partial
        .filter((e) => e.kind === "message")
        .map(entryText)
        .join("\n"),
    ).toContain(first + last);
    expect(
      partial.some(
        (e) => e.kind === "history-notice" && e.label === "Original discussion position unknown.",
      ),
    ).toBe(true);
  } finally {
    root.dispose();
  }
});

test("an observed unsaved tail stays after its committed prefix across later commits and older paging", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const voice = root.connection.conversation.state;
    const event = (sequence: number, text: string) => ({
      kind: "unassigned_input_fragment" as const,
      sequence,
      text,
      timing: { kind: "unavailable" as const },
    });
    const record = (sequence: number, inputSequence: number, text: string) => ({
      sequence,
      identity: `source-${inputSequence}`,
      evidence: {
        kind: "voice" as const,
        conversationId: "ithaca",
        epoch: 1,
        providerId: "gpt-live",
        event: event(inputSequence, text),
      },
    });
    const first = record(1001, 0, "First."),
      second = record(1002, 1, "Second."),
      later = record(1003, 3, "Later."),
      older = record(999, 4, "Earlier.");
    const page = {
      ownerId: "ithaca",
      sessionId: "voyage",
      generation: 1,
      through: 1002,
      coverage: "partial" as const,
      records: [first, second],
    };
    voice.setState({ dialogue: { voyage: page } });
    voice.setState({
      recognition: [
        {
          ...event(2, "Unsaved."),
          conversationId: "ithaca",
          epoch: 1,
          providerId: "gpt-live",
          sessionId: "voyage",
          activation: 1,
          contextual: true,
          unsaved: true,
        },
      ],
    });
    const texts = () =>
      transcriptTimelineFor(root.stores.chat).state.getState().entries.map(entryText);
    expect(texts().join("")).toBe("First.Second.Unsaved.");
    voice.setState({
      dialogue: { voyage: { ...page, through: 1003, records: [first, second, later] } },
    });
    expect(texts().join("")).toBe("First.Second.Unsaved.Later.");
    voice.setState({
      dialogue: { voyage: { ...page, through: 1003, records: [older, first, second, later] } },
    });
    expect(texts().join("")).toBe("Earlier.First.Second.Unsaved.Later.");
    voice.setState({ dialogue: { voyage: { ...page, through: 1003, records: [later] } } });
    expect(texts().join("")).toBe("Unsaved.Later.");
  } finally {
    root.dispose();
  }
});

test("generated committed prefix and unsaved tail keep separate retention qualifiers", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    root.connection.conversation.state.setState({
      dialogue: {
        voyage: {
          ownerId: "ithaca",
          sessionId: "voyage",
          generation: 1,
          through: 1,
          coverage: "partial",
          records: [
            {
              sequence: 1,
              identity: "reply-0",
              evidence: {
                kind: "voice",
                conversationId: "ithaca",
                epoch: 1,
                providerId: "gpt-live",
                event: {
                  kind: "output_transcript",
                  outputId: "reply",
                  sequence: 0,
                  text: "Saved.",
                },
              },
            },
          ],
        },
      },
      outputs: [
        {
          conversationId: "ithaca",
          epoch: 1,
          providerId: "gpt-live",
          outputId: "reply",
          sessionId: "voyage",
          generated: "Saved.",
          unsavedGenerated: "Unsaved.",
          unsavedFragments: 1,
          playback: "unknown",
        },
      ],
    });
    const rows = transcriptTimelineFor(root.stores.chat)
      .state.getState()
      .entries.filter((e) => e.kind === "speech");
    expect(rows.map(entryText)).toEqual(["Saved.", "Unsaved."]);
    expect(rows.map((e) => e.output.unsaved)).toEqual([undefined, true]);
    expect(rows[0]!.output.unsavedGenerated).toBeUndefined();
  } finally {
    root.dispose();
  }
});

for (const providerId of ["gpt-live", "gemini-live"])
  for (const kind of ["input_fragment", "unassigned_input_fragment"] as const)
    test(`${providerId} ${kind}: retention splits readable groups and finish-only attachment`, () => {
      const root = createBrainUiRoot({ storage: null });
      try {
        const voice = root.connection.conversation.state;
        const event = (sequence: number, text: string) =>
          kind === "input_fragment"
            ? {
                kind,
                utteranceId: "mast",
                sequence,
                text,
                finalization: "final" as const,
                certainty: "unknown" as const,
                origin: "unknown" as const,
              }
            : { kind, sequence, text, timing: { kind: "unavailable" as const } };
        const record = (sequence: number, text: string) => ({
          sequence: sequence + 1,
          identity: `source-${sequence}`,
          evidence: {
            kind: "voice" as const,
            conversationId: "ithaca",
            epoch: 1,
            providerId,
            event: event(sequence, text),
          },
        });
        const fragment = (sequence: number, text: string) => ({
          ...event(sequence, text),
          conversationId: "ithaca",
          epoch: 1,
          providerId,
          sessionId: "voyage",
          activation: 1,
          contextual: true,
          unsaved: true as const,
        });
        voice.setState({
          dialogue: {
            voyage: {
              ownerId: "ithaca",
              sessionId: "voyage",
              generation: 1,
              through: 2,
              coverage: "partial",
              records: [record(0, "Saved."), record(1, "")],
            },
          },
          recognition: [fragment(2, "Unsaved."), fragment(3, "")],
        });
        const rows = transcriptTimelineFor(root.stores.chat)
          .state.getState()
          .entries.filter((e) => e.kind === "recognition");
        expect(rows.map(entryText)).toEqual(["Saved.", "Unsaved."]);
        expect(rows.map((e) => e.fragments.map((f) => f.sequence))).toEqual([
          [0, 1],
          [2, 3],
        ]);
        expect(
          rows.map((e) => e.fragments.every((f) => !!f.unsaved === !!e.fragments[0]!.unsaved)),
        ).toEqual([true, true]);
        voice.setState({ recognition: [fragment(2, "")] });
        const saved = transcriptTimelineFor(root.stores.chat)
          .state.getState()
          .entries.find((e) => e.kind === "recognition");
        expect(saved?.kind === "recognition" && saved.fragments.map((f) => f.sequence)).toEqual([
          0, 1,
        ]);
      } finally {
        root.dispose();
      }
    });

test("projection computes each session's observed prefix with linear archive visits", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    let sequenceReads = 0;
    const records = Array.from({ length: 200 }, (_, i) => ({
      get sequence() {
        sequenceReads++;
        return i + 1;
      },
      identity: `source-${i}`,
      evidence: {
        kind: "voice" as const,
        conversationId: "ithaca",
        epoch: 1,
        providerId: "gpt-live",
        event: {
          kind: "unassigned_input_fragment" as const,
          sequence: i,
          text: "Saved.",
          timing: { kind: "unavailable" as const },
        },
      },
    }));
    root.connection.conversation.state.setState({
      dialogue: {
        voyage: {
          ownerId: "ithaca",
          sessionId: "voyage",
          generation: 1,
          through: 200,
          coverage: "partial",
          records,
        },
      },
      recognition: Array.from({ length: 200 }, (_, i) => ({
        kind: "unassigned_input_fragment" as const,
        sequence: i + 200,
        text: "Unsaved.",
        conversationId: "ithaca",
        providerId: "gpt-live",
        epoch: 1,
        sessionId: "voyage",
        activation: 1,
        contextual: true,
        unsaved: true as const,
      })),
      outputs: Array.from({ length: 200 }, (_, i) => ({
        conversationId: "ithaca",
        epoch: 1,
        outputId: `reply-${i}`,
        sessionId: "voyage",
        generated: "Reply.",
        playback: "unknown" as const,
      })),
    });
    expect(sequenceReads).toBeLessThan(6000);
    expect(
      transcriptTimelineFor(root.stores.chat).state.getState().entries.map(entryText).join(""),
    ).toContain("Unsaved.");
  } finally {
    root.dispose();
  }
});

for (const kind of ["recognition", "speech"] as const)
  test(`older paging preserves a surviving ${kind} canonical reading key`, () => {
    const root = createBrainUiRoot({ storage: null });
    try {
      const record = (sequence: number) => ({
        sequence,
        identity: `source-${sequence}`,
        evidence: {
          kind: "voice" as const,
          conversationId: "ithaca",
          epoch: 1,
          providerId: "gemini-live",
          event:
            kind === "speech"
              ? {
                  kind: "output_transcript" as const,
                  outputId: "mast",
                  sequence,
                  text: `Mast ${sequence}.`,
                }
              : {
                  kind: "unassigned_input_fragment" as const,
                  sequence,
                  text: `Mast ${sequence}.`,
                  timing: { kind: "unavailable" as const },
                },
        },
      });
      const voice = root.connection.conversation.state,
        page = {
          ownerId: "ithaca",
          sessionId: "voyage",
          generation: 1,
          through: 100,
          coverage: "complete" as const,
          records: [record(100)],
        };
      voice.setState({ dialogue: { voyage: page }, dialogueRestoredThrough: { voyage: 100 } });
      const rows = () =>
        transcriptTimelineFor(root.stores.chat)
          .state.getState()
          .entries.filter((e) => e.kind === kind);
      const key = rows()[0]!.key;
      voice.setState({ dialogue: { voyage: { ...page, records: [record(99), record(100)] } } });
      expect(rows()).toHaveLength(1);
      expect(rows()[0]!.key, "PAGING_PRESERVES_SOURCE_ANCHOR").toBe(key);
      expect(entryText(rows()[0]!)).toBe("Mast 99.Mast 100.");
    } finally {
      root.dispose();
    }
  });

test("backend position qualification waits for completed native text", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.addUserMessage("ithaca", "Read the mast note.");
    chat.startAssistantMessage("ithaca", "mast-turn");
    chat.appendText("ithaca", "The mast is ready. Tail.");
    root.connection.conversation.state.setState({
      dialogue: {
        ithaca: {
          ownerId: "mast",
          sessionId: "ithaca",
          generation: 1,
          coverage: "complete",
          through: 1,
          records: [
            {
              sequence: 1,
              identity: "range",
              evidence: {
                kind: "backend",
                turnId: "mast-turn",
                start: 0,
                end: 19,
                text: "The mast is ready. ",
                digest: "a".repeat(64),
              },
            },
          ],
        },
      },
    });
    const rows = () => transcriptTimelineFor(root.stores.chat).state.getState().entries;
    expect(
      rows().filter((e) => e.kind === "history-notice"),
      "STREAMING_LENGTH_IS_NOT_A_LOSS_WITNESS",
    ).toHaveLength(0);
    chat.finishAssistantMessage("ithaca");
    expect(
      rows().filter((e) => e.kind === "history-notice"),
      "FINAL_LENGTH_RECONCILES_POSITION",
    ).toHaveLength(1);
    expect(
      rows()
        .filter((e) => e.kind === "message")
        .map(entryText)
        .join("\n"),
    ).toContain("The mast is ready. Tail.");
  } finally {
    root.dispose();
  }
});

// R2 (#3699): incomplete startup-context coverage opens the live section in the chat, once.
test("incomplete live coverage is one chat entry after the earlier turns; complete coverage draws none", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    const timeline = transcriptTimelineFor(root.stores.chat).state;
    chat.addUserMessage("ithaca", "Which harbour first?");
    const voice = root.connection.conversation.state;
    const profile = (conversationId: string, state: "complete" | "bounded") =>
      ({
        conversationId,
        epoch: 1,
        providerId: "gpt-live",
        capabilities: {},
        historyCoverage: { state, tailOmitted: state !== "complete" },
      }) as unknown as NonNullable<ReturnType<typeof voice.getState>["profile"]>;
    voice.setState({ active: true, sessionId: "ithaca", profile: profile("calm", "complete") });
    expect(
      timeline.getState().entries.some((e) => e.kind === "voice-coverage"),
      "complete coverage claims nothing",
    ).toBe(false);
    voice.setState({
      dialogue: {
        ithaca: {
          ownerId: "ithaca",
          sessionId: "ithaca",
          generation: 1,
          through: 1,
          coverage: "complete",
          records: [
            {
              sequence: 1,
              identity: "end",
              evidence: {
                kind: "voice_end",
                conversationId: "calm",
                epoch: 1,
                providerId: "gpt-live",
                startedAt: 1,
                endedAt: 2,
              },
            },
          ],
        },
      },
    });
    voice.setState({ active: true, sessionId: "ithaca", profile: profile("windy", "bounded") });
    // A reconnect later in the section does not move or repeat it.
    voice.setState({ profile: { ...voice.getState().profile!, epoch: 2 } });
    chat.addUserMessage("ithaca", "And then Ithaca.");
    const kinds = timeline
      .getState()
      .entries.filter((e) => e.sessionId === "ithaca")
      .map((e) => e.kind);
    expect(kinds, "VOICE_COVERAGE_OPENS_LIVE_SECTION").toEqual([
      "message",
      "voice-boundary",
      "voice-coverage",
      "voice-boundary",
      "message",
    ]);
    const notice = timeline.getState().entries.find((e) => e.kind === "voice-coverage");
    expect(notice?.kind === "voice-coverage" && notice.coverage).toEqual({
      state: "bounded",
      tailOmitted: true,
    });
    voice.setState({ active: false, profile: null });
    expect(
      timeline.getState().entries.some((e) => e.kind === "voice-coverage"),
      "it leaves with the live section that has no retained evidence",
    ).toBe(false);
  } finally {
    root.dispose();
  }
});

// #3699 ruling: a host-reported count opens the section even when coverage is complete.
test("a sent-message count draws the coverage notice; an empty complete history draws none", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const timeline = transcriptTimelineFor(root.stores.chat).state;
    root.stores.chat.getState().addUserMessage("ithaca", "Which harbour first?");
    const voice = root.connection.conversation.state;
    const profile = (conversationId: string, includedMessages: number) =>
      ({
        conversationId,
        epoch: 1,
        providerId: "gpt-live",
        capabilities: {},
        historyCoverage: { state: "complete", tailOmitted: false, includedMessages },
      }) as unknown as NonNullable<ReturnType<typeof voice.getState>["profile"]>;
    voice.setState({ active: true, sessionId: "ithaca", profile: profile("empty", 0) });
    expect(
      timeline.getState().entries.some((e) => e.kind === "voice-coverage"),
      "nothing sent, nothing to say",
    ).toBe(false);
    voice.setState({ active: true, sessionId: "ithaca", profile: profile("counted", 12) });
    const notice = timeline.getState().entries.find((e) => e.kind === "voice-coverage");
    expect(
      notice?.kind === "voice-coverage" && notice.coverage.includedMessages,
      "VOICE_COVERAGE_CARRIES_COUNT",
    ).toBe(12);
  } finally {
    root.dispose();
  }
});

// #4741: the projection is kept per session.
for (const below of ["last", "above the next prompt"] as const)
  test(`#6950 a row that history moves below later arrivals is shown there with its text, ${below}`, () => {
    const root = createBrainUiRoot({ storage: null });
    try {
      const store = root.stores.chat;
      const chat = store.getState();
      const timeline = transcriptTimelineFor(store).state;
      const shown = () =>
        timeline
          .getState()
          .entries.flatMap((e) =>
            e.kind === "message" ? [[e.message.id, e.section, entryText(e)]] : [],
          );
      const place = (messages: ChatMessage[]) =>
        store.setState(({ buffers }) => ({
          buffers: { ...buffers, ithaca: { ...buffers.ithaca!, messages } },
        }));
      // A spoken prompt gives the reply's text a place apart from its row.
      chat.addUserMessage("ithaca", "Set sail.", "voice-context");
      chat.startAssistantMessage("ithaca", "voyage");
      chat.appendText("ithaca", "Oars out.");
      chat.finishAssistantMessage("ithaca");
      const [prompt, reply] = store.getState().buffers.ithaca!.messages;
      const row = (id: string): ChatMessage => ({
        ...prompt!,
        source: undefined,
        id,
        role: id === "next" ? "user" : "assistant",
        content: id,
        parts: [{ kind: "text", text: id }],
        fromHistory: true,
      });
      const next = below === "last" ? [] : [row("next")];
      place([prompt!, reply!, row("mast"), row("rope"), ...next]);
      place([prompt!, row("anchor"), row("mast"), row("rope"), row("hull"), reply!, ...next]);
      expect(shown()).toEqual([
        [prompt!.id, "whole", "Set sail."],
        ...["anchor", "mast", "rope", "hull"].flatMap((id) => [
          [id, "progress", ""],
          [id, "answer", id],
        ]),
        [reply!.id, "progress", ""],
        [reply!.id, "answer", "Oars out."],
        ...next.map((m) => [m.id, "whole", m.id]),
      ]);
    } finally {
      root.dispose();
    }
  });

test("#6950 a moved row stays below the speech it followed", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const store = root.stores.chat;
    const chat = store.getState();
    const shown = () => {
      const { entries } = transcriptTimelineFor(store).state.getState();
      return entries
        .map((e) => (e.kind === "message" && e.section === "progress" ? "(row)" : entryText(e)))
        .filter(Boolean);
    };
    const event = {
      kind: "unassigned_input_fragment" as const,
      sequence: 1,
      text: "Wind",
      timing: { kind: "unavailable" as const },
    };
    const wind = { conversationId: "ithaca", epoch: 1, providerId: "gpt-live", event };
    root.connection.conversation.state.setState({
      dialogue: {
        ithaca: {
          ownerId: "ithaca",
          sessionId: "ithaca",
          generation: 1,
          coverage: "complete",
          through: 1,
          records: [
            { sequence: 1, identity: "wind", evidence: { kind: "voice" as const, ...wind } },
          ],
        },
      },
    });
    chat.addUserMessage("ithaca", "Sail", "voice-context");
    chat.startAssistantMessage("ithaca", "voyage");
    chat.appendText("ithaca", "East");
    chat.finishAssistantMessage("ithaca");
    chat.addUserMessage("ithaca", "Row");
    expect(shown()).toEqual(["Wind", "Sail", "(row)", "East", "Row"]);
    store.setState(({ buffers }) => {
      const [prompt, reply, next] = buffers.ithaca!.messages;
      return {
        buffers: {
          ...buffers,
          ithaca: { ...buffers.ithaca!, messages: [prompt!, next!, reply!] },
        },
      };
    });
    expect(shown()).toEqual(["Wind", "Sail", "Row", "(row)", "East"]);
  } finally {
    root.dispose();
  }
});

test("a write to one session leaves another session's entries and selected array identical", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    const timeline = transcriptTimelineFor(root.stores.chat).state;
    chat.addUserMessage("pylos", "Which harbour shelters the fleet?");
    chat.startAssistantMessage("pylos", "pylos-turn");
    chat.appendText("pylos", "The sandy bay.");
    root.connection.conversation.state.setState({
      outputs: [
        {
          conversationId: "pylos",
          epoch: 1,
          outputId: "harbour",
          sessionId: "pylos",
          generated: "The bay is calm.",
          playback: "unknown",
        },
      ],
    });
    chat.addUserMessage("ithaca", "Is the mast ready?");
    chat.startAssistantMessage("ithaca", "ithaca-turn");
    const before = timeline.getState().entries.filter((e) => e.sessionId === "pylos");
    // Read optionally so the tree before #4741, which has no per-session arrays, fails on the entry identity below.
    const selected = timeline.getState().sessions?.get("pylos");
    expect(before.map((e) => e.kind)).toEqual(["message", "message", "speech"]);
    chat.appendText("ithaca", "The mast is ready.");
    const after = timeline.getState().entries.filter((e) => e.sessionId === "pylos");
    expect(after).toHaveLength(before.length);
    for (const [index, entry] of after.entries())
      expect(entry, "OTHER_SESSION_ENTRY_KEPT").toBe(before[index]!);
    expect(timeline.getState().sessions.get("pylos"), "OTHER_SESSION_ARRAY_KEPT").toBe(selected!);
    expect(timeline.getState().sessions.get("ithaca")!.map(entryText)).toEqual([
      "Is the mast ready?",
      "The mast is ready.",
    ]);
  } finally {
    root.dispose();
  }
});

test("a buffer replacement that changes no entry publishes no timeline state", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat;
    chat.getState().addUserMessage("ithaca", "Is the mast ready?");
    const timeline = transcriptTimelineFor(chat).state;
    let published = 0;
    const stop = timeline.subscribe(() => {
      published++;
    });
    chat.setState((s) => ({
      buffers: {
        ...s.buffers,
        ithaca: { ...s.buffers.ithaca!, lastTouched: s.buffers.ithaca!.lastTouched + 1 },
      },
    }));
    stop();
    expect(published, "NO_OP_WRITE_PUBLISHES_NOTHING").toBe(0);
  } finally {
    root.dispose();
  }
});

test("appending to one session reads none of eight background transcripts", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat;
    chat.getState().addUserMessage("ithaca", "Is the mast ready?");
    chat.getState().startAssistantMessage("ithaca", "ithaca-turn");
    let reads = 0;
    const counted = <T extends object>(items: T[]) =>
      new Proxy(items, {
        get(target, property, receiver) {
          reads++;
          return Reflect.get(target, property, receiver);
        },
      });
    const background = Object.fromEntries(
      Array.from({ length: 8 }, (_, session) => [
        `voyage-${session}`,
        {
          messages: counted(
            Array.from({ length: 500 }, (_, index) => ({
              id: `voyage-${session}-${index}`,
              role: index % 2 ? ("assistant" as const) : ("user" as const),
              content: "Row on.",
              parts: [{ kind: "text" as const, text: "Row on." }],
              toolCalls: [],
              timestamp: 0,
              isStreaming: false,
            })),
          ),
          isStreaming: false,
          askUser: null,
          lastTouched: 0,
        },
      ]),
    );
    chat.setState((s) => ({ buffers: { ...s.buffers, ...background } }));
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    chat.getState().appendText("ithaca", "The mast is ready.");
    expect(reads, "BACKGROUND_TRANSCRIPTS_NOT_READ").toBe(0);
    expect(
      transcriptTimelineFor(chat).state.getState().sessions.get("ithaca")!.map(entryText),
    ).toEqual(["Is the mast ready?", "The mast is ready."]);
  } finally {
    root.dispose();
  }
});

test("a grouped reading keeps its fragments' arrival order when its key comes from a later member", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const voice = root.connection.conversation.state;
    const fragment = (sequence: number, text: string) => ({
      kind: "unassigned_input_fragment" as const,
      sequence,
      text,
      conversationId: "ithaca",
      epoch: 1,
      sessionId: "ithaca",
      providerId: "gpt-live",
      activation: 1,
      contextual: true,
    });
    const rows = () =>
      transcriptTimelineFor(root.stores.chat)
        .state.getState()
        .entries.filter((e) => e.kind === "recognition");
    const read = () =>
      rows().map((e) => e.kind === "recognition" && e.fragments.map((f) => f.sequence));
    // The earlier fragment arrives empty, so the later one is drawn first and
    // gives the joined reading its key once the earlier one has words.
    voice.setState({ recognition: [fragment(0, ""), fragment(1, " note?")] });
    expect(read()).toEqual([[1]]);
    voice.setState({ recognition: [fragment(0, "Which"), fragment(1, " note?")] });
    expect(read()).toEqual([[0, 1]]);
    root.stores.chat.getState().addUserMessage("ithaca", "Find the note.");
    expect(read(), "GROUPED_FRAGMENT_KEEPS_ARRIVAL").toEqual([[0, 1]]);
    expect(rows().map(entryText)).toEqual(["Which note?"]);
  } finally {
    root.dispose();
  }
});

// #4741 ruling: grouping and finish-only attachment see one session only.
test("another session's activity neither splits a reading nor lends it finish-only evidence", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const voice = root.connection.conversation.state;
    const fragment = (
      sequence: number,
      text: string,
      sessionId: string,
      finalization?: "final",
    ) => ({
      kind: "unassigned_input_fragment" as const,
      sequence,
      text,
      conversationId: "voyage",
      epoch: 1,
      sessionId,
      providerId: "gpt-live",
      activation: 1,
      contextual: true,
      ...(finalization ? { finalization } : {}),
    });
    const readings = (sessionId: string) =>
      transcriptTimelineFor(root.stores.chat)
        .state.getState()
        .entries.filter((e) => e.kind === "recognition" && e.sessionId === sessionId)
        .map((e) => e.kind === "recognition" && e.fragments.map((f) => f.sequence));
    voice.setState({ recognition: [fragment(0, "Which", "ithaca")] });
    root.stores.chat.getState().addUserMessage("pylos", "A separate harbour.");
    voice.setState((s) => ({
      recognition: [
        ...s.recognition,
        fragment(1, " note?", "ithaca"),
        fragment(2, "", "pylos", "final"),
      ],
    }));
    expect(readings("ithaca"), "ONE_SESSION_READING_STAYS_WHOLE").toEqual([[0, 1]]);
    expect(readings("pylos")).toEqual([]);
  } finally {
    root.dispose();
  }
});

// #4741 ruling: the flat list is each session's entries in turn.
test("the flat entry list holds each session's entries in turn", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    for (const sessionId of ["ithaca", "pylos", "ithaca", "pylos"])
      chat.addUserMessage(sessionId, `Watch from ${sessionId}.`);
    const { entries } = transcriptTimelineFor(root.stores.chat).state.getState();
    expect(
      entries.map((e) => e.sessionId),
      "SESSIONS_IN_TURN",
    ).toEqual(["ithaca", "ithaca", "pylos", "pylos"]);
    const { sessions } = transcriptTimelineFor(root.stores.chat).state.getState();
    expect(entries).toEqual([...sessions.values()].flat());
  } finally {
    root.dispose();
  }
});

for (const late of [false, true])
  test(
    late
      ? "a pending prompt stays after the previous answer when its journal arrives late"
      : "typed prompts follow retained speech and stay with their turn through replay",
    () => {
      const root = createBrainUiRoot({ storage: null });
      try {
        const chat = root.stores.chat.getState();
        const voice = root.connection.conversation.state;
        const timeline = transcriptTimelineFor(root.stores.chat).state;
        const rows = () => timeline.getState().entries.map(entryText).filter(Boolean);
        const speech = {
          sequence: 1,
          identity: "wind",
          evidence: {
            kind: "voice" as const,
            conversationId: "ithaca",
            providerId: "gpt-live",
            epoch: 1,
            event: {
              kind: "unassigned_input_fragment" as const,
              sequence: 1,
              text: "Wind",
              timing: { kind: "unavailable" as const },
            },
          },
        };
        const page = {
          ownerId: "ithaca",
          sessionId: "voyage",
          generation: 1,
          coverage: "complete" as const,
          through: 1,
          records: [speech],
        };
        if (!late) voice.setState({ dialogue: { voyage: page } });
        chat.addUserMessage("voyage", "Sail");
        chat.startAssistantMessage("voyage", "mast");
        chat.appendText("voyage", "East");
        if (!late) expect(rows()).toEqual(["Wind", "Sail", "East"]);
        chat.finishAssistantMessage("voyage");
        if (late) chat.addUserMessage("voyage", "Next");
        voice.setState({
          dialogue: {
            voyage: {
              ...page,
              through: 3,
              records: [
                speech,
                {
                  sequence: 2,
                  identity: "request",
                  evidence: { kind: "request", turnId: "mast" },
                },
                {
                  sequence: 3,
                  identity: "text",
                  evidence: {
                    kind: "backend",
                    turnId: "mast",
                    start: 0,
                    end: 4,
                    text: "East",
                    digest: "a".repeat(64),
                  },
                },
              ],
            },
          },
        });
        if (late) {
          expect(rows()).toEqual(["Wind", "Sail", "East", "Next"]);
          chat.startAssistantMessage("voyage", "sails");
          chat.appendText("voyage", "Ready");
          expect(rows()).toEqual(["Wind", "Sail", "East", "Next", "Ready"]);
          return;
        }
        const messages = root.stores.chat.getState().buffers.voyage!.messages;
        chat.setMessages("voyage", []);
        chat.setMessages("voyage", messages);
        expect(rows()).toEqual(["Wind", "Sail", "East"]);
        chat.addUserMessage("voyage", "Next");
        expect(rows().at(-1)).toBe("Next");
      } finally {
        root.dispose();
      }
    },
  );

test("three successive typed prompts cannot sort above earlier journaled answers after request IDs are lost", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    const voice = root.connection.conversation.state;
    const timeline = transcriptTimelineFor(root.stores.chat).state;
    const rows = () => timeline.getState().entries.map(entryText).filter(Boolean);
    const records: import("@schlessera/brain-ui-sdk/protocol").DialogueRecord[] = [];
    for (const [i, name] of ["Mast", "Sails", "Rudder"].entries()) {
      const turnId = "turn-" + i;
      chat.addUserMessage("voyage", name + "?");
      chat.startAssistantMessage("voyage", turnId);
      chat.appendText("voyage", name);
      chat.finishAssistantMessage("voyage");
      records.push(
        {
          sequence: 2 * i + 1,
          identity: "send-" + i,
          evidence: { kind: "request", turnId, requestId: "send-" + i },
        },
        {
          sequence: 2 * i + 2,
          identity: "text-" + i,
          evidence: {
            kind: "backend",
            turnId,
            start: 0,
            end: name.length,
            text: name,
            digest: "a".repeat(64),
          },
        },
      );
    }
    voice.setState({
      dialogue: {
        voyage: {
          sessionId: "voyage",
          ownerId: "ithaca",
          generation: 1,
          through: 6,
          records,
          coverage: "complete",
        },
      },
    });
    expect(rows()).toEqual(["Mast?", "Mast", "Sails?", "Sails", "Rudder?", "Rudder"]);
  } finally {
    root.dispose();
  }
});

test("tool start, intervening speech, result and answer have distinct positions in one turn", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.addUserMessage("voyage", "Check");
    chat.startAssistantMessage("voyage", "mast");
    chat.appendText("voyage", "Looking");
    chat.startToolCall("voyage", "", "Read");
    chat.setToolResult("voyage", "", "Mast", false);
    chat.startToolCall("voyage", "rope", "Read");
    chat.setToolResult("voyage", "rope", "Ready", false);
    chat.appendText("voyage", "Done");
    chat.startToolCall("voyage", "rope", "Read");
    const voice = root.connection.conversation.state;
    const timeline = transcriptTimelineFor(root.stores.chat).state;
    voice.setState({
      dialogue: {
        voyage: {
          sessionId: "voyage",
          ownerId: "ithaca",
          generation: 1,
          through: 7,
          coverage: "complete",
          records: [
            {
              sequence: 1,
              identity: "request",
              evidence: { kind: "request", turnId: "mast" },
            },
            {
              sequence: 2,
              identity: "text",
              evidence: {
                kind: "backend",
                turnId: "mast",
                start: 0,
                end: 7,
                text: "Looking",
                digest: "a".repeat(64),
              },
            },
            {
              sequence: 3,
              identity: "call",
              evidence: {
                kind: "tool",
                turnId: "mast",
                phase: "call",
                toolUseId: "rope",
              },
            },
            {
              sequence: 4,
              identity: "wind",
              evidence: {
                kind: "voice",
                conversationId: "ithaca",
                providerId: "gpt-live",
                epoch: 1,
                event: {
                  kind: "unassigned_input_fragment",
                  sequence: 1,
                  text: "Wind",
                  timing: { kind: "unavailable" },
                },
              },
            },
            {
              sequence: 5,
              identity: "result",
              evidence: {
                kind: "tool",
                turnId: "mast",
                phase: "result",
                toolUseId: "rope",
              },
            },
            {
              sequence: 6,
              identity: "end",
              evidence: {
                kind: "backend",
                turnId: "mast",
                start: 7,
                end: 11,
                text: "Done",
                digest: "b".repeat(64),
              },
            },
            {
              sequence: 7,
              identity: "next-call",
              evidence: {
                kind: "tool",
                turnId: "mast",
                toolUseId: "rope",
                phase: "call",
                occurrence: 1,
              },
            },
          ],
        },
      },
    });
    const rows = () =>
      timeline
        .getState()
        .entries.map((e) =>
          e.kind === "message" && e.section === "tool-start"
            ? "call"
            : e.kind === "message" && transcriptMessage(e).parts.some((p) => p.kind === "tool")
              ? "result"
              : entryText(e),
        )
        .filter(Boolean);
    const expected = ["Check", "Looking", "result", "call", "Wind", "result", "Done", "result"];
    expect(rows()).toEqual(expected);
    chat.finishAssistantMessage("voyage");
    expect(rows()).toEqual(expected);
    const messages = root.stores.chat.getState().buffers.voyage!.messages;
    chat.setMessages(
      "voyage",
      messages.map((m) =>
        m.role === "user"
          ? m
          : {
              ...m,
              toolCalls: m.toolCalls.map((t) => ({ ...t, name: "mcp__brain-ui__ask_user" })),
              askUserExchanges: [{ requestId: "rope", questions: [] }],
            },
      ),
    );
    const cards = timeline
      .getState()
      .entries.flatMap((e) =>
        e.kind === "message" ? (transcriptMessage(e).askUserExchanges ?? []) : [],
      );
    chat.setMessages(
      "voyage",
      messages.map((m) =>
        m.role === "assistant"
          ? { ...m, failure: { errorClass: "server_error" as const, message: "Storm" } }
          : m,
      ),
    );
    const failed = timeline
      .getState()
      .entries.flatMap((e) =>
        e.kind === "message" && transcriptMessage(e).failure ? [e.toolIndex] : [],
      );
    expect(failed).toEqual([2]);
    expect(cards.map((e) => e.requestId)).toEqual(["rope"]);
    // The anonymous call follows the start, even if its predecessor
    // receives a result only after the intervening speech.
    chat.setMessages(
      "voyage",
      messages.map((m) =>
        m.role === "user"
          ? m
          : {
              ...m,
              parts: m.parts.map((p) =>
                p.kind === "tool" && p.toolIndex < 2 ? { ...p, toolIndex: 1 - p.toolIndex } : p,
              ),
            },
      ),
    );
    expect(rows()).toEqual([
      "Check",
      "Looking",
      "call",
      "result",
      "Wind",
      "result",
      "Done",
      "result",
    ]);
    chat.setMessages("voyage", messages);
    const page = voice.getState().dialogue.voyage!;
    voice.setState({
      dialogue: { voyage: { ...page, records: page.records.filter((r) => r.sequence !== 3) } },
    });
    expect(rows()).toEqual(expected.filter((label) => label !== "call"));
  } finally {
    root.dispose();
  }
});

for (const withText of [true, false])
  test(
    withText
      ? "streaming text keeps its witnessed prefix before the tool during journal lag"
      : "a positioned tool leaves no idle thinking status in progress",
    () => {
      const root = createBrainUiRoot({ storage: null });
      try {
        const chat = root.stores.chat.getState();
        chat.addUserMessage("voyage", "Check");
        chat.startAssistantMessage("voyage", "mast");
        if (withText) chat.appendText("voyage", "Looking");
        chat.startToolCall("voyage", "rope", "Read");
        const voice = root.connection.conversation.state;
        const publish = (done: boolean) =>
          voice.setState({
            dialogue: {
              voyage: {
                sessionId: "voyage",
                ownerId: "ithaca",
                generation: 1,
                through: done ? 4 : withText ? 3 : 2,
                coverage: "complete",
                records: [
                  {
                    sequence: 1,
                    identity: "request",
                    evidence: { kind: "request", turnId: "mast" },
                  },
                  ...(withText
                    ? [
                        {
                          sequence: 2,
                          identity: "text",
                          evidence: {
                            kind: "backend" as const,
                            turnId: "mast",
                            start: 0,
                            end: 7,
                            text: "Looking",
                            digest: "a".repeat(64),
                          },
                        },
                      ]
                    : []),
                  {
                    sequence: withText ? 3 : 2,
                    identity: "call",
                    evidence: { kind: "tool", turnId: "mast", phase: "call", toolUseId: "rope" },
                  },
                  ...(done
                    ? [
                        {
                          sequence: 4,
                          identity: "end",
                          evidence: {
                            kind: "backend" as const,
                            turnId: "mast",
                            start: 7,
                            end: 11,
                            text: "Done",
                            digest: "b".repeat(64),
                          },
                        },
                      ]
                    : []),
                ],
              },
            },
          });
        publish(false);
        const timeline = transcriptTimelineFor(root.stores.chat).state;
        const rows = () =>
          timeline
            .getState()
            .entries.map((e) =>
              e.kind === "message" && e.section === "tool" ? "tool" : entryText(e),
            )
            .filter(Boolean);
        if (!withText) {
          expect(rows()).toEqual(["Check", "tool"]);
          const progress = timeline
            .getState()
            .entries.flatMap((e) =>
              e.kind === "message" && e.section === "progress"
                ? [transcriptMessage(e).isStreaming]
                : [],
            );
          expect(progress).toEqual([false]);
          return;
        }
        expect(rows()).toEqual(["Check", "Looking", "tool"]);
        chat.appendText("voyage", "Done");
        expect(timeline.getState().entries.find((e) => entryText(e) === "Looking")?.key).toBe(
          "dialogue:2",
        );
        expect(rows()).toEqual(["Check", "Looking", "tool", "Done"]);
        publish(true);
        expect(rows()).toEqual(["Check", "Looking", "tool", "Done"]);
      } finally {
        root.dispose();
      }
    },
  );

test("a missing final witness keeps restored text with its own tool turn", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    root.connection.conversation.state.setState({
      dialogue: {
        voyage: {
          sessionId: "voyage",
          ownerId: "ithaca",
          generation: 1,
          through: 5,
          coverage: "complete",
          records: [
            { sequence: 1, identity: "request", evidence: { kind: "request", turnId: "mast" } },
            {
              sequence: 2,
              identity: "text",
              evidence: {
                kind: "backend",
                turnId: "mast",
                start: 0,
                end: 7,
                text: "Looking",
                digest: "a".repeat(64),
              },
            },
            {
              sequence: 3,
              identity: "call",
              evidence: { kind: "tool", turnId: "mast", phase: "call", toolUseId: "rope" },
            },
            { sequence: 4, identity: "next", evidence: { kind: "request", turnId: "sails" } },
            {
              sequence: 5,
              identity: "reply",
              evidence: {
                kind: "backend",
                turnId: "sails",
                start: 0,
                end: 5,
                text: "Ready",
                digest: "b".repeat(64),
              },
            },
          ],
        },
      },
    });
    const chat = root.stores.chat.getState();
    chat.addUserMessage("source", "Check");
    chat.startAssistantMessage("source", "mast");
    chat.appendText("source", "Looking");
    chat.startToolCall("source", "rope", "Read");
    chat.appendText("source", "Done");
    chat.finishAssistantMessage("source");
    chat.addUserMessage("source", "Sails?");
    chat.startAssistantMessage("source", "sails");
    chat.appendText("source", "Ready");
    chat.finishAssistantMessage("source");
    const state = root.connection.conversation.state;
    const retained = state.getState().dialogue.voyage!;
    state.setState({
      dialogue: {
        voyage: retained,
        source: {
          ...retained,
          sessionId: "source",
          ownerId: "raft",
          records: retained.records.slice(2),
        },
      },
    });
    expect(
      transcriptTimelineFor(root.stores.chat)
        .state.getState()
        .entries.filter((e) => e.sessionId === "source" && e.kind === "message")
        .map((e) => (e.kind === "message" && e.section === "tool" ? "tool" : entryText(e)))
        .filter(Boolean),
    ).toEqual(["Check", "Looking", "tool", "Done", "Sails?", "Ready"]);
    state.setState({ dialogue: { voyage: retained } });
    chat.setMessages(
      "voyage",
      root.stores.chat
        .getState()
        .buffers.source!.messages.map((m) => ({ ...m, fromHistory: true })),
    );
    const rows = () =>
      transcriptTimelineFor(root.stores.chat)
        .state.getState()
        .entries.filter((e) => e.sessionId === "voyage" && e.kind === "message")
        .map((e) => (e.kind === "message" && e.section === "tool" ? "tool" : entryText(e)))
        .filter(Boolean);
    expect(rows()).toEqual(["Check", "Looking", "tool", "Done", "Sails?", "Ready"]);
    const voice = root.connection.conversation.state;
    const page = voice.getState().dialogue.voyage!;
    voice.setState({ dialogue: { voyage: { ...page, records: page.records.slice(2) } } });
    expect(rows()).toEqual(["Check", "Looking", "tool", "Done", "Sails?", "Ready"]);
    voice.setState({ dialogue: {} });
    chat.setMessages(
      "voyage",
      root.stores.chat
        .getState()
        .buffers.voyage!.messages.map((m, i) =>
          i === 0 ? { ...m, source: "voice-context" as const } : m,
        ),
    );
    expect(rows()).toEqual(["Check", "Looking", "tool", "Done", "Sails?", "Ready"]);
  } finally {
    root.dispose();
  }
});

test("reused tool IDs preserve each call's input and output", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.addUserMessage("voyage", "Check");
    chat.startAssistantMessage("voyage", "mast");
    for (const name of ["Mast", "Sail"]) {
      chat.startToolCall("voyage", "rope", "Read");
      chat.completeToolCall("voyage", "rope", "Read", { name });
      chat.setToolResult("voyage", "rope", name, false);
    }
    const calls = root.stores.chat.getState().buffers.voyage!.messages.at(-1)!.toolCalls;
    expect(calls.map((t) => [t.input, t.output])).toEqual([
      [{ name: "Mast" }, "Mast"],
      [{ name: "Sail" }, "Sail"],
    ]);
  } finally {
    root.dispose();
  }
});

for (const missingFirst of [true, false])
  test(
    missingFirst
      ? "missing initial text evidence keeps the tool between native parts"
      : "live text following a second tool stays after its call while the last witness is pending",
    () => {
      const root = createBrainUiRoot({ storage: null });
      try {
        const chat = root.stores.chat.getState();
        chat.addUserMessage("voyage", "Check");
        chat.startAssistantMessage("voyage", "mast");
        chat.appendText("voyage", "Looking");
        chat.startToolCall("voyage", "rope", "Read");
        chat.appendText("voyage", "Done");
        const records: import("@schlessera/brain-ui-sdk/protocol").DialogueRecord[] = [
          { sequence: 1, identity: "request", evidence: { kind: "request", turnId: "mast" } },
          {
            sequence: 2,
            identity: "text",
            evidence: {
              kind: "backend",
              turnId: "mast",
              start: 0,
              end: 7,
              text: "Looking",
              digest: "a".repeat(64),
            },
          },
          {
            sequence: 3,
            identity: "call",
            evidence: { kind: "tool", turnId: "mast", phase: "call", toolUseId: "rope" },
          },
          {
            sequence: 4,
            identity: "next",
            evidence: {
              kind: "backend",
              turnId: "mast",
              start: 7,
              end: 11,
              text: "Done",
              digest: "b".repeat(64),
            },
          },
          {
            sequence: 5,
            identity: "second",
            evidence: { kind: "tool", turnId: "mast", phase: "call", toolUseId: "sail" },
          },
        ];
        if (!missingFirst) {
          root.connection.conversation.state.setState({
            dialogue: {
              voyage: {
                sessionId: "voyage",
                ownerId: "ithaca",
                generation: 1,
                through: 3,
                coverage: "complete",
                records: records.slice(0, 3),
              },
            },
          });
          chat.startToolCall("voyage", "sail", "Read");
          chat.appendText("voyage", "Ready");
        } else chat.finishAssistantMessage("voyage");
        root.connection.conversation.state.setState({
          dialogue: {
            voyage: {
              sessionId: "voyage",
              ownerId: "ithaca",
              generation: 1,
              through: missingFirst ? 4 : 5,
              coverage: "complete",
              records: missingFirst
                ? records.filter((r) => r.sequence !== 2 && r.sequence !== 5)
                : records,
            },
          },
        });
        const rows = transcriptTimelineFor(root.stores.chat)
          .state.getState()
          .entries.filter((e) => e.kind === "message")
          .map((e) => (e.section === "tool" ? "tool" : entryText(e)))
          .filter(Boolean);
        expect(rows).toEqual([
          "Check",
          "Looking",
          "tool",
          "Done",
          ...(missingFirst ? [] : ["tool", "Ready"]),
        ]);
      } finally {
        root.dispose();
      }
    },
  );

test("streaming plain assistant message that fails or gains runtimeNotice in-place marks entry.terminal", () => {
  const root = createBrainUiRoot({ storage: null });
  try {
    const chat = root.stores.chat.getState();
    chat.setActiveSession("voyage");
    chat.addUserMessage("voyage", "Chart the strait");
    chat.startAssistantMessage("voyage", "turn-fail");
    chat.appendText("voyage", "Checking currents…");

    const before = transcriptTimelineFor(root.stores.chat).state.getState().entries.at(-1);
    expect(before?.kind).toBe("message");
    expect(before?.kind === "message" && before.terminal).toBeUndefined();

    // Update the streaming message in-place with a turn failure (zero tool calls).
    root.stores.chat.setState((state) => {
      const buf = state.buffers.voyage!;
      const msgs = buf.messages.slice();
      const last = msgs[msgs.length - 1]!;
      msgs[msgs.length - 1] = {
        ...last,
        failure: {
          code: "provider_error",
          message: "Upstream closed.",
          recoverable: true,
        } as unknown as NonNullable<typeof last.failure>,
      };
      return {
        buffers: {
          ...state.buffers,
          voyage: { ...buf, messages: msgs },
        },
      };
    });

    const afterFailure = transcriptTimelineFor(root.stores.chat).state.getState().entries.at(-1);
    expect(afterFailure?.kind).toBe("message");
    expect(afterFailure?.kind === "message" && afterFailure.terminal).toBe(true);
  } finally {
    root.dispose();
  }
});
