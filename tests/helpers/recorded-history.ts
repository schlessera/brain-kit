/**
 * A chat of several turns as each backend stores it: one transcript file, read
 * back by the backend's own history reader. No provider, network or key.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionHistoryMessage } from "@schlessera/brain-ui-sdk/protocol";
import { createHistory } from "../../packages/ui-backend-claude/src/history.js";
import { transcriptPaths } from "../../packages/ui-backend-claude/src/transcript-archive.js";
import { getPiHistory } from "../../packages/ui-backend-pi/src/history.js";

export interface RecordedCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}
/**
 * What a reply records, in order. The calls of one entry are of one step, and
 * of the step they name when Claude saves one step in several places.
 */
export type RecordedStep =
  | { calls: RecordedCall[]; step?: string }
  | { result: string; output: string; isError?: boolean }
  | { text: string };
export interface RecordedTurn {
  turnId: string;
  prompt: string;
  steps: RecordedStep[];
}
export type RecordedBackend = "claude" | "pi";

const CHAT = "0d155e05-0000-4000-8000-000000000001";
const AT = "2026-07-12T08:00:00.000Z";

function claudeLines(turns: RecordedTurn[], cwd: string): object[] {
  const lines: { uuid: string }[] = [];
  const save = (type: "user" | "assistant", content: object[], step = "") =>
    lines.push({
      type,
      uuid: `0d155e05-0000-4000-9000-${String(lines.length).padStart(12, "0")}`,
      parentUuid: lines.at(-1)?.uuid ?? null,
      sessionId: CHAT,
      isSidechain: false,
      timestamp: AT,
      cwd,
      message: { role: type, content, ...(step ? { id: step } : {}) },
    } as { uuid: string });
  for (const { turnId, prompt, steps } of turns) {
    save("user", [{ type: "text", text: prompt }]);
    for (const [i, step] of steps.entries()) {
      // Claude saves each block of a step on a line of its own.
      if ("calls" in step)
        for (const call of step.calls)
          save("assistant", [{ type: "tool_use", ...call }], `${turnId}-${step.step ?? i}`);
      else if ("text" in step)
        save("assistant", [{ type: "text", text: step.text }], `${turnId}-${i}`);
      else {
        const { result, output, isError = false } = step;
        save("user", [
          { type: "tool_result", tool_use_id: result, content: output, is_error: isError },
        ]);
      }
    }
  }
  return lines;
}

function piLines(turns: RecordedTurn[], cwd: string): object[] {
  const lines: { id: string }[] = [];
  const save = (message: object) =>
    lines.push({
      type: "message",
      id: `entry-${lines.length}`,
      parentId: lines.at(-1)?.id ?? null,
      timestamp: AT,
      message: { ...message, timestamp: 0 },
    } as { id: string });
  for (const { prompt, steps } of turns) {
    save({ role: "user", content: [{ type: "text", text: prompt }] });
    for (const step of steps)
      if ("calls" in step)
        save({
          role: "assistant",
          content: step.calls.map(({ id, name, input }) => ({
            type: "toolCall",
            id,
            name,
            arguments: input,
          })),
        });
      else if ("text" in step)
        save({ role: "assistant", content: [{ type: "text", text: step.text }] });
      else
        save({
          role: "toolResult",
          toolCallId: step.result,
          content: [{ type: "text", text: step.output }],
          isError: step.isError ?? false,
        });
  }
  return [{ type: "session", version: 3, id: CHAT, timestamp: AT, cwd }, ...lines];
}

/**
 * The chat's rows, each reply with the turn it belongs to, as the host sends
 * them on. Read one chat at a time: this sets `CLAUDE_CONFIG_DIR` while it reads.
 */
export async function readRecorded(
  backend: RecordedBackend,
  turns: RecordedTurn[],
): Promise<SessionHistoryMessage[]> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "recorded-history-")));
  const brain = join(root, "ithaca");
  mkdirSync(brain);
  const store = (dir: string, lines: object[]) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(dir, `${CHAT}.jsonl`),
      lines.map((line) => `${JSON.stringify(line)}\n`).join(""),
    );
  };
  const config = process.env.CLAUDE_CONFIG_DIR;
  try {
    let rows: SessionHistoryMessage[];
    if (backend === "pi") {
      const sessions = join(root, "pi");
      store(sessions, piLines(turns, brain));
      rows = await getPiHistory(brain, CHAT, sessions);
    } else {
      const env = { HOME: root, CLAUDE_CONFIG_DIR: join(root, "claude") };
      store(transcriptPaths(brain, env).live, claudeLines(turns, brain));
      // The SDK's own reader takes its folder from the process.
      process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
      rows = await createHistory({ brainPath: brain, env }).getHistory(CHAT);
    }
    let turn = -1;
    return rows.map((row, i) => {
      if (row.role === "user") turn++;
      // The host names the turn on the last row of its reply.
      const last = row.role === "assistant" && rows[i + 1]?.role !== "assistant";
      return last ? { ...row, turnId: turns[turn]!.turnId } : row;
    });
  } finally {
    if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = config;
    rmSync(root, { recursive: true, force: true });
  }
}
