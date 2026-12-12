/**
 * History replication and typed tool outputs (#4652).
 *
 * A typed renderer (the GitHub and Gmail packs) parses a call's recorded
 * output as JSON. When a history message is over the replication budget, the
 * host cuts its long strings; a JSON document cut mid-way no longer parses, so
 * the card fell back to raw text on every reload. The ruled fix is an explicit
 * replicated-result state: a cut output is marked `outputCut: true`, and a
 * typed one is withheld rather than sent as a partial JSON string.
 *
 * The provider-facing history is checked on its own (the last describe): the
 * source messages keep their exact bytes, whatever the replay sent.
 */
import { describe, expect, test } from "bun:test";
import type {
  SessionHistoryMessage,
  ServerSessionHistory,
} from "@schlessera/brain-ui-sdk/protocol";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import { parseToolPayload } from "@schlessera/brain-ui-sdk/tool-contracts";

import { sendSessionHistory } from "../src/ws/history";
import { type WSContext } from "../src/ws/clients";
import { shrinkForReplication } from "../src/ws/shrink";
import {
  GITHUB_READ,
  GITHUB_READ_NAME,
  GMAIL_READ,
  GMAIL_READ_NAME,
  githubIssueRead,
  gmailMessageRead,
  shellLog,
  smallGithubIssueRead,
} from "./fixtures/typed-tool-outputs";

// Independent of the implementation's constants, so the bounds cannot drift with their oracle.
const FRAME_BUDGET_BYTES = 512_000;
const HISTORY_BUDGET_BYTES = 400_000;

function fakeSocket() {
  const sent: string[] = [];
  const ws: WSContext & { sent: string[] } = {
    sent,
    send(data) {
      sent.push(data);
    },
  };
  return ws;
}

/** Every frame as the client's own schema reads it: the replay a browser actually gets. */
function replayed(ws: { sent: string[] }): SessionHistoryMessage[] {
  return ws.sent.flatMap((raw) => {
    expect(Buffer.byteLength(raw, "utf8"), "HISTORY_FRAME_WITHIN_CAP").toBeLessThanOrEqual(
      FRAME_BUDGET_BYTES,
    );
    const parsed = parseServerMessage(raw);
    if (!parsed.ok) throw new Error(`client refused the history frame: ${parsed.error}`);
    expect(parsed.message.type).toBe("session_history");
    return (parsed.message as ServerSessionHistory).messages;
  });
}

type Call = SessionHistoryMessage["toolCalls"][number];
const contractOf = (call: Call) =>
  call.name === GITHUB_READ_NAME ? GITHUB_READ : call.name === GMAIL_READ_NAME ? GMAIL_READ : null;

/**
 * One assistant message as the #4210 review reproduced it, with GitHub reads
 * beside the Gmail reads: six busy-issue reads (about 50 kB each), seven
 * near-cap message reads (about 33 kB each), one long shell log and one small
 * issue read. Together they are well past the 400,000-byte history bound.
 */
function longTurn(): SessionHistoryMessage {
  const toolCalls: Call[] = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: `toolu_github_${i}`,
      name: GITHUB_READ_NAME,
      input: { repository: "ithaca/hall", number: 380 + i },
      output: githubIssueRead(380 + i),
    })),
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `toolu_gmail_${i}`,
      name: GMAIL_READ_NAME,
      input: { kind: "message", id: `19a1c6f2a19c${String(i).padStart(4, "0")}` },
      output: gmailMessageRead(i),
    })),
    {
      id: "toolu_shell",
      name: "Bash",
      input: { command: "tail -n 4000 axes.log" },
      output: shellLog(90_000),
    },
    {
      id: "toolu_small",
      name: GITHUB_READ_NAME,
      input: { repository: "ithaca/hall", number: 388 },
      output: smallGithubIssueRead(),
    },
  ];
  return {
    role: "assistant",
    content: "The cellar and the raft, as the steward and Calypso report them.",
    toolCalls,
    parts: [
      ...toolCalls.map((_, toolIndex) => ({ kind: "tool" as const, toolIndex })),
      { kind: "text", text: "The cellar and the raft, as the steward and Calypso report them." },
    ],
  };
}

describe("history replication marks a cut tool output (#4652)", () => {
  test("the fixtures are what a typed renderer parses, and the turn is over the history bound", () => {
    const turn = longTurn();
    for (const call of turn.toolCalls) {
      const contract = contractOf(call);
      if (contract)
        expect(
          parseToolPayload(contract, call.output),
          `${call.id} parses as recorded`,
        ).not.toBeNull();
    }
    expect(JSON.stringify(turn).length, "the message needs cutting").toBeGreaterThan(
      HISTORY_BUDGET_BYTES,
    );
    for (const call of turn.toolCalls.slice(0, 13))
      expect(call.output!.length, `${call.id} is production-sized`).toBeGreaterThan(30_000);
  });

  test("a cut typed output arrives as the marker, never as a JSON string cut mid-way", () => {
    const ws = fakeSocket();
    sendSessionHistory(ws, "sess-cellar", [longTurn()]);
    const [message] = replayed(ws);
    expect(
      message.toolCalls.map((call) => call.id),
      "every call is replayed",
    ).toEqual(longTurn().toolCalls.map((call) => call.id));

    const typed = message.toolCalls.filter((call) => contractOf(call) && call.id !== "toolu_small");
    expect(typed).toHaveLength(13);
    for (const call of typed) {
      // The renderer either draws the card or knows the output was cut: never raw truncated JSON.
      if (call.output !== undefined)
        expect(
          parseToolPayload(contractOf(call)!, call.output),
          `HISTORY_CUT_TYPED_NEVER_PARTIAL_JSON: ${call.id}`,
        ).not.toBeNull();
      expect(call.outputCut, `HISTORY_CUT_TYPED_MARKED: ${call.id}`).toBe(true);
      expect(call.output, `HISTORY_CUT_TYPED_WITHHELD: ${call.id}`).toBeUndefined();
      expect(call.input, "the call's input still says what was read").toEqual(
        longTurn().toolCalls.find((source) => source.id === call.id)!.input,
      );
    }
  });

  test("a cut plain-text output keeps its elided head beside the marker", () => {
    const ws = fakeSocket();
    sendSessionHistory(ws, "sess-cellar", [longTurn()]);
    const [message] = replayed(ws);
    const shell = message.toolCalls.find((call) => call.id === "toolu_shell")!;
    expect(shell.outputCut, "HISTORY_CUT_PLAIN_MARKED").toBe(true);
    expect(shell.output, "HISTORY_CUT_PLAIN_KEEPS_HEAD").toStartWith(shellLog(200));
    expect(shell.output).toMatch(/\n…\[\d+ chars elided\]$/);
  });

  test("an output no pass cut renders as today: whole, and unmarked", () => {
    const ws = fakeSocket();
    sendSessionHistory(ws, "sess-cellar", [longTurn()]);
    const [message] = replayed(ws);
    const small = message.toolCalls.find((call) => call.id === "toolu_small")!;
    expect(small.output, "HISTORY_UNCUT_BYTE_IDENTICAL").toBe(smallGithubIssueRead());
    expect(small, "HISTORY_UNCUT_UNMARKED").not.toHaveProperty("outputCut");
    expect(parseToolPayload(GITHUB_READ, small.output)).not.toBeNull();
  });

  test("a history under the bound is sent as it was recorded, typed outputs and all", () => {
    const turn: SessionHistoryMessage = {
      role: "assistant",
      content: "",
      toolCalls: [
        { id: "toolu_github", name: GITHUB_READ_NAME, input: {}, output: githubIssueRead(388) },
        { id: "toolu_gmail", name: GMAIL_READ_NAME, input: {}, output: gmailMessageRead(1) },
      ],
    };
    const ws = fakeSocket();
    sendSessionHistory(ws, "sess-short", [turn]);
    expect(replayed(ws), "HISTORY_UNDER_BOUND_UNCHANGED").toEqual([turn]);
  });
});

describe("what counts as a typed output (the server knows no renderer)", () => {
  /** One message whose single output must be cut at the first pass. */
  const oneCall = (output: string): SessionHistoryMessage => ({
    role: "assistant",
    content: "",
    toolCalls: [{ id: "toolu_1", name: "anything", input: {}, output }],
  });
  const cut = (output: string) =>
    shrinkForReplication(oneCall(output), 100_000).toolCalls[0] as Call;

  const array = JSON.stringify(
    Array.from({ length: 4_000 }, (_, i) => ({ night: i, amphorae: 3 })),
  );
  const cases: Array<[string, string, "withheld" | "elided"]> = [
    ["a JSON object", JSON.stringify({ ok: true, result: { log: shellLog(200_000) } }), "withheld"],
    ["a JSON array", array, "withheld"],
    ["JSON with surrounding whitespace", `\n  ${array}\n`, "withheld"],
    ["a JSON string", JSON.stringify(shellLog(200_000)), "withheld"],
    ["text that starts like JSON but is not", `{ ${shellLog(200_000)}`, "elided"],
    ["a shell log", shellLog(200_000), "elided"],
  ];
  for (const [kind, output, expected] of cases) {
    test(`${kind} is ${expected}`, () => {
      expect(output.length, "the case is long enough to be cut").toBeGreaterThan(64 * 1024);
      const call = cut(output);
      expect(call.outputCut, `HISTORY_CUT_MARKED: ${kind}`).toBe(true);
      if (expected === "withheld")
        expect(call.output, `HISTORY_TYPED_CLASSIFIED_WITHHELD: ${kind}`).toBeUndefined();
      else {
        expect(call.output, `HISTORY_PLAIN_CLASSIFIED_ELIDED: ${kind}`).toBeString();
        expect(call.output).toContain("chars elided]");
      }
    });
  }

  test("a call the replay already cut is cut again without losing its marker", () => {
    const once = shrinkForReplication(oneCall(shellLog(200_000)), 100_000);
    const twice = shrinkForReplication(once, 2_000).toolCalls[0] as Call;
    expect(twice.outputCut, "HISTORY_RECUT_KEEPS_MARKER").toBe(true);
    const withheld = shrinkForReplication(oneCall(githubIssueRead(388)), 30_000);
    const again = shrinkForReplication(withheld, 500).toolCalls[0] as Call;
    expect(again.outputCut, "HISTORY_RECUT_WITHHELD_KEEPS_MARKER").toBe(true);
    expect(again.output).toBeUndefined();
  });
});

describe("provider-facing history stays byte-identical (#4652 D2)", () => {
  // Independent of the replay assertions above: these read only the source
  // messages, which are what a backend returned from its provider transcript.
  test("replicating a cut history leaves every source message's bytes as they were", () => {
    const source = [
      longTurn(),
      { role: "user", content: "And the raft?", toolCalls: [] } as SessionHistoryMessage,
    ];
    const before = JSON.stringify(source);
    const outputs = source[0]!.toolCalls.map((call) => call.output);

    sendSessionHistory(fakeSocket(), "sess-cellar", source);
    sendSessionHistory(fakeSocket(), "sess-cellar", source);
    shrinkForReplication(
      { type: "session_history", sessionId: "sess-cellar", messages: source },
      50_000,
    );

    expect(JSON.stringify(source), "PROVIDER_HISTORY_BYTE_IDENTICAL").toBe(before);
    for (const [i, call] of source[0]!.toolCalls.entries()) {
      expect(call, `PROVIDER_HISTORY_NO_MARKER: ${call.id}`).not.toHaveProperty("outputCut");
      expect(call.output, `PROVIDER_HISTORY_OUTPUT_KEPT: ${call.id}`).toBe(outputs[i]);
    }
  });
});
