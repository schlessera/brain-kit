import { watchdogMs } from "../../../../scripts/test-deadlines.js";
/**
 * A deferred question on a native Pi worker (#5691), inside the caller's
 * offline namespace, against a scripted Responses model on loopback.
 *
 * - `clean`: the model asks, the ask defers, the model ends its turn with
 *   text; the session is resumed with the answer message.
 * - `backstop`: the model asks beside a sibling `show_block` call, the ask
 *   defers, and the model asks again anyway.
 * - `followUp`: a message is sent while the model is still choosing to ask.
 *   pi delivers a follow-up once the model would stop, so it arrives after
 *   the model's reply to the deferred result, and the model answers that
 *   message with a tool (#6498).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPiBackend } from "../../src/backend.js";
import { prepareFixtureWorkerSandbox } from "../../../host-runtime/tests/helpers/worker-startup-view-fixture.js";
import { startFixtureTurn } from "../../../../tests/fixtures/worker-input-fixture.js";
import { fixtureBrain } from "../../../../tests/fixtures/provider-history-brain.js";
import type { Captures, HistoryCapture } from "../../../../tests/helpers/provider-history.js";
import type { AskOptions } from "@schlessera/brain-ui-sdk/server";
import type { ServerMessage } from "@schlessera/brain-ui-sdk/protocol";

const scratch = process.argv[2]!;
const QUESTION = {
  questions: [
    {
      question: "Which harbour first?",
      header: "Harbour",
      multiSelect: false,
      options: [
        { label: "Ithaca", description: "Home" },
        { label: "Pylos", description: "Nestor’s court" },
      ],
    },
  ],
};
const SIBLING = { block: { kind: "suggestions", items: [{ label: "Who keeps the watch?" }] } };
/** The message the owner sends before the model asks. */
const STEER = "Also count the oars before we sail.";
const ANSWER =
  'Answer to your earlier question (call_ask_1, ask_user):\n{"answers":{"q1":"Ithaca"}}';

type Step = Array<{ id: string; name: string; input: unknown }> | string;
let queue: Step[] = [];
let capture: HistoryCapture;
let turnIndex = 0;
let sequence = 0;
/** Runs before the reply to each main request, by its index in the scenario. */
let beforeReply: ((index: number) => Promise<void>) | undefined;
let scenarioRequests = 0;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path !== "/v1/responses") throw new Error(`Unexpected Pi endpoint: ${path}`);
    const raw = await request.text();
    await beforeReply?.(scenarioRequests++);
    const step = queue.shift() ?? "done";
    sequence++;
    const id = `msg_odysseus_${sequence}`;
    const output =
      typeof step === "string"
        ? [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: step, annotations: [] }],
              status: "completed",
              id,
            },
          ]
        : step.map((call, index) => ({
            type: "function_call",
            id: `fc_odysseus_${sequence}_${index}`,
            call_id: call.id,
            name: call.name,
            status: "completed",
            arguments: JSON.stringify(call.input),
          }));
    capture.exchanges.push({
      turn: turnIndex,
      path,
      raw,
      main: true,
      answer: output.length === 1 ? output[0]! : { output },
    });
    const response = {
      id: `resp_odysseus_${sequence}`,
      object: "response",
      status: "completed",
      model: "gpt-4o-mini",
      output,
      usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } },
    };
    const events: unknown[] = [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    ];
    output.forEach((item, index) => {
      if (item.type === "function_call") {
        events.push(
          { type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } },
          {
            type: "response.function_call_arguments.delta",
            item_id: item.id,
            output_index: index,
            delta: (item as { arguments: string }).arguments,
          },
        );
      } else {
        events.push(
          { type: "response.output_item.added", output_index: index, item: { ...item, content: [] } },
          {
            type: "response.content_part.added",
            item_id: id,
            output_index: index,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: id,
            output_index: index,
            content_index: 0,
            delta: step as string,
          },
        );
      }
      events.push({ type: "response.output_item.done", output_index: index, item });
    });
    events.push({ type: "response.completed", response });
    return new Response(
      events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});
mkdirSync(process.env.PI_CODING_AGENT_DIR!, { recursive: true });
writeFileSync(
  join(process.env.PI_CODING_AGENT_DIR!, "models.json"),
  JSON.stringify({
    providers: { openai: { baseUrl: `${server.url.origin}/v1`, apiKey: "offline-odysseus" } },
  }),
);

const captures: Captures = {};
const outcomes: Record<string, unknown> = {};

async function scenario(name: "clean" | "backstop" | "followUp") {
  capture = captures[name] = { sessions: [], exchanges: [], appends: [] };
  scenarioRequests = 0;
  beforeReply = undefined;
  const brain = fixtureBrain(scratch, `ask-${name}`);
  const backend = createPiBackend({
    brainPath: brain,
    sessionDir: join(scratch, `sessions-${name}`),
    loadExtensions: false,
    profiles: [
      { id: "fixture", label: "Fixture", vendor: "openai", model: "gpt-4o-mini", thinkingLevel: "off" },
    ],
    confirmBashPatterns: [],
  });
  queue =
    name === "clean"
      ? [[{ id: "call_ask_1", name: "ask_user", input: QUESTION }], "I will wait for your answer."]
      : name === "followUp"
        ? [
            [{ id: "call_ask_1", name: "ask_user", input: QUESTION }],
            "I will wait for your answer.",
            [{ id: "call_reply_1", name: "show_block", input: SIBLING }],
            "Twelve oars, and I will still wait for your answer.",
          ]
        : [
          [
            { id: "call_ask_1", name: "ask_user", input: QUESTION },
            { id: "call_sibling_1", name: "show_block", input: SIBLING },
          ],
            [{ id: "call_ask_2", name: "ask_user", input: QUESTION }],
            "never sent",
          ];
  const asks: Array<{ requestId: string; options: AskOptions | undefined }> = [];
  const results: unknown[] = [];
  const turnRequests: number[] = [];
  let sessionId: string | undefined;
  /** The running turn's session, from its `session_info`. */
  let live: string | undefined;
  if (name === "followUp")
    beforeReply = async (index) => {
      // The model is still writing the step that asks: the message is sent now.
      if (index === 0) await backend.followUp!({ sessionId: live!, prompt: STEER });
    };
  const prompts = name === "clean" ? ["Ask me where to sail.", ANSWER] : ["Ask me where to sail."];
  for (turnIndex = 0; turnIndex < prompts.length; turnIndex++) {
    if (turnIndex === 1) queue = ["Ithaca it is."];
    const before = capture.exchanges.length;
    const controller = new AbortController();
    const frames: ServerMessage[] = [];
    const timer = setTimeout(() => controller.abort(), watchdogMs(30_000));
    try {
      await startFixtureTurn(backend, brain, {
        prompt: prompts[turnIndex]!,
        profileId: "fixture",
        sessionId,
        signal: controller.signal,
        turnId: `odysseus-ask-${name}-${turnIndex}`,
        workerSandbox: prepareFixtureWorkerSandbox(brain, { profile: "strict", areas: [] }),
        client: { formFactor: "tablet", viewportWidth: 800, camera: true },
        turnBudgetMs: 60_000,
        bridge: {
          emit(frame) {
            frames.push(frame);
            if (frame.type === "session_info") live = frame.sessionId;
          },
          async requestPermission() {
            return { behavior: "allow" as const };
          },
          async askUser(requestId, _questions, options) {
            asks.push({ requestId, options });
            return { deferred: true as const };
          },
        },
      });
    } finally {
      clearTimeout(timer);
    }
    const result = frames.findLast((f) => f.type === "result") as
      | Extract<ServerMessage, { type: "result" }>
      | undefined;
    results.push(result && { outcome: result.outcome, isError: result.isError });
    if (result?.sessionId) {
      sessionId = result.sessionId;
      capture.sessions.push(sessionId);
    }
    turnRequests.push(capture.exchanges.length - before);
  }
  outcomes[name] = { asks, results, turnRequests };
}

try {
  for (const name of ["clean", "backstop", "followUp"] as const) {
    try {
      await scenario(name);
    } catch (error) {
      outcomes[name] = { error: String((error as Error)?.stack ?? error) };
    }
  }
  writeFileSync(join(scratch, "requests.json"), JSON.stringify({ ...captures, outcomes }));
} finally {
  server.stop(true);
}
