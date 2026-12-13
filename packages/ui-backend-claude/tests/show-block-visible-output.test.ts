/**
 * #6030: a turn that writes its answer and then ends on `show_block` gets no
 * "no visible output" continuation from the installed runtime, so the owner
 * reads the answer once (`withShowBlockTerminal`).
 *
 * Real CLI and SDK, production turn options and worker, a scripted loopback
 * model, offline (`captureOffline`). Turn 0 of each scenario: text, then one
 * last tool call, then a closing response with nothing visible; turn 1
 * resumes the session.
 */
import { beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  captureOffline,
  history,
  identical,
  main,
  messages,
  providerTools,
  system,
  type Exchange,
  type HistoryCapture,
} from "../../../tests/helpers/provider-history.js";
import { MEASURED_RUNTIME } from "../src/measured-runtime.js";
import {
  SHOW_BLOCK_TOOL_NAME,
  TERMINAL_MCP_TOOLS_ENV,
  withShowBlockTerminal,
} from "../src/show-block-tool.js";

/** The runtime's own continuation prompt, as it sends it. */
const CONTINUATION =
  "[Your previous response had no visible output. Please continue and produce a user-visible response.]";
const SUMMARY = "Odysseus reached Ithaca at dawn; Penelope's loom is finished.";
const AFTERWORD = "Telemachus keeps the watch.";
/** The closing response: none at all, one empty text block, thinking alone. */
const ENDINGS = ["block", "blank", "thinking"];

interface VisibleOutputCapture extends HistoryCapture {
  text: string[];
  results: { tool_use_id: string; is_error?: boolean }[];
  version?: string;
  terminalTools?: string;
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;
const turn = (capture: VisibleOutputCapture, index: number): Exchange[] =>
  main(capture).filter((exchange) => exchange.turn === index);

/**
 * `after` sends `before`'s system prompt and tools, and repeats every message
 * of `before` byte for byte up to and including the last call's result block;
 * only content after that block may differ (the runtime appends the resumed
 * prompt to the result's message, as it appends its continuation prompt today).
 */
function keepsThroughResult(before: Exchange, after: Exchange, label: string): void {
  const sent = messages(before),
    next = messages(after);
  const at = sent.findIndex(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((part: any) => part.tool_use_id === "toolu_ithaca_last"),
  );
  expect(at, `${label}: the result is in the earlier request`).toBeGreaterThan(0);
  identical(system(before), system(after), `${label}: system`);
  providerTools(before, after, `${label}: tools`);
  identical(sent.slice(0, at), next.slice(0, at), `${label}: messages before the result`);
  identical(
    { ...sent[at], content: undefined },
    { ...next[at], content: undefined },
    `${label}: the result message's other fields`,
  );
  identical(
    sent[at].content,
    next[at].content.slice(0, sent[at].content.length),
    `${label}: the result's message`,
  );
}

let captures: Record<string, VisibleOutputCapture>;
beforeAll(async () => {
  captures = (await captureOffline(
    join(import.meta.dir, "fixtures/show-block-visible-output-probe.ts"),
    { isolateManagedSettings: true },
  )) as unknown as Record<string, VisibleOutputCapture>;
}, 180_000);

test("the installed runtime is the one this finding was measured on", () => {
  for (const [name, capture] of Object.entries(captures))
    expect(capture.version, `MEASURED_RUNTIME_${name}`).toBe(MEASURED_RUNTIME.claudeCode);
});

for (const scenario of ENDINGS)
  test(`a turn ending on show_block (${scenario}) is not asked to continue and shows its answer once`, () => {
    const capture = captures[scenario]!;
    // The block was drawn: the runtime exempts only a successful call.
    expect(capture.results, `SHOW_BLOCK_RESULT_SUCCEEDED_${scenario}`).toEqual([
      { tool_use_id: "toolu_ithaca_last" },
    ]);
    for (const exchange of main(capture))
      expect(exchange.raw, `NO_CONTINUATION_PROMPT_${scenario}`).not.toContain(CONTINUATION);
    expect(turn(capture, 0).length, `NO_CONTINUATION_REQUEST_${scenario}`).toBe(2);
    expect(occurrences(capture.text[0]!, SUMMARY), `ANSWER_SHOWN_ONCE_${scenario}`).toBe(1);
    expect(capture.text[1], `RESUMED_TURN_ANSWERS_${scenario}`).toBe(AFTERWORD);
    expect(capture.terminalTools, `SHOW_BLOCK_NAMED_TERMINAL_${scenario}`).toBe(
      SHOW_BLOCK_TOOL_NAME,
    );
  });

// The controls: the same turn ending on an ordinary tool, or on a refused
// `show_block` call that drew nothing, is still asked to continue, and the
// answer is written twice. They prove the harness sees the runtime's prompt,
// and that only a drawn block counts as visible output.
for (const scenario of ["read", "refused"])
  test(`a turn ending on ${scenario === "read" ? "Read" : "a refused show_block"} is still asked to continue`, () => {
    const capture = captures[scenario]!;
    expect(capture.results[0]?.is_error === true, `CONTROL_RESULT_${scenario}`).toBe(
      scenario === "refused",
    );
    const requests = turn(capture, 0);
    expect(requests.length, `CONTROL_CONTINUATION_REQUEST_${scenario}`).toBe(3);
    expect(requests[2]!.raw, `CONTROL_CONTINUATION_PROMPT_${scenario}`).toContain(CONTINUATION);
    expect(occurrences(capture.text[0]!, SUMMARY), `CONTROL_ANSWER_WRITTEN_TWICE_${scenario}`).toBe(
      2,
    );
  });

// Provider history (docs/decisions/provider-history.md). The block's round
// trip appends to the whole earlier request. A closing response with nothing
// visible is not replayed, so the runtime adds the resumed prompt to the
// result's message: the resumed request keeps every byte through the result,
// and changes the conversation exactly where the runtime's own continuation
// request changes it on the control. No empty assistant message is replayed.
test("provider history keeps everything through the block's result into the resumed turn", () => {
  for (const scenario of ENDINGS) {
    const [call, end] = turn(captures[scenario]!, 0);
    const [resumed] = turn(captures[scenario]!, 1);
    history(call!, end!);
    keepsThroughResult(end!, resumed!, `RESUMED_KEEPS_THROUGH_RESULT_${scenario}`);
    for (const message of messages(resumed!))
      if (message.role === "assistant")
        expect(
          Array.isArray(message.content) &&
            message.content.some(
              (part: any) => part.type !== "text" || part.text.trim().length > 0,
            ),
          `NO_EMPTY_ASSISTANT_REPLAYED_${scenario}`,
        ).toBe(true);
  }
  const [, end, again] = turn(captures.read!, 0);
  keepsThroughResult(end!, again!, "CONTROL_CONTINUATION_KEEPS_THROUGH_RESULT");
});

test("show_block joins the terminal tools a turn's environment already names", () => {
  const env: Record<string, string | undefined> = {
    [TERMINAL_MCP_TOOLS_ENV]: "mcp__ithaca__loom, mcp__ithaca__watch",
  };
  withShowBlockTerminal(env);
  expect(env[TERMINAL_MCP_TOOLS_ENV], "TERMINAL_TOOLS_KEPT").toBe(
    `mcp__ithaca__loom,mcp__ithaca__watch,${SHOW_BLOCK_TOOL_NAME}`,
  );
  withShowBlockTerminal(env);
  expect(env[TERMINAL_MCP_TOOLS_ENV], "TERMINAL_TOOLS_ONCE").toBe(
    `mcp__ithaca__loom,mcp__ithaca__watch,${SHOW_BLOCK_TOOL_NAME}`,
  );
  const fresh: Record<string, string | undefined> = {};
  withShowBlockTerminal(fresh);
  expect(fresh[TERMINAL_MCP_TOOLS_ENV], "TERMINAL_TOOLS_FRESH").toBe(SHOW_BLOCK_TOOL_NAME);
});
