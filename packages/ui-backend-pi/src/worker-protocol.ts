import { BackendRequestError, textParts } from "@schlessera/brain-ui-sdk/server";
import { WORKER_SCRATCH } from "@schlessera/brain-host-runtime/worker";
import {
  FIRST_PARTY_FAILURE_CLASSES,
  type StateRoomObservation,
} from "@schlessera/brain-ui-sdk/protocol";
import { z } from "zod";
import type { Readable, Writable } from "node:stream";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import type { PiWorkerInference } from "./autonomous-envelope.js";
import type { CreatePiBackendOptions, PiSessionLike, SessionEnv } from "./backend-options.js";
import type { PiRelayedInference } from "./host-inference.js";
import { MAX_OUTPUT_BYTES } from "./tool-kit.js";

// Internal protocol. A worker can propose inputs, never a decision or authority.
export const PI_PIPE_MAX_BYTES = 16 * 1024 * 1024;
export const sessionReserveBytes = (payloadSize: number): number =>
  Math.max(1024 * 1024, Math.ceil(payloadSize / 4));
/** The pi runtime state inside turn temp (settings, models and login): never promoted (#1655). */
export const PI_WORKER_STATE = `${WORKER_SCRATCH}/pi-state`;
/** Internal loss signal, distinct from cancellation, busy and caller refusal. */
export class PiInputSafetyUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Pi input collection is not qualified for this runtime configuration", { cause });
    this.name = "PiInputSafetyUnavailableError";
  }
}
export class SessionTooLargeError extends BackendRequestError {
  readonly errorClass = FIRST_PARTY_FAILURE_CLASSES.session_too_large;
  constructor() {
    super(
      "This conversation exceeds the pi worker session size limit. Continue in a new conversation.",
    );
    this.name = "SessionTooLargeError";
  }
}

/**
 * Use the exact UTF-8 wire size, including framing, before launching a worker.
 * The init object has fields on both sides of the transcript. Encode the array
 * once in place so the host can also size the snapshot it already holds.
 */
export function checkSessionSize(
  head: PiWorkerInitHead,
  entries: readonly unknown[] | undefined,
  state: PiWorkerInitState,
): {
  json: string;
  snapshotBytes: number;
  observation: StateRoomObservation;
} {
  const history = entries && JSON.stringify(entries);
  const json = history
    ? `${JSON.stringify(head).slice(0, -1)},"entries":${history},${JSON.stringify(state).slice(1)}`
    : JSON.stringify({ ...head, ...state });
  const size = Buffer.byteLength(json) + 1;
  const usedBytes = size + sessionReserveBytes(size);
  if (usedBytes > PI_PIPE_MAX_BYTES) throw new SessionTooLargeError();
  return {
    json,
    // Replace the two ASCII bytes of [] with the serialized array, keeping the LF.
    snapshotBytes: history ? snapshotFrameBytes([]) - 2 + Buffer.byteLength(history) : 0,
    observation: { usedBytes, allowanceBytes: PI_PIPE_MAX_BYTES, observedAt: Date.now() },
  };
}
/** The `init` line: what admission measured, and the note known only once the worker has launched. */
export function initLine(json: string, sandboxNote: string): string {
  const note: Required<Pick<PiWorkerInit, "sandboxNote">> = { sandboxNote };
  return `${json.slice(0, -1)},${JSON.stringify(note).slice(1)}\n`;
}
const input = z.record(z.string(), z.unknown());
const id = z.number().int().positive();
const text = z.string();
const usageNumber = z.number().finite().nonnegative();
const content = z.array(
  z
    .object({ type: text })
    .passthrough()
    .superRefine((part, ctx) => {
      if (
        part.type === "toolCall" &&
        (typeof part.id !== "string" ||
          typeof part.name !== "string" ||
          !input.safeParse(part.arguments).success)
      )
        ctx.addIssue({ code: "custom", message: "Malformed transcript tool call" });
    }),
);
const usage = z.object({
  input: usageNumber,
  output: usageNumber,
  cacheRead: usageNumber,
  cacheWrite: usageNumber,
  totalTokens: usageNumber,
  cost: z.object({
    input: usageNumber,
    output: usageNumber,
    cacheRead: usageNumber,
    cacheWrite: usageNumber,
    total: usageNumber,
  }),
});
const message = z
  .object({ role: text })
  .passthrough()
  .superRefine((m, ctx) => {
    if (
      (["assistant", "toolResult"].includes(m.role) && !content.safeParse(m.content).success) ||
      (m.role === "user" && typeof m.content !== "string" && !content.safeParse(m.content).success)
    ) {
      ctx.addIssue({ code: "custom", message: "Malformed transcript content" });
    }
    if (m.role !== "assistant") return;
    if (
      typeof m.model !== "string" ||
      !Array.isArray(m.content) ||
      typeof m.stopReason !== "string"
    ) {
      ctx.addIssue({ code: "custom", message: "Malformed assistant message" });
    }
    if (!usage.safeParse(m.usage).success)
      ctx.addIssue({ code: "custom", message: "Malformed usage" });
  });
const transcriptEntry = input.superRefine((entry, ctx) => {
  if (entry.type === "message" && !message.safeParse(entry.message).success) {
    ctx.addIssue({ code: "custom", message: "Malformed pi transcript message" });
  }
});
export const piWorkerEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("message_end"), message }),
  // A delta frame carries its text only: never the accumulated answer (#4853).
  z
    .object({
      type: z.literal("message_update"),
      assistantMessageEvent: z
        .object({ type: z.enum(["text_delta", "thinking_delta"]), delta: text })
        .strict(),
    })
    .strict(),
  z.object({
    type: z.literal("tool_execution_start"),
    toolCallId: text,
    toolName: text,
    args: input,
  }),
  z.object({
    type: z.literal("tool_execution_end"),
    toolCallId: text,
    toolName: text,
    result: z.object({
      content: z.array(z.object({ type: text, text: text.optional() }).passthrough()),
      details: z.unknown().optional(),
    }),
    isError: z.boolean(),
  }),
  z.object({
    type: z.literal("auto_retry_start"),
    attempt: id,
    maxAttempts: id,
    delayMs: usageNumber,
    errorMessage: text,
  }),
]);
export const piWorkerMessage = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("prompt_prefix"),
      prefix: z
        .object({
          tools: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
          system: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
          model: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
          thinking: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .nullable(),
          gitStatusIncluded: z.boolean().nullable(),
          coverage: z.literal("assembled_inputs"),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal("startup_timing"),
      phase: z.enum(["worker_started", "resources", "session", "initialize"]),
      durationMs: usageNumber,
    })
    .strict(),
  // `loadedExtensions`: what the worker's own loader loaded, extensions and
  // load errors, counted before the prompt (#2874). Absent is no evidence.
  z
    .object({
      type: z.literal("ready"),
      sessionId: z.string().uuid(),
      append: z.string().optional(),
      model: input.optional(),
      thinkingLevel: text.optional(),
      levels: z.array(text),
      cost: usageNumber,
      loadedExtensions: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z.object({ type: z.literal("event"), event: piWorkerEvent }).strict(),
  z
    .object({
      type: z.literal("rpc"),
      id,
      method: z.enum([
        "permission",
        "admission",
        "bridge",
        "apply",
        "readBase",
        "syncAuth",
        "lock",
        "unlock",
        "fileObservation",
        "safetyResult",
        "safetyUnavailable",
      ]),
      toolCallId: text,
      toolName: text,
      input,
    })
    .strict(),
  z.object({ type: z.literal("snapshot"), entries: z.array(transcriptEntry) }).strict(),
  // The entries appended since the transcript the host holds, which has `base` entries (#4856).
  z
    .object({
      type: z.literal("transcript_append"),
      base: id,
      entries: z.array(transcriptEntry).min(1),
    })
    .strict(),
  z.object({ type: z.literal("done"), cost: usageNumber, error: text.optional() }).strict(),
  z
    .object({
      type: z.literal("error"),
      message: text,
      errorClass: z.enum(["session_too_large", "input_safety_unavailable"]).optional(),
    })
    .strict(),
]);
export type PiWorkerMessage = z.infer<typeof piWorkerMessage>;

/**
 * A value of host type `T` that crosses the pipe whole. The schema checks only
 * the fields the worker cannot start without, and reports them by path.
 */
const carried = <T>(required: z.ZodType) =>
  z.custom<T>().superRefine((value, ctx) => {
    for (const issue of required.safeParse(value).error?.issues ?? [])
      ctx.addIssue({ code: "custom", message: issue.message, path: issue.path });
  });
type PromptOptions = NonNullable<Parameters<PiSessionLike["prompt"]>[1]>;
const promptOptions = carried<PromptOptions>(
  z.object({
    images: z.array(z.object({ type: z.literal("image"), data: text, mimeType: text })).optional(),
    streamingBehavior: z.enum(["steer", "followUp"]).optional(),
  }),
);
const workerInit = z
  .object({
    type: z.literal("init"),
    governed: z.boolean(),
    /** The worker reads its turn's data tree at `WORKER_DATA_ROOT` (#2848). */
    dataTree: z.boolean(),
    sharedLock: z.boolean(),
    backend: carried<
      Pick<
        CreatePiBackendOptions,
        "exec" | "brainPath" | "profiles" | "model" | "loadExtensions" | "systemPromptAppend"
      >
    >(z.object({ brainPath: text })),
    env: carried<SessionEnv>(z.object({ caps: input })),
    /** Names, never values, the operator admitted; the worker's environment holds what is set of them. */
    admittedEnv: z.array(text).optional(),
    sessionId: text,
    resume: z.boolean(),
    /** Pi's own session loader judges each entry: one odd entry must not close a saved chat. */
    entries: carried<FileEntry[]>(z.array(z.unknown())).optional(),
    profileId: text.optional(),
    agentFiles: z.record(z.string(), z.string()),
    fixedAppend: text.optional(),
    cachedNpmModules: text.optional(),
    /** The worker has no mounts of its own (#3137): `/tmp` is the machine's, not turn temp. */
    unconfined: z.boolean().optional(),
    /** Present for an autonomous turn: pi reaches inference only through the relay socket. */
    inference: carried<PiWorkerInference>(
      z.object({ provider: text, basePath: text, placeholder: text }),
    ).optional(),
    /** Present for a governed or strict turn on the turn proxy: the host holds the credential (#1665). */
    relayed: carried<PiRelayedInference>(
      z.object({
        provider: text,
        basePath: text,
        socket: text,
        credential: input,
        providerConfig: input,
      }),
    ).optional(),
    /** Rendered by the server from this worker's resolved mounts (#1626). */
    sandboxNote: text.optional(),
  })
  .strict();
const serverToWorkerMessage = z.discriminatedUnion("type", [
  workerInit,
  z
    .object({
      type: z.literal("answer"),
      id,
      value: z.unknown().optional(),
      error: text.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("thinking"),
      level: carried<NonNullable<PiSessionLike["thinkingLevel"]>>(text),
    })
    .strict(),
  z.object({ type: z.literal("abort") }).strict(),
  z.object({ type: z.literal("prompt"), text, options: promptOptions.optional() }).strict(),
  z.object({ type: z.literal("followUp"), text, options: promptOptions.optional() }).strict(),
]);
export type ServerToWorkerMessage = z.infer<typeof serverToWorkerMessage>;
export type PiWorkerInit = z.infer<typeof workerInit>;
/** Names every field, so leaving one out of the server's construction does not compile. */
type Named<T> = { [K in keyof Required<T>]: T[K] };
/** The `init` fields written after the transcript. */
export type PiWorkerInitState = Named<
  Pick<
    PiWorkerInit,
    | "profileId"
    | "agentFiles"
    | "fixedAppend"
    | "cachedNpmModules"
    | "unconfined"
    | "inference"
    | "relayed"
  >
>;
/** The `init` fields written before the transcript: every one no later step adds. */
export type PiWorkerInitHead = Named<
  Omit<PiWorkerInit, keyof PiWorkerInitState | "entries" | "sandboxNote">
>;

/** The server sent a frame this worker cannot read. Names the fields, never their values. */
export class PiServerFrameError extends Error {
  constructor(type: unknown, fields: readonly string[]) {
    const known = serverToWorkerMessage.options.some((o) => o.shape.type.value === type);
    super(
      known
        ? `Pi worker refused a malformed ${String(type)} message from the server: ${fields.join(", ")}`
        : "Pi worker refused an unknown message from the server",
    );
    this.name = "PiServerFrameError";
  }
}

/** Checks one server frame. Returns the frame itself: a resumed transcript is never copied or rewritten. */
export function parseServerMessage(raw: unknown): ServerToWorkerMessage {
  const parsed = serverToWorkerMessage.safeParse(raw);
  if (parsed.success) return raw as ServerToWorkerMessage;
  const fields = parsed.error.issues.map((issue) =>
    issue.code === "unrecognized_keys" ? "unknown field" : issue.path.join(".") || "frame",
  );
  throw new PiServerFrameError(isPlainObject(raw) ? raw.type : undefined, [...new Set(fields)]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Exact-shape fast path for high-frequency streaming `text_delta` and
 * `thinking_delta` frames (#6301). Enforces the same `.strict()` key sets and
 * primitive types as `piWorkerMessage`, delegating every other frame — and any
 * malformed or extra-key input — to `piWorkerMessage.parse(raw)`.
 */
export function parsePiWorkerMessage(raw: unknown): PiWorkerMessage {
  if (isPlainObject(raw) && raw.type === "event") {
    const outerKeys = Object.keys(raw);
    if (outerKeys.length === 2 && Object.hasOwn(raw, "event")) {
      const event = raw.event;
      if (isPlainObject(event) && event.type === "message_update") {
        const eventKeys = Object.keys(event);
        if (eventKeys.length === 2 && Object.hasOwn(event, "assistantMessageEvent")) {
          const update = event.assistantMessageEvent;
          if (
            isPlainObject(update) &&
            (update.type === "text_delta" || update.type === "thinking_delta") &&
            typeof update.delta === "string"
          ) {
            const updateKeys = Object.keys(update);
            if (updateKeys.length === 2) {
              return {
                type: "event",
                event: {
                  type: "message_update",
                  assistantMessageEvent: {
                    type: update.type,
                    delta: update.delta,
                  },
                },
              };
            }
          }
        }
      }
    }
  }
  return piWorkerMessage.parse(raw);
}

export const piOutputStatus = z
  .object({
    complete: z.boolean(),
    exitCode: z.number().int().optional(),
    stderr: z.boolean().optional(),
    truncated: z.boolean().optional(),
  })
  .strict();
const searchStatus = z
  .object({
    decodingLoss: z.boolean().optional(),
    stdoutEmpty: z.boolean().optional(),
    exitCode: z.number().int(),
    stderr: z.boolean(),
    truncated: z.boolean(),
    framedOutput: z.string().optional(),
    visibleText: z.string().optional(),
  })
  .strict();
/** Host-only observation. Never alter provider result content to encode status. */
export function safetyResultInput(
  tool: string,
  content: readonly { type: string; text?: unknown }[],
  complete = true,
  failed = false,
  details?: unknown,
): {
  output: string;
  segments?: string[];
  outputStatus: z.infer<typeof piOutputStatus>;
  failed?: true;
} {
  const segments = textParts(content),
    output = segments.join("\n");
  if (tool === "grep") {
    const status = searchStatus.safeParse(
      details && typeof details === "object"
        ? (details as Record<string, unknown>).search
        : undefined,
    );
    const original =
      complete &&
      content.length === 1 &&
      content[0]?.type === "text" &&
      typeof content[0]?.text === "string";
    const framed = status.success ? status.data.framedOutput : undefined;
    const rendered = framed?.replaceAll("\0", "").trim();
    const bound =
      framed === undefined
        ? output === "No matches."
        : status.success && status.data.truncated
          ? status.data.visibleText === output &&
            (output.length > MAX_OUTPUT_BYTES
              ? framed.replaceAll("\0", "").trimStart() === output.slice(0, MAX_OUTPUT_BYTES)
              : rendered === output)
          : rendered === output;
    const successful =
      bound &&
      status.success &&
      !status.data.decodingLoss &&
      !status.data.stderr &&
      !status.data.truncated &&
      ((status.data.exitCode === 0 && output.length > 0 && output !== "No matches.") ||
        (status.data.exitCode === 1 &&
          status.data.stdoutEmpty === true &&
          output === "No matches."));
    const processStatus = status.success
      ? {
          exitCode: status.data.exitCode,
          stderr: status.data.stderr,
          truncated: status.data.truncated,
        }
      : {};
    return {
      ...(failed ? { failed: true as const } : {}),
      output: bound ? (framed ?? output) : output,
      segments,
      outputStatus: { ...processStatus, complete: original && successful },
    };
  }
  // Reference reads require every original segment; omission never proves a read.
  if (
    tool === "reference_read" &&
    (!complete || content.some((part) => part.type !== "text" || typeof part.text !== "string"))
  )
    return {
      ...(failed ? { failed: true as const } : {}),
      output,
      outputStatus: { complete: false },
    };
  return {
    ...(failed ? { failed: true as const } : {}),
    output,
    segments,
    outputStatus: { complete },
  };
}

/** Writes one pre-serialized NDJSON frame line and returns its size on the pipe. */
export function sendPipeLine(pipe: Pick<Writable, "write">, line: string, type?: string): number {
  const bytes = Buffer.byteLength(line);
  if (bytes > PI_PIPE_MAX_BYTES) {
    if (type === "snapshot" || type === "transcript_append") throw new SessionTooLargeError();
    throw new Error("Pi worker protocol payload exceeds its bound.");
  }
  pipe.write(line);
  return bytes;
}

/** Writes one frame and returns its size on the pipe. */
export function sendPipe(pipe: Pick<Writable, "write">, value: unknown): number {
  const line = JSON.stringify(value) + "\n";
  const type = (value as { type?: string } | null)?.type;
  return sendPipeLine(pipe, line, type);
}

/**
 * The transcript bound is the size a whole `snapshot` frame of it would have,
 * whichever frames carried it (#4856): these give that size for a whole list,
 * and what appending entries to a non-empty list adds to it.
 */
export const snapshotFrameBytes = (entries: readonly unknown[]): number =>
  Buffer.byteLength(JSON.stringify({ type: "snapshot", entries }) + "\n");
export const appendedFrameBytes = (entries: readonly unknown[]): number =>
  entries.reduce<number>((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)) + 1, 0);

/** Bound bytes before JSON parsing, including a sender that never sends LF. */
export async function* pipeMessages(pipe: Readable): AsyncGenerator<unknown> {
  // The chunks of the line not yet completed: each chunk is searched once and
  // each line is joined once, so a large frame costs linear time (#4854).
  let parts: Buffer[] = [],
    pending = 0;
  for await (const received of pipe) {
    const chunk = Buffer.isBuffer(received) ? received : Buffer.from(received);
    let start = 0,
      newline: number;
    while ((newline = chunk.indexOf(10, start)) >= 0) {
      if (pending + newline - start > PI_PIPE_MAX_BYTES)
        throw new Error("Pi worker protocol payload exceeds its bound.");
      const tail = chunk.subarray(start, newline);
      const line = parts.length ? Buffer.concat([...parts, tail], pending + tail.length) : tail;
      parts = [];
      pending = 0;
      start = newline + 1;
      yield JSON.parse(line.toString("utf8"));
    }
    if (start < chunk.length) {
      parts.push(chunk.subarray(start));
      pending += chunk.length - start;
    }
    if (pending > PI_PIPE_MAX_BYTES)
      throw new Error("Pi worker protocol payload exceeds its bound.");
  }
  if (pending) throw new Error("Pi worker protocol ended with a partial message.");
}
