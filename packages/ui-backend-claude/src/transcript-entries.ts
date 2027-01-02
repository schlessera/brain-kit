/**
 * The transcript entries and content blocks a chat's history is built from.
 * The SDK types an entry's `message` as `unknown`, so what the replay reads is
 * checked here once. Fields it does not read may be added upstream at any
 * time. An entry or block that lacks a field it does read is left out and
 * counted, so an upstream rename shows up in the log instead of as a chat
 * that quietly lost its text. The rest of the chat still replays.
 */
import { z } from "zod";

/** Kept by reference: a tool's input is shown, never interpreted. */
const input = z.custom<Record<string, unknown>>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
);
const consumedBlock = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), thinking: z.string() }),
  z.object({
    type: z.literal("tool_use"),
    id: z.string(),
    name: z.string(),
    input: input.nullish(),
  }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    // A tool may answer with nothing.
    content: z.union([z.string(), z.array(z.unknown())]).nullish(),
    is_error: z.boolean().nullish(),
  }),
  z.object({ type: z.literal("image") }),
]);
/**
 * A call or result that cannot be shown but names its call. It keeps its place,
 * so no other call with the same ID is paired with the wrong result.
 */
const unreadableBlock = z.union([
  z
    .object({ type: z.literal("tool_use"), id: z.string() })
    .transform(({ id }) => ({ type: "unreadable_tool_use" as const, id })),
  z
    .object({ type: z.literal("tool_result"), tool_use_id: z.string() })
    .transform(({ tool_use_id }) => ({ type: "unreadable_tool_result" as const, tool_use_id })),
]);
type TranscriptBlock = z.infer<typeof consumedBlock> | z.infer<typeof unreadableBlock>;
const CONSUMED_BLOCKS: ReadonlySet<unknown> = new Set(
  consumedBlock.options.map((option) => option.shape.type.value),
);

const consumedEntry = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("user"),
    // Names the entry for the display text kept beside the transcript; its words show without one.
    uuid: z.string().catch(""),
    message: z.object({ content: z.union([z.string(), z.array(z.unknown())]) }),
  }),
  z.object({
    type: z.literal("assistant"),
    uuid: z.string().catch(""),
    message: z.object({
      content: z.array(z.unknown()),
      // Entries of one model response share it; each entry is its own response without one.
      id: z.string().optional().catch(undefined),
    }),
  }),
]);

interface TranscriptEntry {
  type: "user" | "assistant";
  uuid: string;
  /** The entry's own message object, for readers of its other fields. */
  message: unknown;
  /** The model response an assistant entry is part of. */
  messageId: string | undefined;
  content: string | unknown[];
  /** Each content block in transcript order; undefined where history reads nothing from it. */
  blocks: readonly (TranscriptBlock | undefined)[];
}

interface TranscriptEntries {
  entries: TranscriptEntry[];
  /** What was left out for its shape, by a description that holds no transcript text. */
  skipped: ReadonlyMap<string, number>;
}

/** An upstream kind, when it reads like one; never arbitrary transcript text. */
const kindName = (kind: unknown): string =>
  typeof kind === "string" && /^[\w-]{1,40}$/.test(kind) ? `"${kind}"` : "unnamed";
const typeOf = (value: unknown): unknown =>
  typeof value === "object" && value !== null ? (value as { type?: unknown }).type : undefined;

export function readTranscriptEntries(transcript: readonly unknown[]): TranscriptEntries {
  const skipped = new Map<string, number>();
  const skip = (what: string) => skipped.set(what, (skipped.get(what) ?? 0) + 1);
  const readBlock = (block: unknown): TranscriptBlock | undefined => {
    const type = typeOf(block);
    // Other block kinds, such as redacted thinking, have nothing to show.
    if (typeof type === "string" && !CONSUMED_BLOCKS.has(type)) return undefined;
    const parsed = consumedBlock.safeParse(block);
    if (parsed.success) return parsed.data;
    skip(`malformed ${kindName(type)} block`);
    return unreadableBlock.safeParse(block).data;
  };
  const entries: TranscriptEntry[] = [];
  for (const raw of transcript) {
    const type = typeOf(raw);
    // The runtime's own bookkeeping, which the SDK returns only on request.
    if (type === "system") continue;
    if (type !== "user" && type !== "assistant") {
      skip(`unknown ${kindName(type)} entry`);
      continue;
    }
    const parsed = consumedEntry.safeParse(raw);
    if (!parsed.success) {
      skip(`malformed ${kindName(type)} entry`);
      continue;
    }
    const { content } = parsed.data.message;
    entries.push({
      type,
      uuid: parsed.data.uuid,
      message: (raw as { message: unknown }).message,
      messageId: parsed.data.type === "assistant" ? parsed.data.message.id : undefined,
      content,
      blocks: typeof content === "string" ? [] : content.map(readBlock),
    });
  }
  return { entries, skipped };
}
