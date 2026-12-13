/**
 * `brain search --mode grep|semantic-grep` and `brain_search`'s same modes
 * (#6026): line-level answers from canonical brain data, where the other
 * modes return ranked documents.
 *
 * Both modes read exactly the documents the index covers: its markdown rows
 * under the same filters as the other modes (archived only on request), so
 * the excluded directories (`workspaces/`, the scratch area and the rest of
 * `exclude.dirs`) are never searched. `grep` reads each indexed document's
 * file at its indexed path under the root, so in a turn with a data tree it
 * reads that tree, including the turn's applied changes. `semantic-grep`
 * returns the indexed chunks nearest the query, each with its source lines.
 */
import type { Database } from "bun:sqlite";
import { readFileSync } from "fs";
import { join } from "path";

import { CHUNKER_VERSION, lineIndex } from "./chunker.js";
import { hasDocumentsColumn } from "./db.js";
import { GREP_CONTEXT_LINES, GREP_LINE_CHARS, PASSAGE_CHARS } from "./read-schemas.js";
import { safeResolve } from "./safe-path.js";
import {
  buildFilters,
  embedSearchQuery,
  vectorLaneUnavailable,
  type SearchDeps,
} from "./search-engine.js";
import type { SearchOptions } from "./types.js";

/** The modes that answer with lines or passages instead of documents. */
export const LINE_SEARCH_MODES = ["grep", "semantic-grep"] as const;
export type LineSearchMode = (typeof LINE_SEARCH_MODES)[number];

/** Whether `mode` is one of {@link LINE_SEARCH_MODES}. */
export function isLineSearchMode(mode: unknown): mode is LineSearchMode {
  return (LINE_SEARCH_MODES as readonly unknown[]).includes(mode);
}

/** One matching line of one indexed document. */
export interface GrepMatch {
  /** The document's path, as indexed. */
  path: string;
  /** The matching line's number in the file, from 1 (frontmatter included). */
  line: number;
  /** The matching line, cut around the match to at most {@link GREP_LINE_CHARS} plus `…` marks. */
  text: string;
  /** Up to {@link GREP_CONTEXT_LINES} lines before it, each cut to {@link GREP_LINE_CHARS}. */
  before: string[];
  /** Up to {@link GREP_CONTEXT_LINES} lines after it, each cut the same way. */
  after: string[];
}

/** One indexed chunk near the query. */
export interface Passage {
  path: string;
  /** The section the chunk comes from, as `chunks` in `brain search --chunks` names it. */
  heading: string;
  /**
   * The chunk's first and last line in the file, from 1 (frontmatter
   * included). Null when the index does not record them and the chunk's
   * text is not found once in the indexed body, or when the file on disk no
   * longer ends with that body.
   */
  start_line: number | null;
  end_line: number | null;
  /** Vector similarity, `1 / (1 + distance)`; higher is better. */
  score: number;
  /** The chunk's text, cut to {@link PASSAGE_CHARS} with a trailing `…`. */
  content: string;
}

/** The filters the line modes honour; ranking options (`sort`, `rerank`, `chunks`) do not apply. */
export type LineSearchOptions = Pick<
  SearchOptions,
  | "type"
  | "tag"
  | "relevance"
  | "status"
  | "includeArchived"
  | "updatedSince"
  | "updatedBefore"
  | "deadlineFrom"
  | "deadlineTo"
  | "paths"
> & {
  query: string;
  mode: LineSearchMode;
  /** `grep` only: the query is a JavaScript regular expression, not a literal. */
  regex?: boolean;
  /** Only non-markdown assets: refused, since both modes read markdown text alone. */
  assetsOnly?: boolean;
  /** At most this many lines (`grep`) or passages (`semantic-grep`). */
  limit: number;
};

interface LineSearchDeps extends Pick<
  SearchDeps,
  "embeddings" | "withheldEmbeddings" | "queryTimeoutMs"
> {
  /** The brain root the index describes: `grep` reads files and `semantic-grep` places lines under it. */
  root: string;
}

export type LineSearchResponse =
  | { mode: "grep"; matches: GrepMatch[]; warnings: string[] }
  | { mode: "semantic-grep"; passages: Passage[]; warnings: string[] };

/** A request the line modes refuse before searching: an empty query, a bad regex, `assetsOnly`. */
export class LineSearchInputError extends Error {}

/** Grep or semantic grep over the index's markdown documents (see the module comment). */
export async function lineSearch(
  db: Database,
  opts: LineSearchOptions,
  deps: LineSearchDeps,
): Promise<LineSearchResponse> {
  if (!opts.query) throw new LineSearchInputError(`${opts.mode} needs a query`);
  if (opts.assetsOnly)
    throw new LineSearchInputError(
      `${opts.mode} reads markdown documents only; assets_only does not apply`,
    );
  if (opts.regex && opts.mode !== "grep")
    throw new LineSearchInputError("regex applies to mode grep only");
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1)
    throw new LineSearchInputError("limit must be a whole number of 1 or more");
  if (opts.mode === "grep") return { mode: "grep", ...grep(db, opts, deps.root) };
  return { mode: "semantic-grep", ...(await passages(db, opts, deps)) };
}

/** A function returning the first match's offset and length in a line, or null. */
function matcher(query: string, regex: boolean): (line: string) => [number, number] | null {
  if (!regex) {
    return (line) => {
      const at = line.indexOf(query);
      return at === -1 ? null : [at, query.length];
    };
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(query);
  } catch (e) {
    throw new LineSearchInputError(`invalid regular expression: ${(e as Error).message}`);
  }
  return (line) => {
    const found = pattern.exec(line);
    return found ? [found.index, found[0].length] : null;
  };
}

/** `text` sliced at code-unit offsets, moved inward so no surrogate pair is split. */
function sliceWhole(text: string, start: number, end: number): string {
  const low = (i: number) => i > 0 && i < text.length && /[\uDC00-\uDFFF]/.test(text[i]!);
  if (low(start)) start++;
  if (low(end)) end--;
  return text.slice(start, end);
}

/** A line cut to at most `GREP_LINE_CHARS`, keeping the span at `at` in view. */
function clipLine(line: string, at = 0, length = 0): string {
  if (line.length <= GREP_LINE_CHARS) return line;
  const lead = Math.min(60, Math.max(0, GREP_LINE_CHARS - length));
  const start = Math.max(0, Math.min(at - lead, line.length - GREP_LINE_CHARS));
  const end = start + GREP_LINE_CHARS;
  return (start > 0 ? "…" : "") + sliceWhole(line, start, end) + (end < line.length ? "…" : "");
}

/** The document filters of a line search, as the other modes read them. */
function filterOptions(opts: LineSearchOptions): SearchOptions {
  const { query: _query, mode: _mode, regex: _regex, limit: _limit, ...filters } = opts;
  return filters;
}

/** The indexed markdown documents matching the filters, in path order. */
function indexedDocuments(db: Database, opts: LineSearchOptions): string[] {
  const filters = buildFilters(filterOptions(opts));
  return (
    db
      .prepare(
        `SELECT d.path AS path FROM documents d WHERE d.asset_type = 'markdown' ${filters.where} ORDER BY d.path`,
      )
      .all(...filters.params) as { path: string }[]
  ).map((row) => row.path);
}

/**
 * An indexed document's text from its indexed path under `root`, or null
 * when that path does not hold a regular file reached without a link: a
 * document reached through a symlink is not read, so the search never
 * leaves the indexed location.
 */
function readIndexed(root: string, canonicalRoot: string, path: string): string | null {
  const resolved = safeResolve(root, path);
  if (!resolved || resolved !== join(canonicalRoot, path)) return null;
  try {
    return readFileSync(resolved, "utf8");
  } catch {
    return null;
  }
}

function grep(
  db: Database,
  opts: LineSearchOptions,
  root: string,
): { matches: GrepMatch[]; warnings: string[] } {
  const find = matcher(opts.query, opts.regex === true);
  const warnings: string[] = [];
  const matches: GrepMatch[] = [];
  const canonicalRoot = safeResolve(root, ".");
  if (!canonicalRoot) throw new Error("the brain root does not exist");
  let unread = 0;
  let more = false;
  documents: for (const path of indexedDocuments(db, opts)) {
    const text = readIndexed(root, canonicalRoot, path);
    if (text === null) {
      unread++;
      continue;
    }
    const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
    for (let i = 0; i < lines.length; i++) {
      const found = find(lines[i]!);
      if (!found) continue;
      if (matches.length === opts.limit) {
        more = true;
        break documents;
      }
      matches.push({
        path,
        line: i + 1,
        text: clipLine(lines[i]!, found[0], found[1]),
        before: lines.slice(Math.max(0, i - GREP_CONTEXT_LINES), i).map((l) => clipLine(l)),
        after: lines.slice(i + 1, i + 1 + GREP_CONTEXT_LINES).map((l) => clipLine(l)),
      });
    }
  }
  if (unread > 0)
    warnings.push(
      `grep skipped ${unread} indexed document(s) that could not be read at their indexed path`,
    );
  if (more)
    warnings.push(
      `grep stopped at the limit of ${opts.limit} matching lines; more lines match (narrow the query or raise the limit)`,
    );
  return { matches, warnings };
}

interface ChunkRow {
  chunk_id: number;
  path: string;
  heading: string;
  content: string;
  start_line: number | null;
  end_line: number | null;
  chunker_version: number | null;
}

/** The chunk rows for `ids` that pass the filters, with their recorded lines when the schema has them. */
function chunkRows(db: Database, ids: number[], opts: LineSearchOptions): ChunkRow[] {
  const filters = buildFilters(filterOptions(opts));
  const placeholders = ids.map(() => "?").join(",");
  const lined = `c.start_line AS start_line, c.end_line AS end_line, ${
    hasDocumentsColumn(db, "chunker_version") ? "d.chunker_version" : "NULL"
  } AS chunker_version`;
  const query = (columns: string) =>
    db
      .prepare(
        `SELECT c.id AS chunk_id, d.path AS path, c.heading AS heading, c.content AS content, ${columns}
         FROM chunks c JOIN documents d ON d.id = c.document_id
         WHERE c.id IN (${placeholders}) AND d.asset_type = 'markdown' ${filters.where}`,
      )
      .all(...ids, ...filters.params) as ChunkRow[];
  try {
    return query(lined);
  } catch {
    // An index from before the chunk lines (#3683): the same rows, without lines.
    return query("NULL AS start_line, NULL AS end_line, NULL AS chunker_version");
  }
}

/** The lines in a file before its indexed body, when the file still ends with that body. */
function bodyOffset(file: string | null, body: string): number | null {
  if (file === null || !file.endsWith(body)) return null;
  return file.slice(0, file.length - body.length).split("\n").length - 1;
}

/** A chunk's body lines: as recorded by the current chunker, else where its text occurs exactly once in the body. */
function bodyLines(row: ChunkRow, body: string): [number, number] | null {
  if (row.start_line != null && row.end_line != null && row.chunker_version === CHUNKER_VERSION)
    return [row.start_line, row.end_line];
  const at = body.indexOf(row.content);
  if (at === -1 || row.content === "" || body.indexOf(row.content, at + 1) !== -1) return null;
  const lineOf = lineIndex(body);
  return [lineOf(at), lineOf(at + row.content.length - 1)];
}

async function passages(
  db: Database,
  opts: LineSearchOptions,
  deps: LineSearchDeps,
): Promise<{ passages: Passage[]; warnings: string[] }> {
  // Without a usable vector lane this mode degrades as `vector` does: no
  // passages, and the same warning.
  const unavailable = vectorLaneUnavailable(db, deps, "vector");
  if (unavailable !== null) return { passages: [], warnings: [unavailable] };
  const embeddings = deps.embeddings!;
  const queryTimeoutMs = deps.queryTimeoutMs ?? 3_000;
  let embedding: Float32Array;
  try {
    embedding = await embedSearchQuery(embeddings, opts.query, queryTimeoutMs);
  } catch (e) {
    return { passages: [], warnings: [`vector search failed: ${(e as Error).message}`] };
  }
  const bytes = new Uint8Array(embedding.buffer, embedding.byteOffset, embedding.byteLength);

  // As the vector lane: archived and type are KNN-prefiltered, the rest run
  // after, so the candidate window widens when they are present.
  const postFilters = !!(
    opts.tag ||
    opts.relevance ||
    opts.status ||
    opts.paths ||
    opts.updatedSince ||
    opts.updatedBefore ||
    opts.deadlineFrom ||
    opts.deadlineTo
  );
  const knnClauses: string[] = [];
  const knnParams: unknown[] = [];
  if (!opts.includeArchived) knnClauses.push("is_archived = 0");
  if (opts.type) {
    knnClauses.push("doc_type = ?");
    knnParams.push(opts.type);
  }
  const knnWhere = knnClauses.length > 0 ? " AND " + knnClauses.join(" AND ") : "";
  let k = Math.min(Math.max(1, opts.limit * (postFilters ? 10 : 3)), 500);
  let rows: Array<ChunkRow & { score: number }>;
  for (;;) {
    let knn: { chunk_id: number; distance: number }[];
    try {
      knn = db
        .prepare(
          `SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?${knnWhere}`,
        )
        .all(bytes, k, ...(knnParams as string[])) as typeof knn;
    } catch {
      // A vec table without the metadata columns, as the vector lane reads it.
      knn = db
        .prepare(`SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?`)
        .all(bytes, k) as typeof knn;
    }
    const distance = new Map(knn.map((r) => [r.chunk_id, r.distance]));
    rows =
      knn.length === 0
        ? []
        : chunkRows(
            db,
            knn.map((r) => r.chunk_id),
            opts,
          ).map((row) => ({ ...row, score: 1 / (1 + (distance.get(row.chunk_id) ?? Infinity)) }));
    if (rows.length >= opts.limit || knn.length < k || k === 500) break;
    k = Math.min(k * 2, 500);
  }
  rows.sort(
    (a, b) =>
      b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.chunk_id - b.chunk_id),
  );
  rows = rows.slice(0, opts.limit);

  const canonicalRoot = safeResolve(deps.root, ".");
  const bodies = new Map<string, { body: string; offset: number | null }>();
  const placed = (path: string) => {
    let known = bodies.get(path);
    if (!known) {
      const row = db.prepare("SELECT content FROM documents WHERE path = ?").get(path) as {
        content: string;
      } | null;
      const body = row?.content ?? "";
      const file = canonicalRoot ? readIndexed(deps.root, canonicalRoot, path) : null;
      known = { body, offset: row ? bodyOffset(file, body) : null };
      bodies.set(path, known);
    }
    return known;
  };
  return {
    passages: rows.map((row) => {
      const { body, offset } = placed(row.path);
      const lines = offset === null ? null : bodyLines(row, body);
      return {
        path: row.path,
        heading: row.heading,
        start_line: lines ? lines[0] + offset! : null,
        end_line: lines ? lines[1] + offset! : null,
        score: row.score,
        content:
          row.content.length > PASSAGE_CHARS
            ? `${sliceWhole(row.content, 0, PASSAGE_CHARS)}…`
            : row.content,
      };
    }),
    warnings: [],
  };
}
