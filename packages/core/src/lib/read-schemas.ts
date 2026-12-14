/**
 * Read-tool schemas and bounds with no runtime dependency on `bun:` modules,
 * so the static read definitions
 * (`@schlessera/brain/internal/read-definitions`) load under Node. The read
 * operations re-export them.
 */
import { z } from "zod";

import type { ContextCoverage } from "./context-assembler.js";
import { MAX_SCOPE_ENTRIES, MAX_SCOPE_ENTRY_LENGTH } from "./context-scope.js";

/** The hard bound on one document page: UTF-8 bytes of the compact JSON envelope. */
export const DOCUMENT_PAGE_MAX_BYTES = 30_000;

/**
 * One of `brain_context`'s scope lists as its input schema: at most
 * {@link MAX_SCOPE_ENTRIES} paths of 1 to {@link MAX_SCOPE_ENTRY_LENGTH}
 * characters. The entry rules (`scopeEntryError`) run in the assembler, so
 * every surface refuses the same entries with the same message.
 */
export const contextScopeListSchema = z
  .array(z.string().min(1).max(MAX_SCOPE_ENTRY_LENGTH))
  .max(MAX_SCOPE_ENTRIES);

/** A scoped briefing's coverage, as `brain_context` declares it in its output schema. */
export const contextCoverageSchema = z.object({
  exhaustive: z.literal(false),
  include: z.array(z.string()).nullable(),
  exclude: z.array(z.string()),
  excerpts: z.array(
    z.object({
      path: z.string(),
      lane: z.enum(["identity", "focus", "search", "related"]),
      form: z.enum(["whole", "cut", "section", "snippet", "summary"]),
      lines: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional(),
    }),
  ),
  omitted: z.array(
    z.object({
      path: z.string(),
      reason: z.enum(["budget", "unavailable", "not_ranked", "excluded"]),
    }),
  ),
  omittedMore: z.number().int().min(0),
  budgetExhausted: z.boolean(),
}) satisfies z.ZodType<ContextCoverage>;

/** `brain list` and `brain_list` return this many documents when no limit is given. */
export const DEFAULT_LIST_LIMIT = 20;
/** The largest `limit` `brain list` and `brain_list` accept. */
export const MAX_LIST_LIMIT = 100;

/**
 * The one list-limit rule both surfaces apply (#1351): a whole number from 1
 * to {@link MAX_LIST_LIMIT}. Anything else is rejected, never clamped.
 * `brain_list` uses it as its input schema; `brain list` runs its parsed
 * `--limit` through it.
 */
export const listLimitSchema = z.number().int().min(1).max(MAX_LIST_LIMIT);

/** Lines of context `grep` search returns on each side of a matching line (#6026). */
export const GREP_CONTEXT_LINES = 2;
/** The longest line `grep` search returns, in UTF-16 code units; a longer one is cut around the match. */
export const GREP_LINE_CHARS = 240;
/** The longest passage text `semantic-grep` search returns; its line range points at the rest. */
export const PASSAGE_CHARS = 1200;

/** Most requests one `brain_read_many` call accepts; more is rejected, never clamped. */
export const READ_MANY_MAX_REQUESTS = 20;
/** Default, floor and ceiling of the whole serialized `brain_read_many` result. */
export const READ_MANY_DEFAULT_TOTAL_CHARS = 24_000;
export const READ_MANY_MIN_TOTAL_CHARS = 2_000;
export const READ_MANY_MAX_TOTAL_CHARS = 40_000;
/** Default and floor of one item's serialized JSON. The default never exceeds `max_total_chars`. */
export const READ_MANY_DEFAULT_ITEM_CHARS = 8_000;
export const READ_MANY_MIN_ITEM_CHARS = 512;
/** Largest file one request reads; a larger one is a `too_large` item. */
export const READ_MANY_MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Largest sum of distinct files one call reads; past it, `work_limit` items. */
export const READ_MANY_MAX_CALL_BYTES = 16 * 1024 * 1024;
export const READ_MANY_MAX_PATH_CHARS = 1024;
export const READ_MANY_MAX_SECTION_CHARS = 512;

/**
 * The tool description every surface sends. Descriptive and neutral: it
 * states what the tool does and does not steer an agent toward it, since no
 * real-model trial has measured its use (docs/decisions/bounded-multi-read.md,
 * "Rollout and verification gates"). It enters every provider request of a
 * session that has the tool, so grow it only with that cost in mind.
 */
export const READ_MANY_DESCRIPTION =
  `Read up to ${READ_MANY_MAX_REQUESTS} documents or sections by path in one bounded JSON result. The whole result stays ` +
  `within max_total_chars (default ${READ_MANY_DEFAULT_TOTAL_CHARS}, ${READ_MANY_MIN_TOTAL_CHARS}-${READ_MANY_MAX_TOTAL_CHARS}) and each item within ` +
  `max_item_chars (default ${READ_MANY_DEFAULT_ITEM_CHARS}), counted as JSON characters with metadata and escaping. Items keep ` +
  "request order; each is full (the text brain_read returns), outline (frontmatter if it fits, headings with estimated " +
  "tokens), partial (a page; continue with next.offset and next.column), duplicate (of an earlier item) or error (a code). " +
  "Pass an item's sha256 as expected_sha256 when continuing, so a changed file is reported instead of mixed.";

/** One request, as every surface accepts it. */
export const readManyRequestSchema = z
  .object({
    path: z.string().min(1).max(READ_MANY_MAX_PATH_CHARS).describe("Relative path to the document"),
    section: z
      .string()
      .max(READ_MANY_MAX_SECTION_CHARS)
      .optional()
      .describe("Heading text of one section"),
    offset: z.number().int().min(1).optional().describe("Line to page from (next.offset)"),
    column: z.number().int().min(0).optional().describe("Column in the offset line (next.column)"),
    expected_sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe("sha256 of an earlier item of this file"),
  })
  .strict();

/** The input fields, as the MCP tool registers them. */
export const readManyInputShape = {
  requests: z
    .array(readManyRequestSchema)
    .min(1)
    .max(READ_MANY_MAX_REQUESTS)
    .describe("In priority order"),
  max_total_chars: z
    .number()
    .int()
    .min(READ_MANY_MIN_TOTAL_CHARS)
    .max(READ_MANY_MAX_TOTAL_CHARS)
    .optional(),
  max_item_chars: z
    .number()
    .int()
    .min(READ_MANY_MIN_ITEM_CHARS)
    .max(READ_MANY_MAX_TOTAL_CHARS)
    .optional(),
};
export const readManyInputSchema = z.object(readManyInputShape).strict();

export type ReadManyRequest = z.infer<typeof readManyRequestSchema>;
export type ReadManyInput = z.infer<typeof readManyInputSchema>;
