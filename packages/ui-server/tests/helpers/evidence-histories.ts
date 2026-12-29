/**
 * One written conversation per runtime, with everything the export must carry
 * or withhold (#2776): tools over several turns, a failed call, a session
 * resumed the next morning, thinking, an attachment, credentials and settings.
 * `SECRETS` are the values that may appear nowhere outside the source.
 */
import {
  claudeLine,
  EVIDENCE_SESSION,
  at,
  piEntry,
  piHeader,
  piMessage,
  toolResult,
  toolUse,
  type ActivityRows,
} from "./evidence-fixture.js";

export const SECRETS = [
  "olive-tree-bed",
  "HARBOUR_TOKEN",
  "wooden-horse-plan",
  "never-tell-penelope",
  "bypassPermissions",
  "bmV2ZXItc2hvdy10aGlz",
  "/srv/ithaca",
  "telemachus@ithaca.example",
];

export function claudeHistory(): unknown[] {
  return [
    { type: "permission-mode", permissionMode: "bypassPermissions", sessionId: EVIDENCE_SESSION },
    claudeLine("user", "u1", null, 0, "Which ships can sail for Pylos today?"),
    claudeLine("assistant", "a1", "u1", 1, [
      { type: "thinking", thinking: "wooden-horse-plan", signature: "never-tell-penelope" },
      { type: "text", text: "I'll check the harbour board." },
      toolUse("call-board", "Read", { file_path: "ships/harbour-board.md" }),
      toolUse("call-env", "Read", { file_path: "ships/.env" }),
    ]),
    claudeLine("user", "u2", "a1", 2, [
      toolResult("call-board", "| ship | crew |\n| --- | --- |\n| Swift 🛶 | 20 |"),
      toolResult("call-env", "HARBOUR_TOKEN=olive-tree-bed"),
    ]),
    claudeLine("assistant", "a2", "u2", 3, [
      { type: "redacted_thinking", data: "wooden-horse-plan" },
      toolUse("call-post", "Bash", { command: "ls crews", token: "olive-tree-bed" }),
    ]),
    claudeLine("user", "u3", "a2", 4, [
      toolResult("call-post", [{ type: "text", text: "crews: No such directory" }], true),
      { type: "image", source: { type: "base64", data: "bmV2ZXItc2hvdy10aGlz" } },
    ]),
    claudeLine("assistant", "a3", "u3", 5, [{ type: "text", text: 'Only "Swift" is ready.' }]),
    { type: "system", subtype: "compact_boundary", uuid: "s1", parentUuid: "a3", timestamp: at(6) },
    claudeLine("user", "u4", "s1", 6, "Telemachus asked which ships can sail.", {
      isCompactSummary: true,
    }),
    // The session is resumed the next morning.
    claudeLine("user", "u5", "u4", 1440, "And tomorrow?"),
    claudeLine(
      "assistant",
      "a4",
      "u5",
      1441,
      [{ type: "text", text: "The service is overloaded." }],
      { isApiErrorMessage: true, error: "overloaded" },
    ),
    claudeLine("user", "u6", "a4", 1442, [toolResult("call-gone", "a result with no call")]),
    claudeLine("assistant", "a5", "u6", 1443, [{ type: "text", text: "Both ships." }], {
      isSidechain: true,
    }),
  ];
}

export function piHistory(cwd?: string): unknown[] {
  const assistant = (content: unknown[], extra: Record<string, unknown> = {}) => ({
    role: "assistant",
    content,
    api: "ithaca-messages",
    provider: "ithaca",
    model: "mentor-1",
    stopReason: "toolUse",
    usage: { input: 90, output: 9 },
    ...extra,
  });
  return [
    piHeader(cwd),
    piEntry("model_change", "e1", null, 0, { provider: "ithaca", modelId: "mentor-1" }),
    piEntry("thinking_level_change", "e2", "e1", 0, { thinkingLevel: "high" }),
    piEntry("session_info", "e3", "e2", 0, { name: "telemachus@ithaca.example" }),
    piMessage("e4", "e3", 0, { role: "user", content: "Which ships can sail?" }),
    piMessage(
      "e5",
      "e4",
      1,
      assistant([
        { type: "thinking", thinking: "wooden-horse-plan" },
        { type: "text", text: "Checking." },
        { type: "toolCall", id: "pi-1", name: "read_file", arguments: { path: "ships/board.md" } },
        {
          type: "toolCall",
          id: "pi-2",
          name: "read_file",
          arguments: { path: "keys/harbour.pem" },
        },
      ]),
    ),
    piMessage("e6", "e5", 2, {
      role: "toolResult",
      toolCallId: "pi-1",
      toolName: "read_file",
      isError: false,
      content: [{ type: "text", text: "Swift, crew 20" }],
    }),
    piMessage("e7", "e6", 2, {
      role: "toolResult",
      toolCallId: "pi-2",
      toolName: "read_file",
      isError: true,
      content: [{ type: "text", text: "HARBOUR_TOKEN" }],
    }),
    // An answer that was abandoned: its branch stays in the file.
    piMessage("e8", "e7", 3, assistant([{ type: "text", text: "None." }], { stopReason: "stop" })),
    piEntry("branch_summary", "e9", "e7", 4, { fromId: "e8", summary: "Answered too early." }),
    piMessage("e10", "e9", 5, {
      role: "user",
      content: [
        { type: "text", text: "Look again." },
        { type: "image", data: "bmV2ZXItc2hvdy10aGlz", mimeType: "image/png" },
      ],
    }),
    piMessage(
      "e11",
      "e10",
      1441,
      assistant([], { stopReason: "error", errorMessage: "overloaded" }),
    ),
    piMessage("e12", "e11", 1442, {
      role: "bashExecution",
      command: "ls crews",
      output: "swift.md",
      exitCode: 0,
      cancelled: false,
      truncated: false,
    }),
    piEntry("compaction", "e13", "e12", 1443, { summary: "Swift can sail.", tokensBefore: 900 }),
    piEntry("custom", "e14", "e13", 1444, { customType: "note", data: "never-tell-penelope" }),
  ];
}

/** The same turns as Activity saw them, with one older run whose detail was pruned. */
export function recordActivity(host: ActivityRows): void {
  const minute = (value: number) => Date.parse(at(value));
  host.root("run-1", {
    started_at: minute(0),
    ended_at: minute(5),
    outcome: "success",
    model: "claude-fable-5",
    input_tokens: 240,
    cost_usd: 0.0125,
    attrs: JSON.stringify({ principalId: "telemachus@ithaca.example", queue: { depth: 0 } }),
    principal_id: "telemachus@ithaca.example",
  });
  const tool = (id: string, name: string, at: number, extra: Record<string, unknown> = {}) =>
    host.span({
      span_id: id,
      run_id: "run-1",
      parent_span_id: "run-1-root",
      session_id: EVIDENCE_SESSION,
      name: `execute_tool ${name}`,
      started_at: minute(at),
      outcome: "success",
      ...extra,
    });
  const io = (id: string, input: unknown, output: string, truncated = false) => {
    host.event({
      span_id: id,
      event_index: 0,
      event_type: "tool_input",
      payload: JSON.stringify({ v: JSON.stringify(input) }),
    });
    host.event({
      span_id: id,
      event_index: 1,
      payload: JSON.stringify({ v: output, ...(truncated ? { truncated } : {}) }),
    });
  };
  tool("span-board", "Read", 1);
  io("span-board", { file_path: "ships/harbour-board.md" }, "| ship | crew |", true);
  tool("span-env", "Read", 1.5, { outcome: "error", outcome_reason: "HARBOUR_TOKEN is unset" });
  io("span-env", { file_path: "ships/.env" }, "HARBOUR_TOKEN=olive-tree-bed");
  tool("span-post", "Bash", 3);
  io("span-post", { command: "ls crews", token: "olive-tree-bed" }, "crews: No such directory");
  host.insert("activity_run_rollups", {
    run_id: "run-0",
    session_id: EVIDENCE_SESSION,
    origin: "session",
    name: "invoke_agent",
    started_at: minute(-1440),
    ended_at: minute(-1438),
    outcome: "success",
    span_count: 4,
    detail_pruned: 1,
    principal_id: "telemachus@ithaca.example",
  });
  // Another session's work never appears.
  host.root("run-other", { session_id: "22222222-2222-4222-8222-222222222222" });
}
