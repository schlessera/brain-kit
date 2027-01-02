import { z } from "zod";
import {
  DEFAULT_VOICE_PREVIEW_PHRASE,
  LIVE_PERSONA_LIMITS,
  CONVERSATION_LIMITS,
} from "@schlessera/brain-ui-sdk/protocol";
import type { LiveConversationProvider } from "@schlessera/brain-ui-sdk/server";
import { normalizeInstructions, type LivePersonaService, PERSONA_ID } from "./personas.js";

const request = z.union([
  z.strictObject({
    providerId: z.string().min(1),
    persona: z.strictObject({ id: z.string().regex(PERSONA_ID), revision: z.string().min(1) }),
  }),
  z.strictObject({
    providerId: z.string().min(1),
    draft: z.strictObject({
      voice: z.string().min(1).optional(),
      instructions: z.string(),
      previewPhrase: z.string().optional(),
    }),
  }),
]);
const maxAudio = 30 * 24_000 * 2;
const error = (error: string, status: number, retrySeconds?: number) =>
  Response.json({ error, retrySeconds }, { status });

/** One per brain, shared by every owner connection. No storage or ordinary Start. */
export class VoicePreviews {
  private starts: number[] = [];
  private current?: AbortController;
  constructor(
    private readonly provider: (id: string) => LiveConversationProvider | undefined,
    private readonly busy: () => boolean,
  ) {}
  stop() {
    this.current?.abort();
  }

  async run(raw: unknown, personas: LivePersonaService, signal: AbortSignal): Promise<Response> {
    const parsed = request.safeParse(raw);
    if (!parsed.success) return error("PREVIEW_INVALID", 400);
    const input = parsed.data;
    const provider = this.provider(input.providerId);
    if (
      !provider?.preview ||
      !provider.defaultVoice ||
      !provider.voices ||
      provider.personaInstructionBytes === undefined
    )
      return error("PREVIEW_UNAVAILABLE", 409);
    if (this.busy()) return error("PREVIEW_LIVE", 409);
    this.stop();
    const controller = new AbortController();
    this.current = controller;
    const cancel = () => controller.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, 45_000);
    try {
      let voice, instructions, previewPhrase;
      if ("persona" in input) {
        const persona = await personas.read(input.persona.id);
        if (!persona || persona.invalid || persona.revision !== input.persona.revision)
          return error("PREVIEW_CHANGED", 409);
        voice = persona.builtIn ? undefined : persona.voices[provider.id];
        instructions = persona.instructions;
        previewPhrase = persona.previewPhrase;
      } else ({ voice, instructions, previewPhrase } = input.draft);
      const phrase = previewPhrase?.trim() || DEFAULT_VOICE_PREVIEW_PHRASE;
      instructions = normalizeInstructions(instructions);
      voice ??= provider.defaultVoice;
      if (!provider.voices.some((option) => option.id === voice))
        return error("PREVIEW_VOICE", 400);
      if (
        Buffer.byteLength(phrase) > LIVE_PERSONA_LIMITS.maxPreviewBytes ||
        Buffer.byteLength(instructions) > provider.personaInstructionBytes
      )
        return error("PREVIEW_LIMIT", 400);
      if (signal.aborted || controller.signal.aborted || this.busy())
        return error("PREVIEW_STOPPED", 409);
      const now = performance.now();
      this.starts = this.starts.filter((time) => now - time < 60_000);
      if (this.starts.length >= 10)
        return error("PREVIEW_RATE", 429, Math.ceil((this.starts[0]! + 60_000 - now) / 1000));
      this.starts.push(now);
      const audio = Buffer.alloc(maxAudio);
      let length = 0;
      let truncated = false;
      const stopped = new Promise<void>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      await Promise.race([
        stopped,
        provider.preview({
          voice,
          phrase,
          instructions,
          signal: controller.signal,
          onAudio(pcm) {
            if (controller.signal.aborted) return;
            if (!pcm.length || pcm.length % 2) throw new Error("Invalid preview audio");
            const part = pcm.subarray(0, maxAudio - length);
            audio.set(part, length);
            length += part.length;
            if (length === maxAudio) {
              truncated = true;
              cancel();
            }
          },
        }),
      ]);
      if (controller.signal.aborted && !truncated) return error("PREVIEW_STOPPED", 409);
      if (!length) return error("PREVIEW_FAILED", 502);
      return Response.json({ audio: audio.toString("base64", 0, length), truncated });
    } catch {
      return error("PREVIEW_FAILED", 502);
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      cancel();
      if (this.current === controller) this.current = undefined;
    }
  }
}

type Input = Parameters<NonNullable<LiveConversationProvider["preview"]>>[0];

/** One socket owned solely by this reading. Only the provider's audio is returned. */
export function readPreview(
  input: Input,
  connect: () => WebSocket,
  setup: unknown,
  receive: (
    data: unknown,
    send: (frame: unknown) => void,
    audio: (data: string) => void,
  ) => boolean,
  audioIdleMs?: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (input.signal.aborted) {
      reject(new Error("Preview cancelled"));
      return;
    }
    const socket = connect();
    let closed = false;
    const finish = (ok: boolean) => {
      if (closed) return;
      closed = true;
      clearTimeout(deadline);
      input.signal.removeEventListener("abort", fail);
      try {
        socket.close();
      } catch {
        /* Already disconnected. */
      }
      if (ok) resolve();
      else reject(new Error("Voice preview unavailable"));
    };
    const fail = () => finish(false);
    let deadline = setTimeout(fail, 40_000);
    const send = (frame: unknown) => socket.send(JSON.stringify(frame));
    input.signal.addEventListener("abort", fail, { once: true });
    socket.addEventListener("open", () => {
      if (!closed)
        try {
          send(setup);
        } catch {
          fail();
        }
    });
    socket.addEventListener("error", fail);
    socket.addEventListener("close", fail);
    socket.addEventListener("message", (event) => {
      if (closed) return;
      try {
        const data: unknown = event.data;
        if (
          typeof data !== "string" &&
          !(data instanceof Uint8Array) &&
          !(data instanceof ArrayBuffer)
        )
          throw new Error();
        if ((typeof data === "string" ? data.length : data.byteLength) > 262144) throw new Error();
        const raw = JSON.parse(
          typeof data === "string" ? data : new TextDecoder("utf-8", { fatal: true }).decode(data),
        );
        const complete = receive(raw, send, (chunk) => {
          if (closed) return;
          const pcm = Buffer.from(chunk, "base64");
          if (
            !pcm.length ||
            pcm.length % 2 ||
            pcm.length > CONVERSATION_LIMITS.maxAudioChunkBytes ||
            pcm.toString("base64") !== chunk
          )
            throw new Error();
          input.onAudio(pcm);
          if (!closed && audioIdleMs) {
            clearTimeout(deadline);
            deadline = setTimeout(() => finish(true), audioIdleMs);
          }
        });
        if (complete) finish(true);
      } catch {
        fail();
      }
    });
  });
}
