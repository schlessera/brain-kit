/**
 * The frames the host sends for a recorded chat: each backend's own reader and
 * the real `sendSessionHistory`. It reads one JSON request on stdin and writes
 * the frames as one JSON line. It has no network and no key.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { buildSessionHistory } from "../../../ui-backend-claude/src/history.js";
import { normalizeMessages } from "../../../ui-backend-pi/src/history.js";
import { sendSessionHistory } from "../../../ui-server/src/ws/history.js";

export interface RecordedCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  output: string;
}
export interface RecordedTurn {
  turnId: string;
  prompt: string;
  /** All calls are of one step, saved before the first one runs. */
  calls: RecordedCall[];
  text?: string;
}
export interface HistoryRequest {
  backend: "claude" | "pi";
  sessionId: string;
  turns: RecordedTurn[];
  /** What the page sent to read the history. */
  resume?: Record<string, unknown>;
  compact?: boolean;
}

async function historyFrames(request: HistoryRequest): Promise<string[]> {
  const { backend, sessionId, turns, resume, compact } = request;
  const claude = backend === "claude";
  let entries: object[] = [];
  let named = "";
  const save = (role: string, content: object[]) =>
    entries.push(
      claude
        ? { type: role, uuid: `${named}-${entries.length}`, message: { content } }
        : { role, content, timestamp: 0 },
    );
  const empty = mkdtempSync(join(tmpdir(), "history-frames-"));
  try {
    const rows: SessionHistoryMessage[] = [];
    for (const { turnId, prompt, calls, text } of turns) {
      // Each turn is read on its own: a reader gives every call of one ID the same result.
      entries = [];
      named = turnId;
      save("user", [{ type: "text", text: prompt }]);
      if (claude)
        for (const { id, name, input } of calls)
          save("assistant", [{ type: "tool_use", id, name, input }]);
      else if (calls.length)
        save(
          "assistant",
          calls.map(({ id, name, input }) => ({ type: "toolCall", id, name, arguments: input })),
        );
      for (const { id, output } of calls)
        if (claude)
          save("user", [{ type: "tool_result", tool_use_id: id, content: output, is_error: false }]);
        else
          entries.push({
            role: "toolResult",
            toolCallId: id,
            content: [{ type: "text", text: output }],
            isError: false,
            timestamp: 0,
          });
      if (text) save("assistant", [{ type: "text", text }]);
      const read = claude
        ? await buildSessionHistory(sessionId, (async () => entries) as never, empty, {
            HOME: empty,
            CLAUDE_CONFIG_DIR: empty,
          })
        : normalizeMessages(entries as never);
      // The host names the turn on the last row of its reply.
      rows.push(...read.slice(0, -1), { ...read.at(-1)!, turnId });
    }
    const frames: string[] = [];
    sendSessionHistory(
      { send: (frame: string) => void frames.push(frame) } as never,
      sessionId,
      rows,
      undefined,
      undefined,
      resume?.pageId ? (resume as never) : undefined,
      null,
      { resume, compact } as never,
    );
    return frames;
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
}

if (import.meta.main)
  process.stdout.write(`${JSON.stringify(await historyFrames(await Bun.stdin.json()))}\n`);
