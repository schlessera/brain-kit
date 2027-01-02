import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, spyOn, test, describe } from "bun:test";
import type {
  listSessions as sdkListSessions,
  getSessionMessages as sdkGetSessionMessages,
  SDKSessionInfo,
  SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  sessionPromptContext,
  sessionPromptContextLocation,
} from "@schlessera/brain-ui-sdk/server";
import { installTestHome } from "../../../scripts/test-home.js";
import { buildSessionHistory, createHistory } from "../src/history";
import { StreamAdapter } from "../src/stream-adapter";
import {
  claudePromptContext,
  claudePromptContextProvenanceLocation,
} from "../src/prompt-context.js";

const brain = mkdtempSync(join(tmpdir(), "claude-history-context-"));
afterAll(() => rmSync(brain, { recursive: true, force: true }));

// A transcript entry as `getSessionMessages` returns it; `message` is opaque
// (unknown) to the SDK, so fixtures only need the `.message.content` blocks the
// normalizer reads.
const entry = (type: string, content: unknown): SessionMessage =>
  ({
    type,
    uuid: crypto.randomUUID(),
    session_id: "sess",
    message: { content },
    parent_tool_use_id: null,
  }) as unknown as SessionMessage;

const messagesFn = (msgs: SessionMessage[]): typeof sdkGetSessionMessages =>
  (async () => msgs) as unknown as typeof sdkGetSessionMessages;

const sessionsFn = (infos: SDKSessionInfo[]): typeof sdkListSessions =>
  (async () => infos) as unknown as typeof sdkListSessions;

describe("getHistory normalization", () => {
  test("non-object content blocks are skipped without throwing, and the rest replays unchanged (#5250)", async () => {
    const wellFormed = [
      entry("assistant", [
        { type: "thinking", thinking: "Which way home?" },
        { type: "text", text: "West." },
        { type: "tool_use", id: "oar", name: "Read", input: { path: "ithaca.md" } },
      ]),
      entry("user", [
        { type: "tool_result", tool_use_id: "oar", content: "Rocky", is_error: false },
        { type: "image" },
        { type: "text", text: "Go on." },
      ]),
    ];
    const malformed = [
      entry("assistant", [
        null,
        { type: "thinking", thinking: "Which way home?" },
        7,
        { type: "text", text: "West." },
        { type: "tool_use", id: "oar", name: "Read", input: { path: "ithaca.md" } },
      ]),
      entry("user", [
        null,
        { type: "tool_result", tool_use_id: "oar", content: "Rocky", is_error: false },
        "stray",
        { type: "image" },
        { type: "text", text: "Go on." },
      ]),
    ];
    // A runtime-written (synthetic) entry is read by the API-error and notice classifiers first.
    const synthetic = {
      ...entry("assistant", [null]),
      message: { model: "<synthetic>", content: [null] },
    } as unknown as SessionMessage;
    const expected = await buildSessionHistory("sess", messagesFn(wellFormed), brain);
    let replayed: Awaited<ReturnType<typeof buildSessionHistory>> | undefined;
    let failure: unknown;
    try {
      replayed = await buildSessionHistory("sess", messagesFn(malformed), brain);
    } catch (error) {
      failure = error;
    }
    expect(failure, "MALFORMED_BLOCKS_NEVER_THROW").toBeUndefined();
    expect(replayed, "WELL_FORMED_BLOCKS_REPLAY_UNCHANGED").toEqual(expected);
    await expect(
      buildSessionHistory("sess", messagesFn([synthetic]), brain),
      "MALFORMED_SYNTHETIC_BLOCKS_NEVER_THROW",
    ).resolves.toBeDefined();
  });

  describe("a transcript whose shape changed upstream (#1370)", () => {
    const read = async (transcript: unknown[]) => {
      const logged: string[] = [];
      const history = createHistory({
        brainPath: brain,
        getSessionMessagesFn: messagesFn(transcript as SessionMessage[]),
        log: (level, message, attrs) =>
          logged.push(`${level} ${String(attrs?.["session.id"])}: ${message}`),
      });
      return { replayed: await history.getHistory("sess"), logged };
    };
    const kept = entry("assistant", [{ type: "text", text: "West." }]);
    const keptMessage = {
      role: "assistant" as const,
      content: "West.",
      toolCalls: [],
      parts: [{ kind: "text" as const, text: "West." }],
    };

    test("a renamed field is logged once per read and the rest of the chat replays", async () => {
      const { replayed, logged } = await read([
        { ...entry("user", []), message: { body: "Which way to Ithaca?" } },
        { ...entry("user", []), message: { body: "Past the Sirens?" } },
        entry("assistant", [
          { type: "text", words: "By the Sirens' rock." },
          { type: "tool_use", id: "oar", tool: "Read", input: {} },
        ]),
        kept,
      ]);
      expect(logged, "RENAMED_FIELDS_ARE_REPORTED").toEqual([
        "warn sess: chat history left out transcript content it cannot read: " +
          'malformed "user" entry (2), malformed "text" block (1), malformed "tool_use" block (1)',
      ]);
      // Transcript text never reaches the log.
      expect(logged.join()).not.toMatch(/Ithaca|Sirens/);
      expect(replayed).toEqual([keptMessage]);
    });

    test.each([
      ["no name", { type: "tool_use", id: "sail", input: {} }],
      ["unreadable input", { type: "tool_use", id: "sail", name: "Bash", input: "row" }],
    ])(
      "a call with %s keeps its result from an earlier call with its ID (#6960)",
      async (_, unreadable) => {
        const step = (id: string, ...content: unknown[]) => ({
          ...entry("assistant", content),
          message: { id, content },
        });
        const call = (id: string) => ({ type: "tool_use", id, name: "Read", input: {} });
        const got = (id: string, content: string) =>
          entry("user", [{ type: "tool_result", tool_use_id: id, content }]);
        const { replayed, logged } = await read([
          entry("user", "Is the sail mended?"),
          step("look", call("sail")),
          // One step, saved as two entries. Its first call is unreadable.
          step("mend", unreadable, call("oar")),
          step("mend", call("sail")),
          got("sail", "Torn"),
          got("oar", "Rowed"),
          entry("user", "And the mast?"),
          step("mast", call("sail")),
          got("sail", "Standing"),
          step("again", unreadable),
          got("sail", "Fallen"),
          entry("user", "And the anchor?"),
          step("anchor", call("sail")),
          step("weigh", unreadable),
          got("sail", "Aweigh"),
        ]);
        expect(
          replayed.map((message) => message.toolCalls.map((made) => [made.id, made.output])),
          "EACH_CALL_KEEPS_ITS_OWN_RESULT",
        ).toEqual([
          [],
          [
            ["sail", undefined],
            ["oar", "Rowed"],
            ["sail", undefined],
          ],
          [],
          [["sail", "Standing"]],
          [],
          [["sail", undefined]],
        ]);
        expect(logged).toEqual([
          "warn sess: chat history left out transcript content it cannot read: " +
            'malformed "tool_use" block (3)',
        ]);
      },
    );

    test.each([
      ["content", { content: 7 }],
      ["error flag", { content: "Torn", is_error: "yes" }],
    ])(
      "a result with an unreadable %s leaves its call without one and the next result to the next call (#6960)",
      async (_, unreadable) => {
        // One step, saved as an entry for each of its calls.
        const calls = (step: string, count: number) =>
          Array.from({ length: count }, () => {
            const content = [{ type: "tool_use", id: "sail", name: "Read", input: {} }];
            return { ...entry("assistant", content), message: { id: step, content } };
          });
        const got = (content: string | null) => ({
          type: "tool_result",
          tool_use_id: "sail",
          content,
        });
        const bad = { type: "tool_result", tool_use_id: "sail", ...unreadable };
        const { replayed, logged } = await read([
          entry("user", "Two sails, the first result unreadable"),
          ...calls("both", 2),
          entry("user", [bad]),
          entry("user", [got("Mended")]),
          entry("user", "Three sails, in one entry"),
          ...calls("three", 3),
          entry("user", [got(null), bad, got("Stowed")]),
          entry("user", "An answered call"),
          ...calls("answered", 1),
          entry("user", [got("Standing")]),
          entry("user", [bad]),
          entry("user", "A corrected result"),
          ...calls("corrected", 1),
          entry("user", [bad]),
          entry("user", [got("Aweigh")]),
          entry("user", "Results that name no call"),
          ...calls("unnamed", 1),
          entry("user", [
            { ...bad, tool_use_id: "oar" },
            { ...bad, tool_use_id: 7 },
            got("Hauled"),
          ]),
        ]);
        expect(
          replayed
            .filter((message) => message.role === "assistant")
            .map((message) => message.toolCalls.map((made) => [made.output, made.isError])),
          "AN_UNREADABLE_RESULT_KEEPS_ITS_PLACE",
        ).toEqual([
          [
            [undefined, undefined],
            ["Mended", false],
          ],
          [
            ["", false],
            [undefined, undefined],
            ["Stowed", false],
          ],
          [["Standing", false]],
          [["Aweigh", false]],
          [["Hauled", false]],
        ]);
        expect(logged).toEqual([
          "warn sess: chat history left out transcript content it cannot read: " +
            'malformed "tool_result" block (6)',
        ]);
      },
    );

    test("an unknown entry kind is skipped and logged, without repeating text found in its place", async () => {
      const { replayed, logged } = await read([
        entry("summary", "The voyage so far"),
        entry("The voyage so far", []),
        null,
        kept,
      ]);
      expect(replayed).toEqual([keptMessage]);
      expect(logged, "UNKNOWN_KINDS_ARE_REPORTED").toEqual([
        "warn sess: chat history left out transcript content it cannot read: " +
          'unknown "summary" entry (1), unknown unnamed entry (2)',
      ]);
    });

    test("fields and block kinds history does not read are no reason to log", async () => {
      const { replayed, logged } = await read([
        entry("system", undefined),
        {
          ...entry("assistant", [
            { type: "redacted_thinking", data: "opaque" },
            { type: "text", text: "West.", citations: null },
          ]),
          added: true,
        },
      ]);
      expect(replayed).toEqual([keptMessage]);
      expect(logged).toEqual([]);
    });

    test("an entry without a uuid still shows its text", async () => {
      const { uuid: _uuid, ...unnamed } = entry("user", "Which way home?");
      const { replayed, logged } = await read([unnamed]);
      expect(replayed).toEqual([{ role: "user", content: "Which way home?", toolCalls: [] }]);
      expect(logged).toEqual([]);
    });
  });

  test("a tool result of several text blocks replays with the separator it had live", async () => {
    // Live and replay join the same blocks the same way (#4720).
    const blocks = [
      { type: "text", text: "first" },
      { type: "text", text: "second" },
    ];
    const toolUse = entry("assistant", [
      { type: "tool_use", id: "oar", name: "Read", input: { path: "ithaca.md" } },
    ]);
    const toolResult = entry("user", [
      { type: "tool_result", tool_use_id: "oar", content: blocks, is_error: false },
    ]);
    const live = new StreamAdapter().adapt({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "oar", content: blocks, is_error: false }],
      },
    } as never);
    expect(live).toEqual([
      { type: "tool_result", toolUseId: "oar", output: "first\nsecond", isError: false },
    ]);
    const replayed = await buildSessionHistory("sess", messagesFn([toolUse, toolResult]), brain);
    expect(
      replayed.flatMap((message) => message.toolCalls ?? []).map((call) => call.output),
    ).toEqual(["first\nsecond"]);
  });

  test("folds thinking/text/tool blocks into parts and matches tool results", async () => {
    const transcript = [
      entry("user", [{ type: "text", text: "Hello" }]),
      entry("assistant", [
        { type: "thinking", thinking: "let me look" },
        { type: "text", text: "Sure" },
        { type: "tool_use", id: "t1", name: "Read", input: { path: "a.md" } },
      ]),
      entry("user", [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: "file body",
          is_error: false,
        },
      ]),
    ];

    const history = createHistory({
      brainPath: brain,
      getSessionMessagesFn: messagesFn(transcript),
    });
    const out = await history.getHistory("sess");

    expect(out).toEqual([
      { role: "user", content: "Hello", toolCalls: [] },
      {
        role: "assistant",
        content: "Sure",
        thinking: "let me look",
        toolCalls: [
          {
            id: "t1",
            name: "Read",
            input: { path: "a.md" },
            output: "file body",
            isError: false,
          },
        ],
        parts: [
          { kind: "thinking", text: "let me look" },
          { kind: "text", text: "Sure" },
          { kind: "tool", toolIndex: 0 },
        ],
      },
    ]);
  });

  test("merges consecutive assistant entries and offsets tool indices", async () => {
    const transcript = [
      entry("assistant", [
        { type: "text", text: "one" },
        { type: "tool_use", id: "a", name: "Glob", input: {} },
      ]),
      entry("assistant", [
        { type: "text", text: "two" },
        { type: "tool_use", id: "b", name: "Grep", input: {} },
      ]),
    ];
    const history = createHistory({
      brainPath: brain,
      getSessionMessagesFn: messagesFn(transcript),
    });
    const [msg] = await history.getHistory("sess");

    expect(msg!.content).toBe("one\n\ntwo");
    expect(msg!.toolCalls.map((t) => t.id)).toEqual(["a", "b"]);
    expect(msg!.parts).toEqual([
      { kind: "text", text: "one" },
      { kind: "tool", toolIndex: 0 },
      { kind: "text", text: "two" },
      { kind: "tool", toolIndex: 1 },
    ]);
  });

  test("counts image attachments and skips empty tool-result-only user entries", async () => {
    const transcript = [
      entry("user", [
        { type: "text", text: "look at this" },
        { type: "image", source: {} },
      ]),
      // A tool-result-only user entry carries no renderable text → skipped.
      entry("user", [{ type: "tool_result", tool_use_id: "x", content: "", is_error: false }]),
    ];
    const history = createHistory({
      brainPath: brain,
      getSessionMessagesFn: messagesFn(transcript),
    });
    const out = await history.getHistory("sess");
    expect(out).toEqual([
      {
        role: "user",
        content: "look at this",
        toolCalls: [],
        attachmentCount: 1,
      },
    ]);
  });
});

describe("listSessions normalization", () => {
  test("first-prompt titles omit only a complete trailing host-context block", async () => {
    const host = mkdtempSync(join(tmpdir(), "claude-title-host-"));
    try {
      const wire = sessionPromptContext(host, brain, "title-session").prepare("Continue", {
        sandbox: "Use the voyage scratch area.",
      }).text;
      const unmatched = wire.slice(0, wire.lastIndexOf("\n"));
      const infos = [
        { sessionId: "fallback", firstPrompt: wire },
        { sessionId: "unmatched", firstPrompt: unmatched },
        { sessionId: "summary", firstPrompt: wire, summary: "Voyage summary" },
        {
          sessionId: "custom",
          firstPrompt: wire,
          summary: "Voyage summary",
          customTitle: "Ithaca",
        },
      ].map((info) => ({ ...info, lastModified: 200, fileSize: 1 })) as SDKSessionInfo[];
      const history = createHistory({ brainPath: brain, listSessionsFn: sessionsFn(infos) });
      expect((await history.listSessions()).map((s) => s.title)).toEqual([
        "Continue",
        unmatched,
        "Voyage summary",
        "Ithaca",
      ]);
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  });

  test("maps SDK session info and filters automation sessions", async () => {
    const infos: SDKSessionInfo[] = [
      {
        sessionId: "s1",
        summary: "Chat about search",
        lastModified: 200,
        createdAt: 100,
        firstPrompt: "How does search work?",
      },
      {
        sessionId: "s2",
        summary: "sync",
        lastModified: 300,
        firstPrompt: "/sync",
      },
      {
        sessionId: "s3",
        summary: "auto",
        lastModified: 400,
        customTitle: "Renamed",
        firstPrompt: "hello",
      },
    ] as unknown as SDKSessionInfo[];

    const history = createHistory({
      brainPath: brain,
      listSessionsFn: sessionsFn(infos),
    });
    const out = await history.listSessions();

    expect(out).toEqual([
      {
        id: "s1",
        title: "Chat about search",
        createdAt: 100,
        lastActiveAt: 200,
        totalCostUsd: 0,
        numTurns: 0,
      },
      {
        id: "s3",
        title: "Renamed",
        createdAt: 400,
        lastActiveAt: 400,
        totalCostUsd: 0,
        numTurns: 0,
      },
    ]);
  });

  test("listSessions swallows SDK errors and returns []", async () => {
    const throwingFn = (async () => {
      throw new Error("no store");
    }) as unknown as typeof sdkListSessions;
    const history = createHistory({
      brainPath: brain,
      listSessionsFn: throwingFn,
    });
    expect(await history.listSessions()).toEqual([]);
  });
});

test("a history read opens the prompt-context file once, whatever the number of user entries (#4859)", async () => {
  const home = installTestHome(),
    ithaca = mkdtempSync(join(tmpdir(), "claude-history-opens-"));
  try {
    const session = crypto.randomUUID(),
      store = claudePromptContext(ithaca, session);
    store.retainAppend("Odysseus keeps the log.");
    const transcript: SessionMessage[] = [];
    for (let turn = 0; turn < 20; turn++) {
      const sent = store.prepare(`Turn ${turn}: which way to Ithaca?`, {
        device: turn % 2 ? "phone" : "tablet",
      });
      store.acknowledge(sent.id);
      transcript.push(
        { ...entry("user", [{ type: "text", text: sent.text }]), uuid: sent.id } as SessionMessage,
        entry("assistant", [
          { type: "tool_use", id: `call-${turn}`, name: "brain_search", input: {} },
        ]),
        entry("user", [
          { type: "tool_result", tool_use_id: `call-${turn}`, content: "Ithaca lies west." },
        ]),
        entry("assistant", [{ type: "text", text: "Sail west." }]),
      );
    }
    const { dir, name } = sessionPromptContextLocation(
      process.env.CLAUDE_CONFIG_DIR!,
      ithaca,
      session,
    );
    const open = spyOn(fs, "openSync");
    let history, opens;
    try {
      history = await buildSessionHistory(
        session,
        (async () => transcript) as unknown as typeof sdkGetSessionMessages,
        ithaca,
      );
      opens = open.mock.calls.filter(([path]) => path === join(dir, name)).length;
    } finally {
      open.mockRestore();
    }
    expect(opens, "ONE_PROMPT_CONTEXT_READ_PER_HISTORY").toBe(1);
    expect(
      history.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(Array.from({ length: 20 }, (_, turn) => `Turn ${turn}: which way to Ithaca?`));
  } finally {
    rmSync(ithaca, { recursive: true, force: true });
    home.dispose();
  }
});

for (const marker of ["invalid", ""])
  test(`a damaged provenance marker (${JSON.stringify(marker)}) never hides the session's messages (#4376)`, async () => {
    const home = installTestHome(),
      ithaca = mkdtempSync(join(tmpdir(), "claude-history-marker-"));
    try {
      const session = crypto.randomUUID(),
        store = claudePromptContext(ithaca, session);
      store.retainAppend("Odysseus keeps the log.");
      const sent = store.prepare("Which way to Ithaca?", { device: "tablet" });
      store.acknowledge(sent.id);
      const provenance = claudePromptContextProvenanceLocation(ithaca, session),
        path = join(provenance.dir, provenance.name);
      fs.writeFileSync(path, marker);
      const history = createHistory({
        brainPath: ithaca,
        getSessionMessagesFn: (async () => [
          { ...entry("user", [{ type: "text", text: sent.text }]), uuid: sent.id },
          entry("assistant", [{ type: "text", text: "Sail west." }]),
        ]) as unknown as typeof sdkGetSessionMessages,
      });
      expect(
        (await history.getHistory(session)).map((message) => message.content),
        "HISTORY_READS_WITHOUT_THE_MARKER",
      ).toEqual(["Which way to Ithaca?", "Sail west."]);
      expect(fs.readFileSync(path, "utf8"), "HISTORY_LEAVES_THE_MARKER").toBe(marker);
      expect(
        () => claudePromptContext(ithaca, session, undefined, true),
        "RESUME_STILL_REFUSES",
      ).toThrow("Invalid Claude prompt-context provenance");
    } finally {
      rmSync(ithaca, { recursive: true, force: true });
      home.dispose();
    }
  });
