/** Native control, always fake: no provider transport delegates to real fetch. */
import { appendFileSync, existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { plugin } from "bun";
import { createHash } from "node:crypto";

// The host and worker each create their own fictional credential and transport.
const inWorker = process.env.BRAIN_MEASURE_PI_WORKER_OFFLINE === "1";
if (process.env.BRAIN_MEASURE_PI_OFFLINE_MUTATION === "preterminal-cancel")
  plugin({
    name: "offline-preterminal-consumer-cancel",
    setup(build) {
      build.onLoad({ filter: /\/pi-ai\/dist\/api\/openai-codex-responses\.js$/ }, ({ path }) => {
        const source = readFileSync(path, "utf8"),
          anchor = "        yield event;\n    }\n}\nfunction normalizeCodexStatus";
        if (source.split(anchor).length !== 2)
          throw new Error("Offline terminal consumer anchor drift.");
        return {
          contents: source.replace(
            anchor,
            '        if(event.type==="response.created")return;\n' + anchor,
          ),
          loader: "js",
        };
      });
    },
  });
const { decodePiRequest } = await import("./pi-schema-capture.ts");
const { nativeCredential, replaceExactly, measurementForm } =
  await import("./pi-schema-measurement.ts");
const accountId = "fictional-odysseus-account";
const payload = {
  exp: Math.floor(Date.now() / 1000) + 3600,
  "https://api.openai.com/auth": { chatgpt_account_id: accountId },
};
process.env.BRAIN_MEASURE_CODEX_ACCESS_TOKEN = `offline.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.fictional`;
process.env.BRAIN_MEASURE_CODEX_ACCOUNT_ID = accountId;
process.env.BRAIN_MEASURE_CODEX_MODEL = "gpt-6.1-sol"; // fictional credential, exact ruled model identity only
for (const key of [
  "OPENAI_API_KEY",
  "OPENAI_CODEX_API_KEY",
  "CODEX_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "TYPESAFE_API_KEY",
])
  delete process.env[key];
// The host inference relay resolves the turn's credential from pi's auth store
// before the worker launches (#4031). Provision the same fictional identity
// into the fresh fixture agent directory, never over an existing store.
if (!inWorker) {
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  if (!agentDir || existsSync(join(agentDir, "auth.json")))
    throw new Error("Offline host fixture credential needs a fresh PI_CODING_AGENT_DIR.");
  writeFileSync(
    join(agentDir, "auth.json"),
    JSON.stringify({ "openai-codex": nativeCredential() }),
    { mode: 0o600, flag: "wx" },
  );
}
const original = globalThis.fetch.bind(globalThis);
let sequence = 0;
const offlineFetch = (async (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => {
  const url = new URL(
    typeof input === "string" || input instanceof URL ? String(input) : input.url,
  );
  if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return original(input, init);
  if (url.origin !== "https://chatgpt.com" || url.pathname !== "/backend-api/codex/responses")
    throw new Error("Offline sentinel denies unexpected egress.");
  const decoded = decodePiRequest(init?.body, new Headers(init?.headers));
  const sent = decoded.body;
  sequence++;
  const mode = process.env.BRAIN_MEASURE_PI_OFFLINE_MUTATION;
  if ((mode === "late-eof" || mode === "late-eof-final") && sequence > 1) {
    const prior = JSON.parse(
      readFileSync(`${process.env.BRAIN_MEASURE_PI_RECEIPTS}/physical-requests.json`, "utf8"),
    )[0];
    if (
      !prior.eof ||
      !prior.streamLifecycle?.some((event: any) => event.event === "natural-upstream-eof")
    )
      throw new Error("Actual next provider request preceded prior natural upstream EOF.");
  }

  const block = {
    block: {
      kind: "comparison",
      columns: [{ label: "Journal entries" }, { label: "Topic notes" }],
      rows: [{ label: "Use", cells: ["Dated voyage events", "Distilled themes"] }],
    },
  };
  const blockSequence = mode === "fixture-tools" ? 3 : mode === "tool-guard" ? 2 : 1;
  let item: any =
    sequence === blockSequence
      ? {
          id: "fc_odysseus",
          type: "function_call",
          call_id: "call_odysseus",
          name: "show_block",
          arguments: JSON.stringify(block),
        }
      : {
          id: "msg_odysseus",
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [
            {
              type: "output_text",
              text: "Odysseus keeps dated events and distilled themes distinct. ⚓",
              annotations: [],
            },
          ],
        };
  if (mode === "fixture-tools" && sequence < 3)
    item = {
      id: `fc_fixture_${sequence}`,
      type: "function_call",
      call_id: `call_fixture_${sequence}`,
      name: sequence === 1 ? "brain_list" : "brain_read",
      arguments: JSON.stringify(sequence === 1 ? { limit: 3 } : { path: "me/identity.md" }),
    };
  if (mode === "tool-guard" && sequence === 1)
    item = {
      id: "fc_denied",
      type: "function_call",
      call_id: "call_denied",
      name: "bash",
      arguments: JSON.stringify({ command: "printf unsafe > forbidden-write.txt" }),
    };
  if (
    mode === "fixture-tools" &&
    sequence > 1 &&
    !sent.input.some(
      (row: any) =>
        row.type === "function_call_output" &&
        typeof row.output === "string" &&
        row.output.length > 10,
    )
  )
    throw new Error("Actual fixture tool produced no populated output.");
  const response = {
    id: `resp_odysseus_${sequence}`,
    object: "response",
    created_at: 0,
    model: sent.model,
    status: "completed",
    output: [item],
    usage: {
      input_tokens: 120,
      output_tokens: 24,
      total_tokens: 144,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  };
  const events = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: item.type === "function_call" ? { ...item, arguments: "" } : { ...item, content: [] },
    },
    ...(item.type === "function_call"
      ? [
          {
            type: "response.function_call_arguments.delta",
            output_index: 0,
            item_id: item.id,
            delta: item.arguments,
          },
          {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: item.id,
            arguments: item.arguments,
          },
        ]
      : [
          {
            type: "response.content_part.added",
            output_index: 0,
            item_id: item.id,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          },
          {
            type: "response.output_text.delta",
            output_index: 0,
            item_id: item.id,
            content_index: 0,
            delta: "Odysseus keeps dated events and distilled themes distinct. ⚓",
          },
        ]),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ];
  if (mode === "model") (events.at(-1)!.response as typeof response).model = "unapproved-model";
  if (mode === "eof") events.pop();
  if (mode === "usage") delete (events.at(-1)!.response as any).usage;
  if (mode === "invalid-block" && sequence === 1) {
    (item as any).arguments = JSON.stringify({ block: { kind: "comparison" } });
    for (const event of events)
      if ("arguments" in event) (event as any).arguments = (item as any).arguments;
      else if ("delta" in event) (event as any).delta = (item as any).arguments;
  }
  const wire = events
    .map((event) => `data: ${JSON.stringify(event)}\n\n`)
    .join("")
    .trimEnd();
  const headers: Record<string, string> = { "content-type": "text/event-stream" };
  if (mode === "media-type-absent") delete headers["content-type"];
  if (mode === "media-type-octet" || mode === "binary-error")
    headers["content-type"] = "application/octet-stream";
  if (["billing-header", "billing-event", "credit-metadata"].includes(mode ?? ""))
    Object.assign(headers, {
      "x-codex-primary-used-percent": mode === "billing-header" ? "100" : "10",
      "x-codex-credits-has-credits": "true",
      "x-codex-credits-unlimited": "false",
      "x-codex-credits-balance": "100",
    });
  const finalWire =
    mode === "not-sse"
      ? JSON.stringify({ error: { message: "fictional malformed successful response" } })
      : mode === "billing-event"
        ? `data: ${JSON.stringify({ type: "codex.rate_limits", credits: { has_credits: true, unlimited: false, balance: "90" }, rate_limits: { primary: { used_percent: 10 } } })}\n\n` +
          wire
        : wire;
  writeFileSync(`${process.env.BRAIN_MEASURE_PI_RECEIPTS}/sentinel-${sequence}.sse`, finalWire);
  const originalWire =
    typeof init?.body === "string" ? Buffer.from(init.body) : Buffer.from(init!.body as Uint8Array);
  writeFileSync(
    `${process.env.BRAIN_MEASURE_PI_RECEIPTS}/sentinel-${sequence}-wire-sha.txt`,
    createHash("sha256").update(originalWire).digest("hex"),
  );
  const bytes =
    mode === "binary-error"
      ? new Uint8Array([0xff, 0x00, 0xc3, 0x28, 0x4f, 0x64, 0x79, 0x73, 0x73, 0x65, 0x75, 0x73])
      : new TextEncoder().encode(
          finalWire + (mode === "late-eof" || mode === "late-eof-final" ? "\n\n" : ""),
        );
  if (mode === "binary-error" || mode === "late-eof" || mode === "late-eof-final")
    writeFileSync(`${process.env.BRAIN_MEASURE_PI_RECEIPTS}/sentinel-${sequence}.sse`, bytes);
  const firstFrameEnd = new TextEncoder().encode(`data: ${JSON.stringify(events[0])}\n\n`).length;
  let at = 0;
  let cancelled = false;
  return new Response(
    new ReadableStream({
      async pull(controller) {
        if (mode === "preterminal-cancel" && at === firstFrameEnd) await Bun.sleep(100);
        if (cancelled) return;
        if (at === bytes.length) {
          if (mode === "late-eof" || mode === "late-eof-final")
            await Bun.sleep(mode === "late-eof-final" ? 9500 : 100);
          if (!cancelled) controller.close();
          return;
        }
        controller.enqueue(bytes.slice(at, ++at));
      },
      cancel() {
        cancelled = true;
      },
    }),
    { headers, status: mode === "binary-error" ? 503 : 200 },
  );
}) as typeof fetch;

measurementForm(process.env.BRAIN_MEASURE_PI_SCHEMA_FORM);
nativeCredential();
if (inWorker) {
  // Always install the observer over the fictional transport above.
  const out = join(process.env.BRAIN_WORKER_SCRATCH!, "measurement-receipts");
  mkdirSync(out, { recursive: true, mode: 0o700 });
  process.env.BRAIN_MEASURE_PI_RECEIPTS = out;
  const { installPiSchemaCapture } = await import("./pi-schema-capture.ts");
  installPiSchemaCapture(offlineFetch);
} else {
  globalThis.fetch = offlineFetch;
  const OriginalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class extends OriginalWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const parsed = new URL(url);
      if (
        parsed.protocol !== "ws:" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)
      )
        throw new Error("Measurement permits only its loopback server socket.");
      super(url, protocols);
      this.addEventListener("message", (event) => {
        appendFileSync(
          resolve(process.env.BRAIN_MEASURE_PI_RECEIPTS!, "server-frames.jsonl"),
          String(event.data) + "\n",
          { mode: 0o600 },
        );
      });
    }
  };
}

const helper = JSON.stringify(new URL("./pi-schema-measurement.ts", import.meta.url).pathname);
const capture = JSON.stringify(new URL("./pi-schema-capture.ts", import.meta.url).pathname);
const receipts = JSON.stringify(
  new URL("./pi-schema-worker-receipts.ts", import.meta.url).pathname,
);
const workerPreload = import.meta.path;
plugin({
  name: "offline-pi-schema",
  setup(build) {
    build.onLoad(
      {
        filter:
          /\/(ui-backend-pi\/src\/(bridge-tools|worker-session|worker-launch|worker-reader|native-session-runtime|worker-entry|session-resources)|ui-server\/src\/ws\/session-run\/backend-entry)\.ts$/,
      },
      ({ path }) => {
        let source = readFileSync(path, "utf8");
        if (path.endsWith("backend-entry.ts")) {
          source = `import { measurementHostedPrompt } from ${helper};\n` + source;
          source = replaceExactly(
            source,
            "\n    prompt,\n",
            "\n    prompt: measurementHostedPrompt(prompt, host.budgets && governedHold ? host.budgets.receipt(turn.turnId) : undefined),\n",
          );
        } else if (path.endsWith("bridge-tools.ts")) {
          source =
            `import { measurementSchema } from ${helper};\nconst __measurementSchema = measurementSchema(process.env.BRAIN_MEASURE_PI_SCHEMA_FORM);\n` +
            source;
          source = replaceExactly(
            source,
            "parameters: toPiParameters(SHOW_BLOCK_INPUT_SCHEMA)",
            "parameters: toPiParameters(__measurementSchema)",
          );
          source = replaceExactly(
            source,
            "handleShowBlock(SHOW_BLOCK_INPUT_SCHEMA.parse(input))",
            "handleShowBlock(__measurementSchema.parse(input))",
          );
        } else if (path.endsWith("worker-session.ts")) {
          source = `import { measurementPreparedPrompt } from ${helper};\n` + source;
          source = replaceExactly(
            source,
            'send({ type: "prompt", text: state.ownedPrompt?.text ?? text, options })',
            'send({ type: "prompt", text: state.ownedPrompt?.text ?? text, options, __measurementPrompt: measurementPreparedPrompt(text, preparedPrompt) })',
          );
        } else if (path.endsWith("worker-launch.ts")) {
          source = `import { measurementWorkerEnv } from ${receipts};\n` + source;
          source = replaceExactly(
            source,
            "command: [process.execPath,",
            `command: [process.execPath, "--preload", ${JSON.stringify(workerPreload)},`,
          );
          source = replaceExactly(
            source,
            "env: workerEnv,",
            "env: { ...workerEnv, ...measurementWorkerEnv() },",
          );
        } else if (path.endsWith("worker-reader.ts")) {
          source = `import { acceptMeasurementFiles } from ${receipts};\n` + source;
          source = replaceExactly(
            source,
            'if (msg.event.type === "tool_execution_end") {',
            'if (acceptMeasurementFiles(msg.event)) continue;\n      if (msg.event.type === "tool_execution_end") {',
          );
        } else if (path.endsWith("native-session-runtime.ts")) {
          source =
            `import { createMeasurementModelRuntime, measurementToolSafety } from ${helper};\n` +
            source;
          source = replaceExactly(
            source,
            "await ModelRuntime.create({",
            "await createMeasurementModelRuntime({",
            2,
          );
          source = replaceExactly(
            source,
            "installPiToolSafety(session.agent, options.toolSafety,",
            "installPiToolSafety(session.agent, measurementToolSafety(options.toolSafety, brainPath),",
            2,
          );
        } else if (path.endsWith("worker-entry.ts")) {
          source =
            `import { adoptMeasurementPreparedPrompt } from ${helper};\nimport { waitPiSchemaCaptures } from ${capture};\nimport { flushMeasurementFiles } from ${receipts};\n` +
            source;
          const prompt = "void session!\n        .prompt(msg.text, msg.options)";
          source = replaceExactly(
            source,
            prompt,
            `adoptMeasurementPreparedPrompt(msg.__measurementPrompt);\n      ${prompt}`,
          );
          source = replaceExactly(
            source,
            "await syncAuth();",
            "await waitPiSchemaCaptures(); flushMeasurementFiles(); await syncAuth();",
            2,
          );
        } else {
          const start = source.indexOf("    const settingsManager =");
          const end = source.indexOf("    const subagentTool =", start);
          if (start < 0 || end < 0) throw new Error("Measurement settings source anchor drift.");
          source =
            source.slice(0, start) +
            '    const settingsManager = SettingsManager.inMemory({ transport: "sse", compaction: { enabled: false }, retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0, timeoutMs: 180000 } }, cacheWarming: "off", packages: [], extensions: [], skills: [], prompts: [], enableAnalytics: false, enableInstallTelemetry: false });\n' +
            source.slice(end);
          source = replaceExactly(
            source,
            "noExtensions: !loadExtensions,",
            "noExtensions: true, noSkills: true, noPromptTemplates: true,",
          );
        }
        return { contents: source, loader: "ts" };
      },
    );
  },
});
