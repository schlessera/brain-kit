/**
 * #6960: the saved reply of one turn never takes the result of another that
 * used the same call ID. Each chat is one transcript file, read by its
 * backend's own reader and sent by the real `sendSessionHistory`.
 */
import { expect, test } from "bun:test";
import { parseServerMessage } from "@schlessera/brain-ui-sdk/schemas";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { ASK_DEFERRED_PAYLOAD } from "@schlessera/brain-ui-sdk/tool-contracts";
import {
  readRecorded,
  type RecordedBackend,
  type RecordedStep,
  type RecordedTurn,
} from "../../../tests/helpers/recorded-history.js";
import { sendSessionHistory } from "../src/ws/history.js";

const answer = (harbour: string) => JSON.stringify({ answers: { "Which harbour?": harbour } });
const ask = (...ids: string[]): RecordedStep => ({
  calls: ids.map((id) => ({
    id,
    name: "ask_user",
    input: {
      questions: [
        {
          question: "Which harbour?",
          header: "Harbour",
          multiSelect: false,
          options: [
            { label: "Pylos", description: "Nestor" },
            { label: "Ithaca", description: "Home" },
          ],
        },
      ],
    },
  })),
});
const got = (result: string, output: string, isError = false): RecordedStep => ({
  result,
  output,
  isError,
});
const turns = (...replies: RecordedStep[][]): RecordedTurn[] =>
  replies.map((steps, i) => ({ turnId: `turn-${i}`, prompt: `Night ${i}`, steps }));

function sent(rows: SessionHistoryMessage[], session = "ithaca") {
  const frames: string[] = [];
  sendSessionHistory({ send: (data: string) => void frames.push(data) } as never, session, rows);
  return frames.flatMap((data) => {
    const read = parseServerMessage(data);
    if (!read.ok || read.message.type !== "session_history") throw new Error("Refused frame");
    return read.message.messages;
  });
}
/** The results of each turn's calls, in order. `null` is a call that has none. */
const resultsOf = (rows: SessionHistoryMessage[]) => {
  const turnsOf: (string | null)[][] = [];
  for (const row of rows) {
    if (row.role === "user") turnsOf.push([]);
    for (const call of row.toolCalls)
      turnsOf
        .at(-1)!
        .push(call.output === undefined ? null : `${call.isError ? "error: " : ""}${call.output}`);
  }
  return turnsOf;
};

const [PYLOS, ITHACA] = [answer("Pylos"), answer("Ithaca")];
const CASES: [name: string, turns: RecordedTurn[], results: (string | null)[][]][] = [
  [
    "both turns are answered",
    turns([ask("sail"), got("sail", PYLOS)], [ask("sail"), got("sail", ITHACA)]),
    [[PYLOS], [ITHACA]],
  ],
  [
    "the earlier turn has no result",
    turns([ask("sail")], [ask("sail"), got("sail", ITHACA)]),
    [[null], [ITHACA]],
  ],
  [
    "the later turn has no result",
    turns([ask("sail"), got("sail", PYLOS)], [ask("sail")]),
    [[PYLOS], [null]],
  ],
  [
    "the middle one of three has no result",
    turns(
      [ask("sail"), got("sail", PYLOS)],
      [ask("sail"), { text: "Row on." }],
      [ask("sail"), got("sail", ITHACA)],
    ),
    [[PYLOS], [null], [ITHACA]],
  ],
  [
    "the earlier turn was dismissed and the later one failed",
    turns(
      [ask("sail"), got("sail", "Dismissed")],
      [ask("sail"), got("sail", "No wind", true)],
      [ask("sail"), got("sail", PYLOS)],
    ),
    [["Dismissed"], ["error: No wind"], [PYLOS]],
  ],
  [
    "a result is blank or deferred",
    turns(
      [ask("sail"), got("sail", "")],
      [ask("sail"), got("sail", JSON.stringify(ASK_DEFERRED_PAYLOAD))],
      [ask("sail"), got("sail", PYLOS)],
    ),
    [[""], [JSON.stringify(ASK_DEFERRED_PAYLOAD)], [PYLOS]],
  ],
  [
    "a later turn holds a result and no call",
    turns([ask("sail"), got("sail", PYLOS)], [got("sail", ITHACA), { text: "Row on." }]),
    [[PYLOS], []],
  ],
  [
    "one turn uses the ID for each of its steps",
    turns([ask("sail"), got("sail", PYLOS), ask("sail"), got("sail", ITHACA)]),
    [[PYLOS, ITHACA]],
  ],
  [
    "one step uses the ID twice",
    turns([ask("sail", "sail"), got("sail", PYLOS), got("sail", ITHACA)]),
    [[PYLOS, ITHACA]],
  ],
  // A result is of the latest step that made the call, in the order of its calls.
  [
    "an earlier step of the turn has no result",
    turns([ask("sail"), ask("sail"), got("sail", PYLOS), { text: "Row on." }]),
    [[null, PYLOS]],
  ],
  [
    "the last step of the turn has no result",
    turns([ask("sail"), got("sail", PYLOS), ask("sail")]),
    [[PYLOS, null]],
  ],
  [
    "the steps around an answered one have no result",
    turns([ask("sail"), { text: "Row on." }, ask("sail"), got("sail", PYLOS), ask("sail")]),
    [[null, PYLOS, null]],
  ],
  [
    "a step that uses the ID twice follows one with no result",
    turns([ask("sail"), ask("sail", "sail"), got("sail", PYLOS), got("sail", ITHACA)]),
    [[null, PYLOS, ITHACA]],
  ],
  [
    "two steps share one ID of several",
    turns([
      ask("mast", "sail"),
      got("mast", "Dismissed"),
      ask("sail", "oar"),
      got("oar", ITHACA),
      got("sail", PYLOS),
    ]),
    [["Dismissed", null, PYLOS, ITHACA]],
  ],
  [
    "a step with no result comes before each kind of result",
    turns(
      [ask("sail"), ask("sail"), got("sail", "")],
      [ask("sail"), ask("sail"), got("sail", "Dismissed")],
      [ask("sail"), ask("sail"), got("sail", JSON.stringify(ASK_DEFERRED_PAYLOAD))],
      [ask("sail"), ask("sail"), got("sail", "No wind", true)],
    ),
    [
      [null, ""],
      [null, "Dismissed"],
      [null, JSON.stringify(ASK_DEFERRED_PAYLOAD)],
      [null, "error: No wind"],
    ],
  ],
  [
    "two steps use the ID and the result is saved below the next prompt",
    turns([ask("sail"), ask("sail")], [got("sail", PYLOS), { text: "Row on." }]),
    [[null, PYLOS], []],
  ],
  [
    "the later of two steps is answered and a result without a call follows the next prompt",
    turns(
      [ask("sail"), ask("sail"), got("sail", PYLOS)],
      [got("sail", ITHACA), { text: "Row on." }],
    ),
    [[null, PYLOS], []],
  ],
  // A result of a chat where no ID comes back is found as before.
  [
    "the results of one step come in another order",
    turns([ask("mast", "sail"), got("sail", ITHACA), got("mast", PYLOS)]),
    [[PYLOS, ITHACA]],
  ],
  [
    "a result is saved below the next prompt",
    turns([ask("sail")], [got("sail", PYLOS), { text: "Row on." }]),
    [[PYLOS], []],
  ],
  [
    "a call has its result saved twice",
    turns([ask("sail"), got("sail", "Dismissed"), got("sail", PYLOS)]),
    [[PYLOS]],
  ],
  ["no call has the ID of a result", turns([ask("sail"), got("mast", PYLOS)]), [[null]]],
];

for (const backend of ["claude", "pi"] satisfies RecordedBackend[]) {
  for (const [name, chat, results] of CASES)
    test(`#6960 each turn keeps its own results when ${name}, ${backend}`, async () => {
      for (const when of ["first", "again"]) {
        const rows = await readRecorded(backend, chat);
        expect(resultsOf(rows), `READ, ${when}`).toEqual(results);
        expect(resultsOf(sent(rows)), `SENT, ${when}`).toEqual(results);
        for (const row of rows)
          expect(
            (row.parts ?? []).flatMap((part) => (part.kind === "tool" ? [part.toolIndex] : [])),
            "PARTS",
          ).toEqual(row.toolCalls.map((_, i) => i));
      }
    });

  test(`#6960 two chats with the same call ID keep their own results, ${backend}`, async () => {
    const pylos = await readRecorded(backend, turns([ask("sail"), got("sail", PYLOS)]));
    const ithaca = await readRecorded(backend, turns([ask("sail")]));
    expect([resultsOf(sent(pylos, "pylos")), resultsOf(sent(ithaca))]).toEqual([
      [[PYLOS]],
      [[null]],
    ]);
  });

  test(`#6960 an unanswered question in a long reply is not taken for answered when a later turn answers its ID, ${backend}`, async () => {
    const oars = Array.from({ length: 80 }, (_, i) => `oar-${i}`);
    const step = {
      calls: [
        ...oars.map((id) => ({ id, name: "Write", input: { file_path: `${id}.md` } })),
        ...(ask("sail") as { calls: never[] }).calls,
      ],
    };
    const rows = await readRecorded(
      backend,
      turns(
        [step, ...oars.map((id) => got(id, "x".repeat(30_000)))],
        [ask("sail"), got("sail", ITHACA)],
      ),
    );
    const [, long, , last] = sent(rows);
    expect(
      long!.toolCalls.map((call) => call.id),
      "NOT_KEPT_AS_ANSWERED",
    ).not.toContain("sail");
    expect(long!.content, "COUNTED").toMatch(/\n…\[1 questions among them\]$/);
    expect(
      last!.toolCalls.map((call) => call.output),
      "ITS_ANSWER",
    ).toEqual([ITHACA]);
  });
}

// Claude can save the result of one call between two others of the same step.
test("#6960 one step keeps its results in order when a result is saved between its calls, claude", async () => {
  const rows = await readRecorded(
    "claude",
    turns([
      { ...ask("sail"), step: "set-out" },
      { ...ask("mast", "sail"), step: "row" },
      got("mast", "Dismissed"),
      { ...ask("sail"), step: "row" },
      got("sail", PYLOS),
      got("sail", ITHACA),
    ]),
  );
  expect(resultsOf(sent(rows))).toEqual([[null, "Dismissed", PYLOS, ITHACA]]);
});
