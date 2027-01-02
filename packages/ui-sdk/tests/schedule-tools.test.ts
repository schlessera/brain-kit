/**
 * The schedule tools' contracts and shared handler (#916): strict inputs that
 * name no approval, actor or policy; host answers checked whole before they
 * reach a model; and one brief, written only when a session lists the tools.
 */
import { describe, expect, test } from "bun:test";
import {
  buildSystemPromptAppend,
  handleScheduleTool,
  type BackendBridge,
} from "../src/server/index.js";
import {
  SCHEDULE_TOOL_CONTRACTS,
  SCHEDULE_TOOL_NAMES,
  type ScheduledTask,
  type ScheduleToolCall,
} from "../src/tool-contracts/index.js";

const definition = {
  prompt: "Read notes/ithaca.md and report the outstanding checks.",
  when: { kind: "cron", cron: "0 7 * * 1-5" },
  scope: {
    operation: "Report outstanding Ithaca checks.",
    tools: [{ name: "brain_read", inputs: { path: "notes/ithaca.md" } }],
    targets: ["notes/ithaca.md"],
    egress: [],
    variableInputs: [],
  },
} as const;
const create = { key: "ithaca-01", definition };
const task = {
  id: "ithaca-check",
  definition: {
    ...definition,
    when: { ...definition.when, timeZone: "Europe/Athens", endAt: null },
    limits: { attemptTimeoutMs: 600_000, maxOperations: 3 },
    notifyOnSuccess: false,
  },
  creatorPrincipalId: "penelope",
  createdAt: "2026-07-12T00:00:00.000Z",
  zoneSource: "client",
  state: "active",
  executionAvailable: false,
  blockedReason: "dispatch_disabled",
  nextDueAt: "2026-07-13T04:00:00.000Z",
  lastOccurrence: null,
  compensationPending: false,
} as unknown as ScheduledTask;

/** A host that records each call it is given and answers `answer`. */
function host(answer: unknown) {
  const calls: ScheduleToolCall[] = [];
  const bridge = {
    schedules: async (call: ScheduleToolCall) => {
      calls.push(call);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  } as unknown as Pick<BackendBridge, "schedules">;
  return { calls, bridge };
}
const code = (result: { text: string }) => JSON.parse(result.text).error?.code;

describe("schedule tool inputs", () => {
  test("each tool's own input reaches the host, parsed and unextended", async () => {
    for (const [tool, input, answer] of [
      ["schedule_task", create, { ok: true, created: true, task }],
      ["list_scheduled_tasks", { state: "active" }, { ok: true, tasks: [task], nextCursor: null }],
      [
        "cancel_scheduled_task",
        { id: task.id, key: "ithaca-02" },
        { ok: true, changed: true, task, runningOccurrences: [] },
      ],
    ] as const) {
      const { calls, bridge } = host(answer);
      const result = await handleScheduleTool(tool, input, bridge);
      expect(calls, `HOST_CALL ${tool}`).toEqual([
        { tool, input },
      ] as unknown as ScheduleToolCall[]);
      expect(result, `HOST_ANSWER ${tool}`).toEqual({
        isError: false,
        text: JSON.stringify(answer),
      });
    }
  });

  test.each([
    ["an approval", { ...create, approvalId: "forged" }],
    ["an actor", { ...create, actor: { id: "penelope" } }],
    ["an execution policy", { ...create, executionPolicy: { profileId: "other" } }],
    ["a profile in the definition", { ...create, definition: { ...definition, profile: "other" } }],
    [
      "trust in the scope",
      { ...create, definition: { ...definition, scope: { ...definition.scope, trusted: true } } },
    ],
    ["a billing identity", { ...create, definition: { ...definition, billing: "other" } }],
    ["an unusable key", { ...create, key: "../ithaca" }],
    [
      "more operations than one run may use",
      {
        ...create,
        definition: { ...definition, limits: { attemptTimeoutMs: 1000, maxOperations: 4 } },
      },
    ],
  ])("%s is refused before the host is called", async (_label, input) => {
    const { calls, bridge } = host({ ok: true, created: true, task });
    const result = await handleScheduleTool("schedule_task", input, bridge);
    expect(result.isError).toBe(true);
    expect(code(result), "STRICT_INPUT").toBe("invalid_request");
    expect(calls, "HOST_NOT_CALLED").toEqual([]);
  });
});

describe("schedule tool answers", () => {
  test("a host refusal keeps its code and is a tool error", async () => {
    const refused = { ok: false, error: { code: "approval_required", message: "Not approved." } };
    expect(await handleScheduleTool("schedule_task", create, host(refused).bridge)).toEqual({
      isError: true,
      text: JSON.stringify(refused),
    });
  });

  test("no host, a failing host and an unreadable answer are visible refusals", async () => {
    expect(code(await handleScheduleTool("schedule_task", create, {}))).toBe(
      "unsupported_capability",
    );
    expect(
      code(await handleScheduleTool("schedule_task", create, host(new Error("Gone.")).bridge)),
    ).toBe("server_unavailable");
    for (const answer of [
      { ok: true },
      { ok: true, created: true, task: { ...task, rootPath: "/srv/ithaca" } },
      { ok: true, tasks: [], nextCursor: null },
    ])
      expect(
        code(await handleScheduleTool("schedule_task", create, host(answer).bridge)),
        "UNREADABLE_ANSWER",
      ).toBe("server_unavailable");
  });

  test("a long host message is cut to the contract's bound", async () => {
    const result = await handleScheduleTool(
      "list_scheduled_tasks",
      {},
      host(new Error("oar ".repeat(1000))).bridge,
    );
    expect(JSON.parse(result.text).error.message).toHaveLength(1024);
  });
});

describe("schedule guidance", () => {
  test("the append names the tools only in a session that lists them", () => {
    const visible = (name: string) => `mcp__brain-ui__${name}`;
    const listed = buildSystemPromptAppend({ scheduleTools: visible });
    for (const contract of SCHEDULE_TOOL_CONTRACTS)
      expect(listed, "SCHEDULE_BRIEF").toContain(contract.brief(visible(contract.name)));
    const without = buildSystemPromptAppend({});
    for (const name of Object.values(SCHEDULE_TOOL_NAMES))
      expect(without, "NO_SCHEDULE_BRIEF").not.toContain(name);
  });
});
