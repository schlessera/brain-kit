/**
 * Sends a native computer item through the installed pi-ai provider against a
 * loopback server that speaks the Responses stream. No provider is contacted.
 */
import { stream as open } from "@earendil-works/pi-ai/api/openai-responses";
const bodies: Record<string, unknown>[] = [];
const call = {
  id: "cu_1",
  call_id: "call_1",
  type: "computer_call",
  status: "completed",
  pending_safety_checks: [{ id: "sc_1", code: "review", message: "Check this page" }],
  actions: [{ type: "click", button: "left", x: 10, y: 10 }],
};
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    bodies.push((await request.json()) as Record<string, unknown>);
    const usage = {
      input_tokens: 1200,
      output_tokens: 40,
      total_tokens: 1240,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    };
    const events = [
      { type: "response.created", response: { id: "r1" } },
      { type: "response.output_item.added", output_index: 0, item: call },
      { type: "response.output_item.done", output_index: 0, item: call },
      {
        type: "response.completed",
        response: { id: "r1", status: "completed", output: [call], usage },
      },
    ];
    return new Response(
      events
        .map(
          (e, i) => `event: ${e.type}\ndata: ${JSON.stringify({ ...e, sequence_number: i })}\n\n`,
        )
        .join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});
const model = {
  id: "fixture-model",
  name: "Fixture",
  api: "openai-responses",
  provider: "openai",
  baseUrl: `http://127.0.0.1:${server.port}/v1`,
  reasoning: false,
  input: ["text", "image"],
  cost: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 1000,
};
const stream = open(
  model as never,
  {
    messages: [{ role: "user", content: "Open the harbour board", timestamp: 0 }],
    tools: [
      { name: "browse", description: "Browse", parameters: { type: "object", properties: {} } },
    ],
  } as never,
  {
    apiKey: "fixture-key",
    onPayload: (payload: { tools?: unknown[] }) => ({
      ...payload,
      tools: [...(payload.tools ?? []), { type: "computer" }],
    }),
  } as never,
);
const events: string[] = [];
for await (const event of stream) events.push(event.type);
const result = await stream.result();
console.log(
  JSON.stringify({
    toolsSent: (bodies[0]?.tools as { type: string }[] | undefined)?.map((t) => t.type),
    events,
    content: result.content,
    stopReason: result.stopReason,
    error: result.errorMessage,
    usage: result.usage.input,
  }),
);
void server.stop(true);
process.exit(0);
