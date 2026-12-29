/** Tool calls as a runtime's transcript stores them, and as the recorder stores them beside it. */
import type { Database } from "bun:sqlite";
import { createActivityStore } from "../../src/activity/store.js";
import {
  ActivityRows,
  claudeLine,
  lines,
  piHeader,
  piMessage,
  toolResult,
  toolUse,
} from "./evidence-fixture.js";

export type Runtime = "claude" | "pi";
export interface Call {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly output: string;
}
export interface Spelling {
  /** Another spelling of the same stored JSON, and of an input's own inside Activity's. */
  readonly spell?: ((json: string) => string) | undefined;
  readonly input?: ((json: string) => string) | undefined;
}
const asIs = (json: string) => json;

/** The calls as tool spans of the run `recordRoot` wrote. */
export function recordCalls(
  db: Database,
  calls: readonly Call[],
  { spell = asIs, input: spellInput = asIs }: Spelling = {},
): void {
  const store = createActivityStore(db),
    rows = new ActivityRows(db);
  calls.forEach(({ name, input, output }, index) => {
    const id = `span-${index}`;
    rows.span({
      span_id: id,
      run_id: "run-1",
      parent_span_id: "run-1-root",
      name: `execute_tool ${name}`,
      started_at: Date.parse("2026-07-12T08:01:00Z") + index,
      outcome: "error",
      outcome_reason: output,
    });
    store.appendEvent(id, "tool_input", spellInput(JSON.stringify(input)), undefined, 4096);
    store.appendEvent(id, "tool_output", output, undefined, 4096);
    const stored = db
      .query("SELECT payload FROM activity_events WHERE span_id = ? AND event_type = 'tool_input'")
      .get(id) as { payload: string };
    db.query(
      "UPDATE activity_events SET payload = ? WHERE span_id = ? AND event_type = 'tool_input'",
    ).run(spell(stored.payload), id);
  });
}

export function transcriptOf(
  runtime: Runtime,
  calls: readonly Call[],
  spell: (json: string) => string = asIs,
): string {
  const entries =
    runtime === "claude"
      ? calls.flatMap(({ name, input, output }, index) => [
          claudeLine("assistant", `a${index}`, null, index, [toolUse(`c${index}`, name, input)]),
          claudeLine("user", `u${index}`, `a${index}`, index, [toolResult(`c${index}`, output)]),
        ])
      : [
          piHeader(),
          ...calls.flatMap(({ name, input, output }, index) => [
            piMessage(`a${index}`, null, index, {
              role: "assistant",
              content: [{ type: "toolCall", id: `c${index}`, name, arguments: input }],
            }),
            piMessage(`u${index}`, `a${index}`, index, {
              role: "toolResult",
              toolCallId: `c${index}`,
              toolName: name,
              isError: false,
              content: [{ type: "text", text: output }],
            }),
          ]),
        ];
  return spell(lines(entries));
}

/** What became of each call's output: in the transcript, in the span's reason and in its event. */
export function outcomes({ records }: { records: readonly Record<string, any>[] }): string[][] {
  const mark = (value: unknown) => (value as { excluded?: string } | undefined)?.excluded ?? "kept";
  const transcript = records.filter(({ type }) => type === "tool_result");
  const spans = records.filter(({ kind }) => kind === "tool");
  const events = records.filter(({ dir }) => dir === "output");
  return transcript.map(({ content }, index) =>
    [content, spans[index]!.outcomeReason, events[index]!.payload].map(mark),
  );
}
