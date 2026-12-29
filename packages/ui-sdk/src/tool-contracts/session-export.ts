/**
 * Session evidence export for the agent (#2778, epic #1767): two host tools
 * bound to the conversation they run in. Neither takes a session, so neither
 * can name another one.
 *
 * `session_export` prepares one file of the conversation's stored records on
 * the host and answers with what it holds; the owner downloads it from the
 * card. `session_export_fetch` copies that same file into the worker's turn
 * temp, where it dies with the turn and is never promoted into the brain.
 *
 * Fixed names, descriptions and schemas, in every new interactive session's
 * roster. A session retained before the tools keeps its roster.
 */
import { z } from "zod";
import { SESSION_EXPORT_COPY_DIR } from "../session-export.js";
import { defineToolComponentContract } from "./contract.js";

export const SESSION_EXPORT_TOOL_NAME = "session_export" as const;
export const SESSION_EXPORT_FETCH_TOOL_NAME = "session_export_fetch" as const;

export const SESSION_EXPORT_INPUT_SCHEMA = /* @__PURE__ */ z.strictObject({});
export const SESSION_EXPORT_FETCH_INPUT_SCHEMA = /* @__PURE__ */ z.strictObject({
  exportId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .describe("The exportId session_export answered with in this conversation."),
});

const count = /* @__PURE__ */ z.number().int().nonnegative();
const sha256 = /* @__PURE__ */ z.string().regex(/^[0-9a-f]{64}$/);
const refused = /* @__PURE__ */ z.looseObject({
  code: z.string(),
  retry: z.boolean(),
  limitBytes: z.number().optional(),
  observedBytes: z.number().optional(),
  freesAt: z.string().optional(),
  reason: z.string().optional(),
});

/** What the model reads and the card draws: counts and names, never a value from the records. */
export const SESSION_EXPORT_PAYLOAD_SCHEMA = /* @__PURE__ */ z.discriminatedUnion("status", [
  z.object({
    status: z.literal("ready"),
    sessionId: z.string(),
    exportId: z.string(),
    filename: z.string(),
    bytes: count,
    sha256,
    expiresAt: z.string(),
    coverage: z.object({
      retained: z.string(),
      records: count,
      omissions: z.array(z.object({ reason: z.string(), count, bytes: count })),
      gaps: z.array(z.object({ kind: z.string(), count })),
      trailingPartial: z.boolean(),
      subordinateFiles: count,
    }),
  }),
  z.object({ status: z.literal("refused"), refusal: refused, message: z.string() }),
]);
export type SessionExportPayload = z.infer<typeof SESSION_EXPORT_PAYLOAD_SCHEMA>;

export const SESSION_EXPORT_FETCH_PAYLOAD_SCHEMA = /* @__PURE__ */ z.discriminatedUnion("status", [
  z.object({ status: z.literal("complete"), path: z.string(), bytes: count, sha256 }),
  z.object({
    status: z.literal("refused"),
    refusal: refused,
    message: z.string(),
    /** A partial copy that could not be removed, still in turn temp. */
    residual: z.object({ path: z.string(), bytes: count }).optional(),
  }),
]);
export type SessionExportFetchPayload = z.infer<typeof SESSION_EXPORT_FETCH_PAYLOAD_SCHEMA>;

export const SESSION_EXPORT_DESCRIPTION =
  "Prepare a file of this conversation's stored records: its messages, tool calls and tool " +
  "results as they were saved, without credentials and recorded thinking. The host writes it and " +
  "shows the owner a card to download it from. Waits until the file is ready and answers with " +
  "its size, sha256, coverage and exportId, or with a refusal that names its cause. Takes no " +
  "input: it always exports the conversation it is called in.";

export const SESSION_EXPORT_FETCH_DESCRIPTION =
  "Copy a file session_export prepared in this conversation into this turn's temporary files, " +
  `below ${SESSION_EXPORT_COPY_DIR}/, and answer with its path, size and sha256 once the copy is ` +
  "verified. The copy counts against turn temp, is gone when the turn ends, and is never copied " +
  "into the brain because an answer links it.";

export const SESSION_EXPORT_CONTRACT = /* @__PURE__ */ defineToolComponentContract({
  name: SESSION_EXPORT_TOOL_NAME,
  description: SESSION_EXPORT_DESCRIPTION,
  input: SESSION_EXPORT_INPUT_SCHEMA,
  payload: SESSION_EXPORT_PAYLOAD_SCHEMA,
  // Fixed text: a session's system prompt never moves with the host's exports.
  brief: (name) => `- **Transcripts.** When someone asks for this conversation's transcript, record
  or evidence, call \`${name}\` and point them at its card, where the owner downloads the file.
  Never write out a transcript yourself and call it the original or complete. If it refuses, say
  why in the words it gives you. On \`activity-size-unenforceable\`, tell them this server's SQLite
  library needs updating, and stop: there is no other way to make the file.`,
});

export const SESSION_EXPORT_FETCH_CONTRACT = /* @__PURE__ */ defineToolComponentContract({
  name: SESSION_EXPORT_FETCH_TOOL_NAME,
  description: SESSION_EXPORT_FETCH_DESCRIPTION,
  input: SESSION_EXPORT_FETCH_INPUT_SCHEMA,
  payload: SESSION_EXPORT_FETCH_PAYLOAD_SCHEMA,
  brief: (
    name,
  ) => `- To read an exported file yourself, call \`${name}\` with its exportId. The copy
  is for this turn only. Do not copy it into the brain or link it as a download unless the owner
  asks for that.`,
});

/** Both tools, in roster order. */
export const SESSION_EXPORT_TOOL_CONTRACTS = [
  SESSION_EXPORT_CONTRACT,
  SESSION_EXPORT_FETCH_CONTRACT,
] as const;
