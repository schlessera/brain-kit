import { expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BackendActivityEvent } from "@schlessera/brain-ui-sdk/server";
import { StreamAdapter, type StreamAdapterOptions } from "../src/stream-adapter.js";

/**
 * The long-chat notice's evidence (#5695): each main-thread request's
 * prompt-side size as it starts. A subagent's request is never one.
 */
type Usage = Record<string, unknown>;
const started = (usage: Usage, parent: string | null = null) =>
  ({
    type: "stream_event",
    parent_tool_use_id: parent,
    uuid: crypto.randomUUID(),
    session_id: "odysseus-ithaca",
    event: {
      type: "message_start",
      message: { id: crypto.randomUUID(), model: "claude-sonnet-4-6", usage },
    },
  }) as unknown as SDKMessage;
const usage = (input: number, read: number, created: number, split?: [number, number]): Usage => ({
  input_tokens: input,
  output_tokens: 0,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: created,
  ...(split
    ? {
        cache_creation: {
          ephemeral_5m_input_tokens: split[0],
          ephemeral_1h_input_tokens: split[1],
        },
      }
    : {}),
});

function contexts(messages: SDKMessage[], options: StreamAdapterOptions = {}) {
  const events: BackendActivityEvent[] = [];
  const adapter = new StreamAdapter((event) => void events.push(event), options);
  for (const message of messages) adapter.adapt(message);
  return events.filter((event) => event.kind === "main_request_context");
}

test("each main-thread request reports input + cache read + cache creation; subagent requests report nothing", () => {
  expect(
    contexts([
      started(usage(2_000, 0, 80_000, [0, 80_000])),
      started(usage(500, 70_000, 9_000), "toolu_agent"),
      started(usage(1_000, 82_000, 40_000, [40_000, 0])),
      started(usage(300, 400_000, 0), "toolu_agent"),
    ]),
  ).toEqual([
    { kind: "main_request_context", promptTokens: 82_000, cacheLifetimeMs: 3_600_000 },
    { kind: "main_request_context", promptTokens: 123_000, cacheLifetimeMs: 300_000 },
  ]);
});

test("the shortest lifetime written wins; none written or none said leaves the lifetime unreported", () => {
  expect(
    contexts([
      started(usage(10, 0, 30, [10, 20])),
      started(usage(10, 30, 0, [0, 0])),
      started(usage(10, 30, 0)),
    ]),
  ).toEqual([
    { kind: "main_request_context", promptTokens: 40, cacheLifetimeMs: 300_000 },
    { kind: "main_request_context", promptTokens: 40 },
    { kind: "main_request_context", promptTokens: 40 },
  ]);
});

test("a request without a valid input count is unknown, and absent cache counts are zero", () => {
  expect(
    contexts([
      started({ input_tokens: -1, cache_read_input_tokens: 5 }),
      started({ cache_read_input_tokens: 5 }),
      started({ input_tokens: 7, cache_read_input_tokens: null }),
    ]),
  ).toEqual([{ kind: "main_request_context", promptTokens: 7 }]);
});

test("autonomous and fresh-runtime turns report no context size", () => {
  const messages = [started(usage(2_000, 0, 80_000))];
  expect(contexts(messages, { autonomousUsage: true })).toEqual([]);
  expect(contexts(messages, { freshRuntimeUsage: true })).toEqual([]);
});
