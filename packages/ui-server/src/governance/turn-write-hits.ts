/**
 * `brain_search` grep and semantic grep hits in documents this turn wrote
 * (#6026). The modes read canonical brain data only, so a hit raises no
 * input to review, except in a document the turn itself wrote: that one
 * carries the review state of the inputs the turn held when it wrote it.
 * Clean when those are all accepted (or there were none); otherwise the hit
 * is an input of each of their sources, reviewable with them, never clean.
 *
 * A write with a path the call names (a file tool's path, `brain_update`,
 * `brain_archive`, the path `brain_add` returns) is attributed to that path.
 * Any other call that is not known to be read-only (a shell, an unknown or
 * third-party tool) may have written anything, so its snapshot applies to
 * every hit after it. Taint carried across turns is out of scope: a document
 * an earlier turn wrote is canonical.
 */
import { posix } from "node:path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";

/** A call's tool name without the brain servers' MCP prefixes. */
function bare(tool: string): string {
  return tool.replace(/^mcp__brain(?:-ui)?__/, "");
}

/** Tools known to write nothing in the brain, by their bare names. */
const READ_ONLY = new Set([
  "Read",
  "Grep",
  "Glob",
  "LS",
  "NotebookRead",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "read_file",
  "grep",
  "find",
  "ls",
  "fetch_content",
  "web_search",
  "get_search_content",
  "source_check",
  "brain_read",
  "brain_read_base",
  "brain_read_many",
  "brain_search",
  "brain_context",
  "brain_list",
  "brain_graph",
  "read_attachment",
  "reference_read",
  "query_activity",
  "inbox_list",
  "inbox_get",
  "show_block",
  "ask_user",
  "ask_user_list",
  "ask_user_rank",
  "ask_user_form",
  "get_current_location",
  // Writes only the host secret store, outside the brain root (#5703).
  "request_secret",
  // Session exports (#2778) go to the host's private store and turn temp, both outside the brain root.
  "session_export",
  "session_export_fetch",
]);

/** Writers and the input key naming the one path they write. */
const PATH_WRITERS: Record<string, string> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
  write_file: "path",
  edit_file: "path",
  brain_update: "path",
  brain_archive: "path",
};

/** Whether a call is `brain_search` in grep or semantic-grep mode. */
export function isLineSearchCall(tool: string, input: unknown): boolean {
  if (bare(tool) !== "brain_search" || !input || typeof input !== "object") return false;
  const mode = (input as Record<string, unknown>).mode;
  return mode === "grep" || mode === "semantic-grep";
}

/**
 * The brain-relative path a write names, or null when it names none inside
 * the brain. Relative paths resolve against the brain; `..` never leaves it.
 */
function brainPath(path: string, roots: readonly string[]): string | null {
  let relative: string;
  if (path.startsWith("/")) {
    const absolute = posix.normalize(path);
    const root = roots.find((r) => isWithin(r, absolute, { includeRoot: false }));
    if (!root) return null;
    relative = absolute.slice(root.replace(/\/$/, "").length + 1);
  } else relative = posix.normalize(path);
  relative = relative.replace(/^\.\//, "").replace(/\/$/, "");
  return relative && relative !== "." && !relative.startsWith("../") ? relative : null;
}

/**
 * The text blocks of a call's result as the backends report it: the text
 * itself, or the `text` of each block of an MCP content list (bare or under
 * `content`), which Claude's hook passes on as JSON.
 */
function resultTexts(output: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return [output];
  }
  const blocks = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { content?: unknown }).content)
      ? (parsed as { content: unknown[] }).content
      : null;
  if (!blocks) return [output];
  return blocks.flatMap((block) =>
    block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
      ? [(block as { text: string }).text]
      : [],
  );
}

/** A result text as a JSON object, or null. */
function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * What a writer's JSON result says it wrote. The host's application result
 * (`BrainApplicationResult`) lists every committed effect in `changes`, which
 * is then the whole answer (`authoritative`, possibly empty); core's own
 * result names one `path` (`brain_add`'s new note, `brain_archive`'s
 * destination), as does the host's `outcome.path`.
 */
function reportedPaths(output: string): { paths: string[]; authoritative: boolean } {
  const paths: string[] = [];
  let authoritative = false;
  for (const text of resultTexts(output)) {
    const object = jsonObject(text);
    if (!object) continue;
    if (Array.isArray(object.changes)) {
      authoritative = true;
      for (const change of object.changes) {
        const path =
          change && typeof change === "object" ? (change as { path?: unknown }).path : null;
        if (typeof path === "string") paths.push(path);
        else authoritative = false;
      }
    }
    const outcome = object.outcome;
    for (const path of [
      object.path,
      outcome && typeof outcome === "object" ? (outcome as { path?: unknown }).path : null,
    ])
      if (typeof path === "string") paths.push(path);
  }
  return { paths, authoritative };
}

/** Writers whose result names where they wrote: without it, where they wrote is unknown. */
const REPORTED_WRITERS = new Set(["brain_add", "brain_archive", "apply_staged_changes"]);

/**
 * Whether a line-mode result shows a hit in `path`. A structured result is
 * read by its `matches` and `passages` paths alone, never their text. Pi's
 * text is read by its row prefixes: `path:line:` and `path-line-` rows, and
 * `- path:start-end [` or `- path [` passage heads. A result in neither form
 * shows `path` wherever it contains it.
 */
function showsPath(texts: readonly string[], path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const row = new RegExp(
    `^(?:${escaped}(?::[0-9]+:|-[0-9]+-)|- ${escaped}(?::[0-9]+-[0-9]+)? \\[)`,
  );
  return texts.some((text) => {
    const object = jsonObject(text);
    if (object && (Array.isArray(object.matches) || Array.isArray(object.passages))) {
      const hits = [
        ...(Array.isArray(object.matches) ? object.matches : []),
        ...(Array.isArray(object.passages) ? object.passages : []),
      ];
      return hits.some(
        (hit) =>
          !hit ||
          typeof hit !== "object" ||
          typeof (hit as { path?: unknown }).path !== "string" ||
          (hit as { path: string }).path === path,
      );
    }
    if (object) return text.includes(path) || text.includes(JSON.stringify(path).slice(1, -1));
    return text.split("\n").some((line) => row.test(line));
  });
}

/**
 * Whether a line-mode result shows any line or passage: false only for a
 * structured result whose `matches` and `passages` are empty, or pi's text
 * saying it found none. Anything it cannot read shows hits.
 */
function showsHits(output: string): boolean {
  const texts = resultTexts(output);
  if (texts.length === 0) return true;
  return texts.some((text) => {
    const object = jsonObject(text);
    if (object && (Array.isArray(object.matches) || Array.isArray(object.passages)))
      return [object.matches, object.passages].some((list) => Array.isArray(list) && list.length);
    // Pi's text without hits: its warnings (`> …`), then the line saying so.
    const lines = text.split("\n");
    const none = lines.at(-1) === "No matches found." || lines.at(-1) === "No passages found.";
    return !(none && lines.slice(0, -1).every((line) => line.startsWith("> ")));
  });
}

/** What one turn wrote and the inputs it held each time, in memory for the turn. */
export function createTurnWrites(roots: readonly string[]) {
  /** Brain-relative path → the occurrences held at each write of it. */
  const written = new Map<string, Set<string>>();
  /** Held occurrences at each call that may have written any path. */
  const anywhere = new Set<string>();
  let unattributed = false;
  /** Calls that may write and have begun without a result yet: any document, holding whatever the chat holds. */
  const inflight = new Set<string>();
  const hold = (into: Set<string>, held: readonly string[]) => {
    for (const id of held) into.add(id);
  };
  return {
    /**
     * Note a completed call. `held` reads the occurrences in the turn's
     * scope now, after the call's own were recorded; it is read only for a
     * call that may have written.
     */
    /**
     * Note a call that may write as it begins: until its result says what it
     * wrote, it may have written any document, holding everything the chat
     * holds by then, its own input included. A result recorded meanwhile (a
     * concurrent search) sees it so.
     */
    begin(id: string, tool: string): void {
      if (!READ_ONLY.has(bare(tool))) inflight.add(id);
    },
    /** A call proven never to have run (the backend's own denial) wrote nothing. */
    settle(id: string): void {
      inflight.delete(id);
    },
    observe(
      id: string,
      tool: string,
      input: unknown,
      output: string,
      held: () => readonly string[],
    ): void {
      const name = bare(tool);
      inflight.delete(id);
      if (READ_ONLY.has(name)) return;
      const key = PATH_WRITERS[name];
      const named =
        key && input && typeof input === "object"
          ? (input as Record<string, unknown>)[key]
          : undefined;
      // Only a known writer's own contract narrows what it wrote: another
      // tool's output proves nothing about its effects, whatever it prints.
      const known = key !== undefined || REPORTED_WRITERS.has(name);
      const reported = known ? reportedPaths(output) : { paths: [], authoritative: false };
      const raws = [...(typeof named === "string" ? [named] : []), ...reported.paths];
      const snapshot = held();
      // Unknown targets: any other tool, a call naming no path, or a mover
      // (`brain_archive`), creator (`brain_add`) or staged apply whose result
      // did not say where it wrote. A host result's `changes` list is
      // complete, even when empty. A named path outside the brain writes no
      // document.
      if (
        !known ||
        (!reported.authoritative &&
          (raws.length === 0 || (REPORTED_WRITERS.has(name) && reported.paths.length === 0)))
      ) {
        unattributed = true;
        hold(anywhere, snapshot);
      }
      for (const raw of raws) {
        const path = brainPath(raw, roots);
        if (path === null) continue;
        let set = written.get(path);
        if (!set) written.set(path, (set = new Set()));
        hold(set, snapshot);
      }
    },
    /**
     * The occurrences held when the turn wrote any document a line-mode
     * result shows: every written path that occurs in the output, plus every
     * unattributed write's. Empty when the result shows no document this
     * turn wrote.
     */
    heldFor(output: string, heldNow: () => readonly string[]): string[] {
      const held = new Set<string>();
      if (!showsHits(output)) return [];
      if (unattributed) hold(held, [...anywhere]);
      if (inflight.size) hold(held, heldNow());
      const texts = resultTexts(output);
      for (const [path, ids] of written) if (showsPath(texts, path)) hold(held, [...ids]);
      return [...held];
    },
  };
}
