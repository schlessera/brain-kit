/**
 * The Google note rule (#5126; ruling 7, Nov 30 Q12 and Q15; plan
 * `docs/plans/google-workspace.md` §10, "Notes"). A note holds the owner's
 * content: facts, a summary in its own words, short quotes, and an optional
 * source line naming the mail. A whole mail enters a note only when the owner
 * allows that one write on a card, because notes are committed and pushed,
 * and disconnect cannot remove what Git history holds.
 *
 * What the host keeps, per chat, content-free (`./note-prints.ts`):
 *
 * - **Body fingerprints.** For each message body or Calendar content result, the
 *   hash of every run of {@link GOOGLE_NOTE_RUN_WORDS} consecutive normalised
 *   words (`bodyPrints`). No text is kept, and a hash names no words.
 * - **Id hashes** of every Gmail thread, message and draft id a result of
 *   either view returned (`idPrints`).
 * - **A content mark**: the chat received a content result. Only such a chat
 *   is checked for a copy; any other writes exactly as before.
 *
 * What a write is checked for (`judgeNoteWrite`), on every text it would put
 * into the brain (`noteWriteTexts`): the path it names, and each field it
 * persists, in the order the document holds them: a new file's content, an
 * edit's new text, a capture's title, type, tags and content, an update's
 * summary, tags, dates and appended text, every other frontmatter value, a
 * shell command's text, and every value and key a module tool is given.
 * The rule reaches only writes into the brain (#6028, ruling O1): a shell
 * command that cannot write (`readOnlyShell`) is not checked, nor, on
 * Claude's native path, a native write that provably lands outside the brain
 * in a directory the worker shares with the host, or that names a place in a
 * launched worker's own `/tmp` outside the brain (#6062, ruling O2)
 * (`nativeWriteOutsideBrain`, `packages/ui-backend-claude/src/note-rule-reach.ts`).
 * A file such a worker's answer links there is checked as a native write
 * before it is copied into the brain (`promotionNoteGate`, same file).
 *
 * 1. **Never in a note, whatever anyone allows:** raw message headers (two or
 *    more distinct transport or MIME header lines, `RAW_HEADERS`), Gmail's
 *    metadata fields where they appear as a field (`labelIds: …`, a JSON or
 *    YAML key; prose that names one is the owner's), a user label id
 *    (`Label_12`), and a Gmail id from this chat's results anywhere but a
 *    source line. A line that starts `Source: Gmail` and is not a valid
 *    source line, or one that is not at the end, is refused too. Each is
 *    refused with the guidance; no card is raised.
 * 2. **Copied Google text:** a write that repeats at least
 *    {@link GOOGLE_NOTE_RUN_WORDS} consecutive normalised words of one
 *    result's body needs the owner's card (`./note-guard.ts`).
 *
 * Normalisation (`noteWords`), applied alike to bodies and writes, so the
 * obvious re-encodings of the same text match: JSON escapes and braced
 * unicode escapes (`\u{40}`), every HTML character reference (named, decimal
 * and hex, closed or not, an unclosed numeric one before a letter as an HTML
 * reader ends it, doubly encoded) and tags, percent-encoding, Unicode
 * compatibility forms (NFKC), invisible characters, list syntax (numbered,
 * lettered and roman markers, nested or bracketed, task boxes), letter case,
 * and everything that is not a letter, a mark or a digit (punctuation,
 * Markdown, quote markers, line breaks and spacing) all fall away. What it
 * does not catch is listed in the plan as a residual: a copy split across
 * several writes or interleaved with other words every fewer than forty
 * words, translation or paraphrase, and encodings such as base64, hex, rot13,
 * quoted-printable or look-alike letters.
 *
 * Window versions (#5612 item 38). A body's windows are hashed over its words
 * as one version of the normalisation reads them, under that version's own
 * tag, and kept under a key that names the version (`bodyKeyVersion`).
 * Version 2 decodes the braced escape and the unclosed numeric reference
 * before a letter; version 1, which every record kept before it holds, does
 * neither. A chat's version 1 record is still read: a write is compared with
 * it in its version 1 words, so it matches all it matched before, and in its
 * current words too, so a new escape of a mail that record kept plain is
 * still a copy.
 */
import { createHash } from "node:crypto";
import { brainApplicationInput } from "@schlessera/brain-ui-sdk/server";
import { decodeCharacterReferences } from "@schlessera/brain-ui-sdk/internal";
import { holdsAddress, isGmailWebLink } from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_NOTE_GUIDANCE,
  GOOGLE_NOTE_LIMITS,
  GOOGLE_NOTE_METADATA,
  GOOGLE_NOTE_NOTHING_WRITTEN,
  GOOGLE_NOTE_READ_ONLY_COMMANDS,
  GOOGLE_NOTE_RUN_WORDS,
  GOOGLE_NOTE_SHELL_GUIDANCE,
  type CalendarReadPayload,
  type GmailContentMessagePayload,
  type GmailReadPayload,
  type GmailSearchPayload,
  type GoogleToolResult,
} from "@schlessera/brain-ui-sdk/tool-contracts";

export { GOOGLE_NOTE_GUIDANCE, GOOGLE_NOTE_RUN_WORDS };

/** Bytes kept of each window's hash: 64 bits, so an unrelated match is not a practical concern. */
const PRINT_BYTES = 8;

function codePoint(value: number, raw: string): string {
  return Number.isInteger(value) &&
    value > 0 &&
    value <= 0x10ffff &&
    (value < 0xd800 || value > 0xdfff)
    ? String.fromCodePoint(value)
    : raw;
}

/** How often references are decoded again: a doubly or triply encoded one still decodes, and a text cannot make the loop run on. */
const REFERENCE_PASSES = 4;

/**
 * List syntax standing alone before a space: a numbered, lettered or roman
 * marker (`1.`, `1)`, `1.2.`, `a)`, `B.`, `iv.`), a bracketed one (`(3)`,
 * `(c)`) or a task box (`[ ]`, `[x]`). It falls away wherever it stands, not
 * only at a line's start, so a list rewrapped into prose and prose split
 * into a list still match; a lone letter or number before a full stop goes
 * with it, on both sides alike.
 */
const LIST_MARKER =
  /(^|\s)(?:(?:\d{1,3}(?:\.\d{1,3}){0,3}|[A-Za-z]|[ivxIVX]{2,6})[.)]|\((?:\d{1,3}|[A-Za-z]|[ivxIVX]{2,6})\)|\[[ xX]\])(?=\s|$)/g;

/** A version of the normalisation, and of the window hashes made over its words (#5612 item 38). */
type NoteWindowVersion = 1 | 2;
/** The version every body is kept under now. */
const NOTE_WINDOW_VERSION = 2 satisfies NoteWindowVersion;

/** A JavaScript braced escape (`\u{40}`, `\u{1F600}`): version 2 decodes it. */
const BRACED_ESCAPE = /\\u\{0*([0-9a-fA-F]{1,6})\}/g;
/**
 * A numeric reference an HTML reader still decodes with a letter after it
 * (`&#64i` reads `@i`): a decimal one ends at its first non-digit and a
 * hexadecimal one at its first character that is not a hex digit. Version 2
 * decodes it; `decodeCharacterReferences` leaves one a letter follows as
 * written.
 */
const NUMERIC_REFERENCE = /&#(?:0*([0-9]{1,7})(?![0-9])|[xX]0*([0-9a-fA-F]{1,6})(?![0-9a-fA-F]))/g;

/**
 * The words of `text` as the rule compares them under `version`: escapes,
 * references and markup decoded, compatibility forms folded, invisible
 * characters and list syntax dropped, lower case, and split on everything
 * that is not a letter, a combining mark or a digit.
 */
export function noteWords(
  text: string,
  version: NoteWindowVersion = NOTE_WINDOW_VERSION,
): string[] {
  // JSON and JavaScript string escapes.
  let decoded = text.replace(/\\u([0-9a-fA-F]{4})/g, (raw, hex: string) =>
    codePoint(parseInt(hex, 16), raw),
  );
  if (version === 2)
    decoded = decoded.replace(BRACED_ESCAPE, (raw, hex: string) =>
      codePoint(parseInt(hex, 16), raw),
    );
  decoded = decoded
    .replace(/\\[nrt]/g, " ")
    // Percent-encoding, a run at a time, where it is valid UTF-8.
    .replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  // Every HTML character reference, until none is left to decode, then tags (including the ones the references spelled).
  for (let pass = 0; pass < REFERENCE_PASSES; pass++) {
    let next = decodeCharacterReferences(decoded);
    if (version === 2)
      next = next.replace(NUMERIC_REFERENCE, (raw, decimal?: string, hex?: string) =>
        codePoint(decimal ? parseInt(decimal, 10) : parseInt(hex!, 16), raw),
      );
    if (next === decoded) break;
    decoded = next;
  }
  const folded = decoded
    .replace(/<\/?[A-Za-z][^<>]{0,200}>/g, " ")
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "");
  return (
    folded
      .replace(LIST_MARKER, "$1")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  );
}

/** The hash a window of words is kept and looked up under, tagged with the version that made the words. */
function windowPrint(words: readonly string[], at: number, version: NoteWindowVersion): Buffer {
  return createHash("sha256")
    .update(`brain-note-window-v${version}\n`)
    .update(words.slice(at, at + GOOGLE_NOTE_RUN_WORDS).join(" "))
    .digest()
    .subarray(0, PRINT_BYTES);
}

/** A body's key: a version 1 key is a bare digest, which every record kept before version 2 holds; a later one names its version. */
const BODY_KEYS: Readonly<Record<NoteWindowVersion, RegExp>> = {
  1: /^[0-9a-f]{64}$/,
  2: /^v2:[0-9a-f]{64}$/,
};

/** The window version a kept body's key names, or null for a key of no version's shape. */
export function bodyKeyVersion(key: unknown): NoteWindowVersion | null {
  if (typeof key !== "string") return null;
  return BODY_KEYS[2].test(key) ? 2 : BODY_KEYS[1].test(key) ? 1 : null;
}

/**
 * One body's fingerprints under `version`: a digest naming the body (to keep
 * it once per chat), under a key naming the version, and every window's hash,
 * packed. Null below the threshold.
 */
export function bodyPrints(
  text: string,
  version: NoteWindowVersion = NOTE_WINDOW_VERSION,
): { key: string; windows: Buffer } | null {
  return wordPrints(noteWords(text, version), version);
}

function wordPrints(words: readonly string[], version: NoteWindowVersion) {
  if (words.length < GOOGLE_NOTE_RUN_WORDS) return null;
  const windows = Buffer.alloc((words.length - GOOGLE_NOTE_RUN_WORDS + 1) * PRINT_BYTES);
  for (let at = 0; at + GOOGLE_NOTE_RUN_WORDS <= words.length; at++)
    windowPrint(words, at, version).copy(windows, at * PRINT_BYTES);
  const digest = createHash("sha256")
    .update(`brain-note-body-v${version}\n`)
    .update(words.join(" "))
    .digest("hex");
  return { key: version === 1 ? digest : `v${version}:${digest}`, windows };
}

/** The hash a Gmail id is kept and looked up under; ids compare in lower case. */
export function idPrint(id: string): string {
  return createHash("sha256")
    .update("brain-note-id-v1\n")
    .update(id.toLowerCase())
    .digest("hex")
    .slice(0, 32);
}

/** What one Google result gives the rule: whether it was content, its ids' hashes and its bodies' fingerprints. */
export interface GoogleNotePrints {
  content: boolean;
  ids: string[];
  bodies: { key: string; windows: Buffer }[];
}

/**
 * Hash only text the model received, after truncation. Normalise each field
 * separately so markup in one cannot swallow another. Keep the fields in
 * result order so a quote can also span a title and description. No handles,
 * structured values, approval-only text or remote ids enter the record.
 */
function calendarPrints(
  result: Extract<CalendarReadPayload, { view: "content" }>,
): GoogleNotePrints {
  const words: string[] = [];
  function collect(value: unknown): void {
    if (typeof value === "string") {
      for (const word of noteWords(value)) words.push(word);
    } else if (value && typeof value === "object") {
      for (const field of Object.values(value)) collect(field);
    }
  }
  const rows =
    result.kind === "calendars"
      ? result.calendars
      : result.kind === "event"
        ? [result.event]
        : result.events;
  for (const row of rows) collect(row.untrusted);
  const body = wordPrints(words, NOTE_WINDOW_VERSION);
  return { content: true, ids: [], bodies: body ? [body] : [] };
}

/**
 * The rule's record of one successful result: every Gmail id it returned (a thread page's listed and refused
 * messages included), and in the content view each message body slice or the Calendar text it carried.
 */
export function notePrintsOf(
  result: GmailSearchPayload | GmailReadPayload | Extract<CalendarReadPayload, { view: "content" }>,
): GoogleNotePrints {
  const ids = new Set<string>();
  const bodies = new Map<string, Buffer>();
  const add = (id: string | null | undefined) => {
    if (id) ids.add(idPrint(id));
  };
  const message = (item: {
    message_id: string;
    thread_id: string | null;
    untrusted?: GmailContentMessagePayload["untrusted"];
  }) => {
    add(item.message_id);
    add(item.thread_id);
    const prints = item.untrusted?.body_text ? bodyPrints(item.untrusted.body_text) : null;
    if (prints && !bodies.has(prints.key)) bodies.set(prints.key, prints.windows);
  };
  switch (result.kind) {
    case "calendars":
    case "events":
    case "event_search":
    case "event":
      return calendarPrints(result);
    case "search":
      for (const hit of result.threads) add(hit.thread_id);
      break;
    case "thread":
      add(result.thread_id);
      for (const item of result.messages) message(item);
      // A page returns more ids than the messages it carries (#6012 review F4): every message the thread lists, and
      // each one it refused; the model got each, so each is kept.
      for (const entry of result.messages_listed ?? []) add(entry.message_id);
      for (const entry of result.message_refusals ?? []) add(entry.message_id);
      break;
    case "message":
      message(result.message);
      break;
    case "draft":
      add(result.draft_id);
      if (result.message) message(result.message);
      break;
    case "labels":
      break;
  }
  return {
    content: result.view === "content",
    ids: [...ids],
    bodies: [...bodies].map(([key, windows]) => ({ key, windows })),
  };
}

/**
 * The rule's record of a Gmail write's answer (#5756): every Gmail id it
 * returned to the model, a result's or a refusal's (what a stopped modify or
 * trash changed, a draft whose outcome is unknown). A write returns no mail
 * text, so it holds no content mark and no body. Null when it returned no id.
 */
export function writeNotePrintsOf(answer: GoogleToolResult): GoogleNotePrints | null {
  const ids = new Set<string>();
  const add = (id: string | null | undefined) => {
    if (id) ids.add(idPrint(id));
  };
  if (answer.ok) {
    if ("kind" in answer.result) return null;
    const result = answer.result as {
      message_ids?: string[];
      draft_id?: string;
      message_id?: string;
      thread_id?: string | null;
    };
    for (const id of result.message_ids ?? []) add(id);
    add(result.draft_id);
    add(result.message_id);
    add(result.thread_id);
  } else {
    if ("partial" in answer)
      for (const id of [
        ...answer.partial.changed_message_ids,
        ...answer.partial.unchanged_message_ids,
        ...answer.partial.unknown_message_ids,
      ])
        add(id);
    if ("draft_id" in answer) add(answer.draft_id);
  }
  return ids.size > 0 ? { content: false, ids: [...ids], bodies: [] } : null;
}

// ------------------------------------------------------------ what a write writes

/** One field of a write, as the tool names it, and the text it would put into the brain. */
interface NotePart {
  field: string;
  text: string;
}

/**
 * What a write would put into the brain, as the rule checks it: `texts` is
 * every text checked as one run, the path first; `alone`, texts each checked
 * on its own, never joined with another (a module tool's input keys, #5612);
 * `parts` the fields the write persists, in the order its document holds
 * them, which the card shows. `card`: whether the owner may allow it on a
 * card.
 */
interface NoteWrite {
  texts: string[];
  alone?: string[];
  parts: NotePart[];
  path: string | null;
  card: boolean;
  /** A shell command: its refusal says how far the rule reaches over the shell (#6028). */
  shell?: true;
}

const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const field = (input: Record<string, unknown>, key: string): string | null =>
  text(input[key]) ? (input[key] as string) : null;

/** A brain write's keys that put nothing into the brain: which operation, the base it was read at, the text an edit replaces, a dry run. */
const CONTROL_KEYS = new Set(["operation", "expectedBaseHash", "old_string", "dry_run"]);
/**
 * The order a brain write's fields are checked and shown in: frontmatter
 * first, then anything else, then the body. The title and the summary, the
 * free-text frontmatter, come last before the body, so a mail split between
 * a title or summary and the body still reads as one run.
 */
const FRONTMATTER_ORDER = [
  "type",
  "status",
  "relevance",
  "tags",
  "deadline",
  "next_review",
  "title",
  "summary",
];
const BODY_ORDER = ["content", "new_string", "append_content", "files", "edits"];
const placeOf = (key: string) =>
  FRONTMATTER_ORDER.includes(key)
    ? FRONTMATTER_ORDER.indexOf(key)
    : BODY_ORDER.includes(key)
      ? 100 + BODY_ORDER.indexOf(key)
      : 50;
/** Deeper than any write tool's schema: nothing a tool accepts nests further. */
const MAX_DEPTH = 8;

/**
 * Every text field `value` would persist, named as the tool names it: a
 * string as itself, a list of strings as one field (one per line), an object
 * field by field and a list of objects item by item. `skip` names the keys
 * left out at the top (the path, checked on its own).
 */
function persisted(
  value: unknown,
  name: string,
  out: NotePart[],
  skip: ReadonlySet<string> = new Set(),
  depth = 0,
): NotePart[] {
  if (depth > MAX_DEPTH) return out;
  if (typeof value === "string") {
    if (value) out.push({ field: name, text: value });
    return out;
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) {
      const joined = (value as string[]).filter(Boolean).join("\n");
      if (joined) out.push({ field: name, text: joined });
    } else
      value.forEach((item, at) => persisted(item, `${name}[${at}]`, out, undefined, depth + 1));
    return out;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([key]) => !CONTROL_KEYS.has(key) && !skip.has(key))
      .sort(([a], [b]) => placeOf(a) - placeOf(b));
    for (const [key, inner] of entries)
      persisted(inner, name ? `${name}.${key}` : key, out, undefined, depth + 1);
  }
  return out;
}

const PATH_KEYS = new Set(["path", "target"]);
/** A field that names a file rather than holding its text: checked first, so it never sits between two parts of a copy. */
const namesFile = (part: NotePart) => /(?:^|\.)(?:path|target)$/.test(part.field);
const write = (parts: NotePart[], path: string | null, card = true): NoteWrite => ({
  texts: [
    ...(path ? [path] : []),
    ...parts.filter(namesFile).map((part) => part.text),
    ...parts.filter((part) => !namesFile(part)).map((part) => part.text),
  ],
  parts,
  path,
  card,
});
/** A brain write: every field it persists, whatever the tool calls it, so a frontmatter field added later is checked too. */
const brainWrite = (input: Record<string, unknown>, path: string | null) =>
  write(persisted(input, "", [], PATH_KEYS), path);
/** A native writer's fields, by name. */
const native = (input: Record<string, unknown>, pathKey: string, keys: string[]) =>
  write(
    keys.flatMap((key) => (text(input[key]) ? [{ field: key, text: input[key] as string }] : [])),
    field(input, pathKey),
  );

/**
 * A module tool's canonical name, as core composes it from the module's
 * declared name, which holds no `_` and is never `brain`, and the tool's
 * local name (`<module>_<local>`, `docs/decisions/module-mcp-tools.md` §2).
 * Every core tool on the brain's MCP server starts `brain_`
 * (`registerModuleTools`, `packages/core/src/lib/module-mcp-tools.ts`).
 */
const CANONICAL_MODULE_TOOL = /^(?!brain_)[a-z][a-z0-9-]{0,30}_[a-z][a-z0-9_]{0,31}$/;
/** The name Claude gives a module tool on the brain's MCP server: `mcp__brain__<module>_<tool>`. */
const MODULE_TOOL = /^mcp__brain__(?!brain_)[a-z][a-z0-9-]{0,30}_[a-z][a-z0-9_]{0,31}$/;

/**
 * Every tail of a runtime's tool name that may be a canonical name under a
 * prefix: the whole name, what follows a `__` (an MCP client's
 * `mcp__<server>__`), and what follows a character no canonical name holds.
 */
function nameTails(toolName: string): string[] {
  const tails: string[] = [];
  for (let at = 0; at < toolName.length; at++)
    if (
      at === 0 ||
      (at >= 2 && toolName[at - 1] === "_" && toolName[at - 2] === "_") ||
      /[^A-Za-z0-9_-]/.test(toolName[at - 1]!)
    )
      tails.push(toolName.slice(at));
  return tails;
}

/**
 * Whether `toolName` names a tool the brain's own registry lists as a
 * module's (#5612 item 34), under whatever prefix a runtime gives it: bare as
 * a runtime may serve it, `mcp__<server>__` as an MCP client names it.
 */
export function listedModuleTool(toolName: string, listed: ReadonlySet<string>): boolean {
  return nameTails(toolName).some((tail) => listed.has(tail));
}

/** Whether some prefix of `toolName` could stand before a module tool's canonical name: the only names a registry read can tell anything about. */
export function mayNameModuleTool(toolName: string): boolean {
  return nameTails(toolName).some((tail) => CANONICAL_MODULE_TOOL.test(tail));
}

/**
 * The name shape Claude gives a module tool on the brain's MCP server: always
 * a module tool, whatever the brain's registry lists (`./note-module-tools.ts`,
 * #5612), which only adds the names it lists under other prefixes.
 */
export function moduleToolShape(toolName: string): boolean {
  return MODULE_TOOL.test(toolName);
}

/** One string of a module tool's input: a value, or a key of an object in it. */
interface ModuleString extends NotePart {
  key: boolean;
}

/**
 * Every string in a module tool's input, each under its path in the input, in
 * the input's own order: each value, and each key before what it holds. A key
 * is content too (#5612): a module may persist a dictionary's keys.
 */
function everyString(value: unknown, name: string, out: ModuleString[]): ModuleString[] {
  if (typeof value === "string") {
    if (value) out.push({ field: name || "input", text: value, key: false });
  } else if (Array.isArray(value))
    value.forEach((item, at) => everyString(item, `${name}[${at}]`, out));
  else if (value && typeof value === "object")
    for (const [key, inner] of Object.entries(value)) {
      if (key) out.push({ field: `${name || "input"} (key)`, text: key, key: true });
      everyString(inner, name ? `${name}.${key}` : key, out);
    }
  return out;
}

/**
 * A module tool's write: its values as one run, as a core write's fields are;
 * each key on its own, so a key never joins the values beside it into one
 * run, nor parts them (#5612). The card shows its values and each key of
 * {@link GOOGLE_NOTE_RUN_WORDS} words or more, in the input's order: a
 * shorter key, a name such as `title`, can hold no copy on its own, and the
 * fields under it carry it in their names. Every key is checked all the same.
 */
function moduleWrite(input: Record<string, unknown>): NoteWrite {
  const found = everyString(input, "", []);
  const keys = found.filter((part) => part.key).map((part) => part.text);
  return {
    ...write(
      found.filter((part) => !part.key).map(({ field, text }) => ({ field, text })),
      null,
    ),
    ...(keys.length > 0 ? { alone: keys } : {}),
    parts: found
      .filter((part) => !part.key || noteWords(part.text).length >= GOOGLE_NOTE_RUN_WORDS)
      .map(({ field, text }) => ({ field, text })),
  };
}

/**
 * What a write would put into the brain, by its tool, on both backends: a
 * server application's operation (`brainApplicationInput`), Claude's native
 * `Write`, `Edit`, `MultiEdit` and `NotebookEdit` and its in-worker brain
 * tools, pi's `write_file` and `edit_file` and its brain tools, either
 * backend's shell (`Bash`, `bash`), whose command may write anywhere and so is
 * refused rather than asked about unless it is read-only (`readOnlyShell`,
 * #6028), and a tool a module contributes to the
 * brain's MCP server, as `isModuleTool` recognises it: by Claude's name shape
 * (`moduleToolShape`), always, or by the brain's own registry of module tools
 * under any prefix (`listedModuleTool`, #5612 item 34). A brain write's every persisted
 * field counts (review F1), not a list of the ones known today. A module
 * tool's input names no note the rule can map, so every string in it, each key
 * included, is checked, as a core write's text is, and a hit takes the same
 * path (`moduleWrite`). The host
 * sees no module's declaration of what its tool does: annotations are hints
 * the module itself states, never what a guard decides by
 * (`docs/decisions/module-mcp-tools.md` §6), so every module tool is checked.
 * Null for a tool that writes nothing the rule reads.
 */
export function noteWriteTexts(
  toolName: string,
  input: unknown,
  isModuleTool: (toolName: string) => boolean = moduleToolShape,
): NoteWrite | null {
  if (!input || typeof input !== "object") return null;
  const value = input as Record<string, unknown>;
  if (isModuleTool(toolName)) return moduleWrite(value);
  const application = brainApplicationInput.safeParse(value);
  if (application.success) {
    const operation = application.data;
    if (operation.operation === "archive") return null;
    const path =
      operation.operation === "add"
        ? (operation.target ?? null)
        : operation.operation === "staged"
          ? null
          : operation.path;
    return brainWrite(operation as Record<string, unknown>, path);
  }
  const name = toolName.replace(/^mcp__brain(?:-ui)?__/, "");
  switch (name) {
    case "Write":
      return native(value, "file_path", ["content"]);
    case "Edit":
      return native(value, "file_path", ["new_string"]);
    case "MultiEdit":
      return write(
        Array.isArray(value.edits)
          ? value.edits.flatMap((edit, at) =>
              edit && typeof edit === "object" && text((edit as Record<string, unknown>).new_string)
                ? [
                    {
                      field: `edits[${at}].new_string`,
                      text: (edit as Record<string, string>).new_string,
                    },
                  ]
                : [],
            )
          : [],
        field(value, "file_path"),
      );
    case "NotebookEdit":
      return native(value, "notebook_path", ["new_source"]);
    case "write_file":
      return native(value, "path", ["content"]);
    case "edit_file":
      return native(value, "path", ["new_string"]);
    case "brain_add":
    case "brain_update":
      return brainWrite(value, field(value, "path") ?? field(value, "target"));
    case "brain_archive":
      return null;
    case "Bash":
    case "bash":
      // A command that cannot write puts nothing into the brain, whatever it carries (#6028, ruling O1).
      if (text(value.command) && readOnlyShell(value.command)) return null;
      return {
        ...write(
          text(value.command) ? [{ field: "command", text: value.command }] : [],
          null,
          false,
        ),
        shell: true,
      };
    default:
      return null;
  }
}

// ------------------------------------------------------------ a read-only shell command

/**
 * Options of a read-only command that run another program or write a file
 * (#6028), or that never let it end (#6055): `tail` following its file, in
 * every spelling GNU `tail` takes. That is `--follow` and any prefix of it
 * down to `--f` (with or without `=name` or `=descriptor`), and any single-dash
 * word holding `f` or `F`, which covers `-f` and `-F` bundled with other
 * options (`-qf`, `-fn5`) and the old `-5f` form, and its `+5f` form. Words
 * this refuses that would not follow (`-nf`) are only checked.
 */
const WRITING_OPTIONS: Readonly<Record<string, RegExp>> = {
  find: /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
  rg: /^--(?:pre|pre-glob|hostname-bin)(?:=|$)/,
  tail: /^(?:--f(?:o(?:l(?:l(?:o(?:w)?)?)?)?)?(?:=|$)|-(?!-)[\s\S]*[fF]|\+[\s\S]*[fF])/,
};
/** Commands whose options include one of those: a word a glob made could be one, so they take no unquoted glob. */
const NO_GLOB = new Set(Object.keys(WRITING_OPTIONS));
const READ_ONLY: ReadonlySet<string> = new Set(GOOGLE_NOTE_READ_ONLY_COMMANDS);
/**
 * The forms the host's RTK rewrite gives the read-only commands (`rtkRewriteCommand`,
 * `packages/ui-sdk/src/server/rtk.ts`; RTK 0.51, review F3), each to the command whose
 * screening its arguments get: `rtk grep`, `rtk rg`, `rtk ls`, `rtk wc` and `rtk find`
 * pass theirs on, `rtk grep` possibly to ripgrep, so it is screened as `rg`; `rtk read`
 * is `cat`, `head` and `tail`. Every other `rtk` subcommand may write.
 */
const RTK_READ_ONLY: ReadonlyMap<string, string> = new Map([
  ["grep", "rg"],
  ["rg", "rg"],
  ["ls", "ls"],
  ["wc", "wc"],
  ["find", "find"],
  ["read", "read"],
]);
/** The options `rtk read --help` lists, each of which only reads; any other option word may not. */
const RTK_READ_OPTION =
  /^(?:-[nlmh]|--(?:line-numbers|level|max-lines|head-lines|tail-lines|ultra-compact|skip-env|help)(?:=.*)?)$/;

interface ShellWord {
  text: string;
  /** An unquoted `*`, `?` or `[`: the shell may replace it with file names. */
  glob: boolean;
}

/**
 * The simple commands of `command`, each as its words after quote removal,
 * split at pipes, `;`, `&&`, `||` and line breaks. Null for anything else the
 * shell would read: a redirection, a variable, a command substitution, a
 * subshell or group, a background job, a comment, an unclosed quote, and a
 * backslash before a line break anywhere, quoted or not (review F1): Bash
 * removes the pair even inside double quotes, so a word could run as other
 * than it is read. Quote removal follows Bash's exactly for what is left:
 * single quotes keep everything, a backslash in double quotes drops only
 * before `"`, `\`, `$` and a backtick, and `$'...'` and `$"..."` are refused with
 * every `$`. Whatever it does not model is not read-only.
 */
function shellCommands(command: string): ShellWord[][] | null {
  if (command.includes("\\\n")) return null;
  const commands: ShellWord[][] = [];
  let words: ShellWord[] = [],
    word: ShellWord | null = null;
  const take = () => {
    if (word) words.push(word);
    word = null;
  };
  const split = () => {
    take();
    if (words.length) commands.push(words);
    words = [];
  };
  const add = (text: string, glob = false) => {
    word ??= { text: "", glob: false };
    word.text += text;
    word.glob ||= glob;
  };
  for (let at = 0; at < command.length; at++) {
    const char = command[at]!;
    if (char === "'") {
      const end = command.indexOf("'", at + 1);
      if (end < 0) return null;
      add(command.slice(at + 1, end));
      at = end;
    } else if (char === '"') {
      let end = at + 1;
      let inner = "";
      for (; end < command.length && command[end] !== '"'; end++) {
        const next = command[end]!;
        if (next === "$" || next === "`") return null;
        if (next === "\\" && end + 1 < command.length) {
          const escaped = command[++end]!;
          inner += '"\\$`'.includes(escaped) ? escaped : `\\${escaped}`;
        } else inner += next;
      }
      if (end >= command.length) return null;
      add(inner);
      at = end;
    } else if (char === "\\") {
      if (at + 1 >= command.length) return null;
      add(command[++at]!);
    } else if (char === "\n" || char === ";") split();
    else if (char === "|") {
      if (command[at + 1] === "&") return null;
      if (command[at + 1] === "|") at++;
      split();
    } else if (char === "&") {
      if (command[at + 1] !== "&") return null;
      at++;
      split();
    } else if (char === " " || char === "\t") take();
    else if ("<>()`${}#".includes(char)) return null;
    else add(char, "*?[".includes(char));
  }
  split();
  return commands;
}

/**
 * Whether a shell command cannot write anything (#6028, ruling O1): one or
 * more simple commands, each a command of `GOOGLE_NOTE_READ_ONLY_COMMANDS`, or
 * the form the host's RTK rewrite gives one (`RTK_READ_ONLY`, review F3),
 * joined only by pipes, `;`, `&&`, `||` or line breaks, with none of the
 * options that run a program, write a file or never end (`WRITING_OPTIONS`,
 * #6055), and nothing else the shell reads (`shellCommands`). Anything it
 * cannot show this of may write into the brain.
 */
export function readOnlyShell(command: string): boolean {
  const commands = shellCommands(command);
  return (
    commands !== null &&
    commands.length > 0 &&
    commands.every((words) => {
      const rtk = words[0]?.text === "rtk";
      const name = words[rtk ? 1 : 0];
      if (!name || name.glob) return false;
      const runs = rtk
        ? RTK_READ_ONLY.get(name.text)
        : READ_ONLY.has(name.text)
          ? name.text
          : undefined;
      if (!runs) return false;
      const args = words.slice(rtk ? 2 : 1);
      if (runs === "read")
        return args.every((word) => !word.text.startsWith("-") || RTK_READ_OPTION.test(word.text));
      const writing = WRITING_OPTIONS[runs];
      return (
        !(writing && args.some((word) => writing.test(word.text))) &&
        !(NO_GLOB.has(runs) && args.some((word) => word.glob))
      );
    })
  );
}

/** A text cut to `chars` UTF-16 units, never between the halves of a surrogate pair. */
function cut(value: string, chars: number): string {
  if (value.length <= chars) return value;
  const end = chars > 0 && /[\uD800-\uDBFF]/.test(value[chars - 1]!) ? chars - 1 : chars;
  return value.slice(0, end);
}

/**
 * The card's preview of a write (review F6): its fields as written, in
 * order, up to `GOOGLE_NOTE_LIMITS` (characters and fields); `omitted`
 * counts the characters past the bound. A write with no field of its own
 * (only a path) shows the path.
 */
export function notePreview(write: Pick<NoteWrite, "parts" | "path">): {
  preview: NotePart[];
  omitted: number;
} {
  const parts = write.parts.length
    ? write.parts
    : write.path
      ? [{ field: "path", text: write.path }]
      : [];
  const preview: NotePart[] = [];
  let room: number = GOOGLE_NOTE_LIMITS.previewChars,
    omitted = 0;
  for (const part of parts) {
    if (preview.length >= GOOGLE_NOTE_LIMITS.previewParts || room === 0) {
      omitted += part.text.length;
      continue;
    }
    const shown = cut(part.text, room);
    omitted += part.text.length - shown.length;
    room -= shown.length;
    preview.push({ field: cut(part.field, GOOGLE_NOTE_LIMITS.fieldChars) || "text", text: shown });
  }
  return { preview, omitted };
}

// ------------------------------------------------------------ the source line

/**
 * The source line (#5126; ruling 7, Nov 30 Q15), the only place a note may
 * carry Gmail ids, on its own line at the end of the note:
 *
 * `Source: Gmail, <sender's display name>, <YYYY-MM-DD>, "<subject>", thread <threadId>, message <message id>, <viewUrl>`
 *
 * `Source: Gmail` and the thread are required; the display name, the date,
 * the subject, the message and the web link are each optional, in that
 * order. The display name holds no address and no double quote, and the
 * subject follows the display name's rule (#5612 item 40): it holds no
 * address. The web link is one a read result's message could carry as
 * `view_url` (`isGmailWebLink`, #5612 item 39): Gmail's own origin, URL
 * characters only (no quote, no angle bracket), every escape well formed, and
 * no address, so a link that holds one (a draft's does) is left out. An
 * address is judged by `holdsAddress`
 * (`@schlessera/brain-common/internal/google-operations`), in every encoding
 * and nesting, the same judge `isGmailWebLink` uses, so the two never
 * disagree about an address. A note may end with more than one.
 * `GOOGLE_NOTE_SOURCE_LINE` is the format as the brief states it.
 */
const SOURCE_LINE =
  /^Source: Gmail(?:, (?!\d{4}-\d{2}-\d{2}(?:,|$))(?<sender>[^",\n][^"\n]{0,255}?))?(?:, (?<date>\d{4}-\d{2}-\d{2}))?(?:, "(?<subject>[^\n]{0,512})")?, thread (?<thread>[0-9a-f]{1,32})(?:, message (?<message>[0-9a-f]{1,32}))?(?:, (?<url>https:\/\/mail\.google\.com\/\S{0,2000}))?$/;
/** A line that means to be a source line: it starts with the format's opening words, in any case. */
const SOURCE_INTENT = /^\s*source\s*:\s*gmail\b/i;

type SourceProblem = "format" | "address" | "date" | "placement";
interface SourceLines {
  lines: Set<number>;
  problem: SourceProblem | null;
}

function validDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** Which lines of `text` are valid source lines, and the first thing wrong with one that means to be. */
function sourceLines(lines: readonly string[]): SourceLines {
  const found = new Set<number>();
  let problem: SourceProblem | null = null;
  lines.forEach((line, index) => {
    if (!SOURCE_INTENT.test(line)) return;
    const match = SOURCE_LINE.exec(line.trim());
    const groups = match?.groups;
    if (!groups) {
      problem ??= "format";
      return;
    }
    // The one judge of an address in any encoding, the one a read result's view_url passed (#5612); the
    // subject follows the display name's rule (#5612 item 40).
    if ([groups.sender, groups.subject, groups.url].some((value) => value && holdsAddress(value))) {
      problem ??= "address";
      return;
    }
    // The link holds only what a read result's view_url may (#5612 item 39): no quote or angle bracket, no broken escape.
    if (groups.url && !isGmailWebLink(groups.url)) {
      problem ??= "format";
      return;
    }
    if (groups.date && !validDate(groups.date)) {
      problem ??= "date";
      return;
    }
    found.add(index);
  });
  // At the end: after the first source line, only blank lines and other source lines.
  const first = Math.min(...found);
  if (
    found.size > 0 &&
    lines.some((line, index) => index > first && !found.has(index) && line.trim() !== "")
  )
    problem ??= "placement";
  return { lines: found, problem };
}

// ------------------------------------------------------------ never in a note

/** Header lines only a raw message carries: two distinct ones at line starts are a raw header block. */
const RAW_HEADERS = [
  "mime-version",
  "content-type",
  "content-transfer-encoding",
  "content-disposition",
  "received",
  "x-received",
  "dkim-signature",
  "arc-seal",
  "arc-message-signature",
  "arc-authentication-results",
  "authentication-results",
  "return-path",
  "delivered-to",
  "message-id",
  "x-gm-message-state",
  "x-google-smtp-source",
  "x-gm-features",
];
const HEADER_LINE = /^\s*([A-Za-z][A-Za-z0-9-]{1,40}):[ \t]/;
/** Gmail's metadata fields by name, as the API and this host's payloads spell them. */
const METADATA_NAMES =
  "labelIds|historyId|internalDate|attachmentIds?|label_ids|history_id|internal_date|attachment_ids?";
/**
 * One of them as a field (review F7): a `key: value` or `key = value` line,
 * also indented, quoted or in a list; a quoted JSON or YAML key anywhere; an
 * object's key after `{` or `,`. Prose that names one is the owner's.
 */
const METADATA_FIELD = new RegExp(
  `^[ \\t]*(?:>[ \\t]*)*(?:[-*+][ \\t]+)?["']?(?:${METADATA_NAMES})["']?[ \\t]*[:=]` +
    `|["'](?:${METADATA_NAMES})["'][ \\t]*:|[{,][ \\t]*(?:${METADATA_NAMES})[ \\t]*:`,
  "im",
);
/** A Gmail user label id. */
const USER_LABEL_ID = /(?<![A-Za-z0-9_])Label_[0-9]{1,24}(?![A-Za-z0-9_])/;
/** Tokens shaped like a Gmail thread or message id (eight or more hex digits), or a draft id. */
const ID_TOKEN = /(?<![0-9A-Za-z])(?:[0-9A-Fa-f]{8,32}|[A-Za-z][-:]?[0-9]{6,24})(?![0-9A-Za-z])/g;

function rawHeaders(lines: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const line of lines) {
    const name = HEADER_LINE.exec(line)?.[1]?.toLowerCase();
    if (name && RAW_HEADERS.includes(name)) seen.add(name);
  }
  return seen.size >= 2;
}

// ------------------------------------------------------------ the verdict

/** What the chat's record holds, as the check reads it. */
export interface NoteRecord {
  ids: ReadonlySet<string>;
  /** The windows of each body kept under the current version ({@link NOTE_WINDOW_VERSION}). */
  bodies: readonly Uint8Array[];
  /** The windows of each body kept under version 1, before #5612 item 38. */
  v1Bodies?: readonly Uint8Array[];
}

type NoteVerdict =
  | { kind: "clean" }
  /** Never in a note: refused with the guidance, no card. */
  | { kind: "refuse"; message: string }
  /** It repeats Google text from this chat: `words` of it, in runs of at least the threshold. */
  | { kind: "copy"; words: number };

/** Why a write never enters a note, as its refusal opens. */
const REFUSALS = {
  headers: "This write carries raw message headers, which never enter a note.",
  metadata: `This write carries ${GOOGLE_NOTE_METADATA}, which never enters a note.`,
  id: "This write carries a Gmail id from this chat outside a source line.",
  format: "This write has a Gmail source line Brain cannot read.",
  address:
    "This write has a Gmail source line holding an address; its display name, subject and web link must hold none, so leave such a link out and the address out of the name and the subject.",
  date: "This write has a Gmail source line whose date is not a calendar date.",
  placement: "This write has a Gmail source line that is not at the end of what it writes.",
} as const;

/** A refusal of what never enters a note: why, then, for a shell command, the rule's reach over the shell (#6028), then the guidance. */
const refusal = (kind: keyof typeof REFUSALS, shell: boolean) =>
  `${REFUSALS[kind]} ${shell ? `${GOOGLE_NOTE_SHELL_GUIDANCE} ` : ""}${GOOGLE_NOTE_NOTHING_WRITTEN} ${GOOGLE_NOTE_GUIDANCE}`;

/** Which of `words` lie in a window one of the bodies also holds (1) and which not (0), each set of bodies hashed under its own version. */
function coveredWords(
  words: readonly string[],
  sets: readonly (readonly [NoteWindowVersion, readonly Uint8Array[]])[],
): Uint8Array {
  const covered = new Uint8Array(words.length);
  if (words.length < GOOGLE_NOTE_RUN_WORDS) return covered;
  for (const [version, bodies] of sets) {
    if (bodies.length === 0) continue;
    const starts = new Map<string, number[]>();
    for (let at = 0; at + GOOGLE_NOTE_RUN_WORDS <= words.length; at++) {
      const key = windowPrint(words, at, version).toString("hex");
      const list = starts.get(key);
      if (list) list.push(at);
      else starts.set(key, [at]);
    }
    for (const body of bodies) {
      const view = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
      for (let offset = 0; offset + PRINT_BYTES <= view.length; offset += PRINT_BYTES) {
        const hits = starts.get(view.toString("hex", offset, offset + PRINT_BYTES));
        if (!hits) continue;
        for (const at of hits) covered.fill(1, at, at + GOOGLE_NOTE_RUN_WORDS);
        starts.delete(view.toString("hex", offset, offset + PRINT_BYTES));
      }
    }
  }
  return covered;
}

/** How many of `bits` from `from` up to `to` are set. */
function countOf(bits: Uint8Array, from = 0, to = bits.length): number {
  let count = 0;
  for (let at = from; at < to; at++) count += bits[at]!;
  return count;
}

/**
 * How far two readings of one write may differ, in words added or dropped,
 * before the rest between their first and last difference is counted as one
 * stretch: it bounds the alignment's work.
 */
const READING_EDITS = 256;

/**
 * Where two readings of one write hold the same word, as pairs of positions
 * in order: their common start and end, and between them a longest common
 * run of words (Myers' greedy diff) within {@link READING_EDITS} edits. Past
 * that bound nothing between them is paired.
 */
function sameWords(a: readonly string[], b: readonly string[]): [number, number][] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let endA = a.length,
    endB = b.length;
  while (endA > head && endB > head && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const pairs: [number, number][] = [];
  for (let at = 0; at < head; at++) pairs.push([at, at]);
  const n = endA - head,
    m = endB - head;
  const limit = Math.min(n + m, READING_EDITS);
  // V[k] is the furthest position in `a` a path of d edits reaches on diagonal k (x - y = k).
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  const fromAbove = (row: Int32Array, d: number, k: number) =>
    k === -d || (k !== d && row[offset + k - 1]! < row[offset + k + 1]!);
  let edits = -1;
  for (let d = 0; n > 0 && m > 0 && d <= limit && edits < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = fromAbove(v, d, k) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[head + x] === b[head + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        edits = d;
        break;
      }
    }
  }
  const middle: [number, number][] = [];
  if (edits >= 0) {
    let x = n,
      y = m;
    for (let d = edits; d > 0; d--) {
      const row = trace[d]!;
      const k = x - y;
      const from = fromAbove(row, d, k) ? k + 1 : k - 1;
      const fromX = row[offset + from]!;
      const fromY = fromX - from;
      while (x > fromX && y > fromY) middle.push([head + --x, head + --y]);
      x = fromX;
      y = fromY;
    }
    while (x > 0 && y > 0) middle.push([head + --x, head + --y]);
  }
  pairs.push(...middle.reverse());
  for (let at = 0; endA + at < a.length; at++) pairs.push([endA + at, endB + at]);
  return pairs;
}

/**
 * How many words of one write two readings of it cover together: a word both
 * readings hold counts once when either covers it, and where they read the
 * write differently (around an escape only one version decodes), the
 * reading that covers more of that stretch counts.
 */
function coveredTogether(
  a: readonly string[],
  coveredA: Uint8Array,
  b: readonly string[],
  coveredB: Uint8Array,
): number {
  let total = 0,
    nextA = 0,
    nextB = 0;
  for (const [atA, atB] of sameWords(a, b)) {
    total +=
      Math.max(countOf(coveredA, nextA, atA), countOf(coveredB, nextB, atB)) +
      (coveredA[atA]! | coveredB[atB]!);
    nextA = atA + 1;
    nextB = atB + 1;
  }
  return total + Math.max(countOf(coveredA, nextA, a.length), countOf(coveredB, nextB, b.length));
}

/**
 * How many words of `texts`, read as one run, repeat a body of the record.
 * Its current words are compared with every body, each under its own
 * version. Where version 1 bodies remain, its version 1 words are compared
 * with them too (#5612 item 38), so they match all they matched before; each
 * copied word counts once, whichever reading matched it (`coveredTogether`).
 */
function copiedIn(texts: readonly string[], record: NoteRecord): number {
  const v1 = record.v1Bodies ?? [];
  const words = texts.flatMap((text) => noteWords(text));
  const current = coveredWords(words, [
    [NOTE_WINDOW_VERSION, record.bodies],
    [1, v1],
  ]);
  if (v1.length === 0) return countOf(current);
  const first = texts.flatMap((text) => noteWords(text, 1));
  return coveredTogether(first, coveredWords(first, [[1, v1]]), words, current);
}

/**
 * The rule on one write's texts, against the chat's record. What never enters
 * a note is checked text by text; a copy is looked for across all of `write`
 * in order, so a mail split over one write's fields (a capture's title and
 * content, a multi-edit's edits, a staged change's files) still counts, and
 * in each of `alone` on its own (a module tool's keys, #5612).
 */
export function judgeNoteWrite(
  write: readonly string[],
  record: NoteRecord,
  alone: readonly string[] = [],
  shell = false,
): NoteVerdict {
  for (const value of [...write, ...alone]) {
    const lines = value.split(/\r\n|\r|\n/);
    if (rawHeaders(lines)) return { kind: "refuse", message: refusal("headers", shell) };
    if (METADATA_FIELD.test(value) || USER_LABEL_ID.test(value))
      return { kind: "refuse", message: refusal("metadata", shell) };
    const sources = sourceLines(lines);
    if (sources.problem) return { kind: "refuse", message: refusal(sources.problem, shell) };
    const outside = lines.filter((_line, index) => !sources.lines.has(index)).join("\n");
    for (const token of outside.match(ID_TOKEN) ?? []) {
      if (record.ids.has(idPrint(token))) return { kind: "refuse", message: refusal("id", shell) };
    }
  }
  const copied = [write, ...alone.map((value) => [value])].reduce(
    (sum, texts) => sum + copiedIn(texts, record),
    0,
  );
  return copied > 0 ? { kind: "copy", words: copied } : { kind: "clean" };
}
