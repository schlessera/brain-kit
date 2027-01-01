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
import * as fs from "fs";
import { isAbsolute, join, sep } from "path";
import { isWithin } from "@schlessera/brain-common/internal/safe-path";

import { CHUNKER_VERSION, lineIndex } from "./chunker.js";
import { hasDocumentsColumn } from "./db.js";
import { GREP_CONTEXT_LINES, GREP_LINE_CHARS, PASSAGE_CHARS } from "./read-schemas.js";
import { refusedRequest, safeResolve } from "./safe-path.js";
import {
  buildFilters,
  embedSearchQuery,
  vectorLaneUnavailable,
  type SearchDeps,
} from "./search-engine.js";
import type { SearchOptions } from "./types.js";
import { nullable, number, rowShape, text } from "@schlessera/brain-common/internal/sqlite-rows";

const pathRow = rowShape("path", { path: text });
const chunkRow = rowShape<ChunkRow>("chunk", {
  chunk_id: number,
  path: text,
  heading: text,
  content: text,
  start_line: nullable(number),
  end_line: nullable(number),
  chunker_version: nullable(number),
});
/** The cosine distance to a zero vector is NULL: such a chunk is never near. */
const neighbourRow = rowShape("vector match", { chunk_id: number, distance: nullable(number) });
const bodyRow = rowShape("document body", { path: text, content: text });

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
  /** How long a `regex` grep may run; {@link GREP_REGEX_TIMEOUT_MS} when omitted. */
  regexTimeoutMs?: number;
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
  if (opts.mode === "grep")
    return {
      mode: "grep",
      ...(await grep(db, opts, deps.root, deps.regexTimeoutMs ?? GREP_REGEX_TIMEOUT_MS)),
    };
  return { mode: "semantic-grep", ...(await passages(db, opts, deps)) };
}

/** How long a `regex` grep may run before it is stopped and refused. */
const GREP_REGEX_TIMEOUT_MS = 5_000;

/** One matching line as a scan finds it: the file's index, the line from 1, the match's offset and length. */
type ScanHit = [file: number, line: number, at: number, length: number];

/**
 * A regular file's text, or null when it is not one, cannot be read, or the
 * descriptor opened is not the file at `file` (a canonical path). It is
 * opened non-blocking, without following a final link, and checked on the
 * open descriptor: its type, and where it really is (`/proc/self/fd`, where
 * the platform has it), so neither a special file (a FIFO) nor a link or a
 * directory swapped in on the way since the path was resolved can make it
 * read something else under this path. Self-contained: its source also runs
 * in a worker, with `fs` passed in.
 */
function readRegularFile(fs: typeof import("fs"), file: string): string | null {
  let fd: number | undefined;
  try {
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | (O_NOFOLLOW ?? 0));
    if (!fs.fstatSync(fd).isFile()) return null;
    let where: string;
    try {
      where = fs.realpathSync(`/proc/self/fd/${fd}`);
    } catch {
      if (fs.lstatSync(file).isSymbolicLink()) return null;
      where = fs.realpathSync(file);
    }
    return where === file ? fs.readFileSync(fd, "utf8") : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Scan files for the first `limit + 1` matching lines, in file then line
 * order. Its source also runs in a worker, so it builds its own matcher.
 * In-process callers can collect context while this file's lines are live.
 * `unread` lists the files that could not be read.
 */
function scanFiles(
  input: { files: string[]; query: string; regex: boolean; limit: number },
  read: (file: string) => string | null,
  collect?: (hit: ScanHit, lines: string[]) => void,
): { hits: ScanHit[]; unread: number[] } {
  const pattern = input.regex ? new RegExp(input.query) : null;
  const hits: ScanHit[] = [];
  const unread: number[] = [];
  for (let file = 0; file < input.files.length; file++) {
    const text = read(input.files[file]!);
    if (text === null) {
      unread.push(file);
      continue;
    }
    if (!pattern && !text.includes(input.query)) continue;
    const lines = text.split("\n");
    const hasCR = text.includes("\r");
    for (let i = 0; i < lines.length; i++) {
      const line = hasCR ? lines[i]!.replace(/\r$/, "") : lines[i]!;
      let at: number;
      let length: number;
      if (pattern) {
        const found = pattern.exec(line);
        if (!found) continue;
        at = found.index;
        length = found[0].length;
      } else {
        at = line.indexOf(input.query);
        if (at === -1) continue;
        length = input.query.length;
      }
      const hit: ScanHit = [file, i + 1, at, length];
      hits.push(hit);
      if (hits.length > input.limit) return { hits, unread };
      collect?.(hit, lines);
    }
  }
  return { hits, unread };
}

/**
 * {@link scanFiles} for a regular expression, in a worker stopped after
 * `timeoutMs`: a backtracking pattern cannot be interrupted on the thread
 * that runs it, so it never runs on the caller's.
 */
async function scanInWorker(
  input: Parameters<typeof scanFiles>[0],
  timeoutMs: number,
): Promise<ReturnType<typeof scanFiles>> {
  const source =
    `import * as fs from "node:fs";\n` +
    `const readRegularFile = ${readRegularFile.toString()};\n` +
    `const scanFiles = ${scanFiles.toString()};\n` +
    `self.onmessage = (event) => { postMessage(scanFiles(event.data, (file) => readRegularFile(fs, file))); };`;
  const url = URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
  const worker = new Worker(url);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new LineSearchInputError(
              `the regular expression ran longer than ${timeoutMs} ms over the brain's documents and was stopped; simplify it`,
            ),
          ),
        timeoutMs,
      );
      worker.onmessage = (event) => resolve(event.data as ReturnType<typeof scanFiles>);
      worker.onerror = (event) => reject(new Error(`grep failed: ${event.message}`));
      worker.postMessage(input);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}

/** `text` sliced at code-unit offsets, moved inward so no surrogate pair is split. */
function sliceWhole(text: string, start: number, end: number): string {
  const low = (i: number) => i > 0 && i < text.length && /[\uDC00-\uDFFF]/.test(text[i]!);
  if (low(start)) start++;
  if (low(end)) end--;
  return text.slice(start, end);
}

/** A line cut to at most `GREP_LINE_CHARS`, keeping the span at `at` in view. */
function clipLine(raw: string, at = 0, length = 0): string {
  const line = raw.replace(/\r$/, "");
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
  return pathRow
    .all(
      db
        .prepare(
          `SELECT d.path AS path FROM documents d WHERE d.asset_type = 'markdown' ${filters.where} ORDER BY d.path`,
        )
        .all(...filters.params),
    )
    .map((row) => row.path);
}

/**
 * The file an indexed document is at under `root`, or null when its indexed
 * path does not hold a regular file reached without a link: a document
 * reached through a symlink is not read, so the search never leaves the
 * indexed location, and a special file (a FIFO) is never opened.
 */
function indexedFile(root: string, canonicalRoot: string, path: string): string | null {
  const resolved = safeResolve(root, path);
  if (!resolved || resolved !== join(canonicalRoot, path)) return null;
  try {
    return fs.statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

/** An indexed document's text (see {@link indexedFile}), or null. */
function readIndexed(root: string, canonicalRoot: string, path: string): string | null {
  const file = indexedFile(root, canonicalRoot, path);
  return file === null ? null : readRegularFile(fs, file);
}

async function grep(
  db: Database,
  opts: LineSearchOptions,
  root: string,
  timeoutMs: number,
): Promise<{ matches: GrepMatch[]; warnings: string[] }> {
  const regex = opts.regex === true;
  if (regex) {
    try {
      new RegExp(opts.query);
    } catch (e) {
      throw new LineSearchInputError(`invalid regular expression: ${(e as Error).message}`);
    }
  }
  const canonicalRoot = safeResolve(root, ".");
  if (!canonicalRoot) throw new Error("the brain root does not exist");
  const indexed = indexedDocuments(db, opts);
  let paths: string[];
  let files: string[];
  let unread = 0;
  let readFile: (file: string) => string | null;
  if (regex) {
    paths = [];
    files = [];
    for (const path of indexed) {
      const file = indexedFile(root, canonicalRoot, path);
      if (file === null) unread++;
      else {
        paths.push(path);
        files.push(file);
      }
    }
    readFile = (file) => readRegularFile(fs, file);
  } else {
    // Literal grep resolves and validates each file lazily on open: share
    // `safeResolve`'s lexical refusal rule (`refusedRequest`, including `:` and
    // `\\` from #3422) and rely on `readRegularFile` for O_NOFOLLOW, O_NONBLOCK,
    // fstat isFile(), and canonical `/proc/self/fd` equality against
    // `join(canonicalRoot, path)`, avoiding upfront stat/realpath calls on files
    // after the `limit + 1` cap is reached (#6201).
    paths = indexed;
    files = indexed;
    readFile = (relPath) => {
      if (relPath.includes("\0") || refusedRequest(relPath) || isAbsolute(relPath)) {
        return null;
      }
      const expected = join(canonicalRoot, relPath);
      if (!isWithin(canonicalRoot, expected, { separator: sep, includeRoot: false })) {
        return null;
      }
      return readRegularFile(fs, expected);
    };
  }
  const matches: GrepMatch[] = [];
  const collect = ([file, line, at, length]: ScanHit, text: string[]) => {
    const i = line - 1;
    const match = {
      path: paths[file]!,
      line,
      text: clipLine(text[i] ?? "", at, length),
      before: text.slice(Math.max(0, i - GREP_CONTEXT_LINES), i).map((l) => clipLine(l)),
      after: text.slice(i + 1, i + 1 + GREP_CONTEXT_LINES).map((l) => clipLine(l)),
    };
    // Bun's split strings can retain the entire file. Copy just the clipped
    // result so earlier matching documents can be collected during the scan.
    matches.push(structuredClone(match));
  };
  const input = { files, query: opts.query, regex, limit: opts.limit };
  const scan = regex ? await scanInWorker(input, timeoutMs) : scanFiles(input, readFile, collect);
  unread += scan.unread.length;
  const more = scan.hits.length > opts.limit;
  if (regex) {
    // The worker returns positions in file order. Only the current file
    // needs to stay available while we collect its matches.
    let current = -1;
    let lines: string[] = [];
    for (const hit of scan.hits.slice(0, opts.limit)) {
      if (hit[0] !== current) {
        current = hit[0];
        lines = readRegularFile(fs, files[current]!)?.split("\n") ?? [];
      }
      collect(hit, lines);
    }
  }
  const warnings: string[] = [];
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
      .all(...ids, ...filters.params);
  let rows: unknown[];
  try {
    rows = query(lined);
  } catch {
    // An index from before the chunk lines (#3683): the same rows, without lines.
    rows = query("NULL AS start_line, NULL AS end_line, NULL AS chunker_version");
  }
  return chunkRow.all(rows);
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
  // A failed vector query degrades as the vector lane's does: no passages, `vector search failed: …`.
  try {
    for (;;) {
      let matches: unknown[];
      try {
        matches = db
          .prepare(
            `SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?${knnWhere}`,
          )
          .all(bytes, k, ...(knnParams as string[]));
      } catch {
        // A vec table without the metadata columns, as the vector lane reads it.
        matches = db
          .prepare(`SELECT chunk_id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ?`)
          .all(bytes, k);
      }
      const knn = neighbourRow.all(matches);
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
  } catch (e) {
    return { passages: [], warnings: [`vector search failed: ${(e as Error).message}`] };
  }
  rows.sort(
    (a, b) =>
      b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.chunk_id - b.chunk_id),
  );
  rows = rows.slice(0, opts.limit);

  const canonicalRoot = safeResolve(deps.root, ".");
  const uniquePaths = [...new Set(rows.map((r) => r.path))];
  const contentByPath = new Map<string, string>();
  if (uniquePaths.length > 0) {
    const docRows = bodyRow.all(
      db
        .prepare(
          `SELECT path, content FROM documents WHERE path IN (${uniquePaths.map(() => "?").join(",")})`,
        )
        .all(...uniquePaths),
    );
    for (const docRow of docRows) contentByPath.set(docRow.path, docRow.content);
  }
  const bodies = new Map<string, { body: string; offset: number | null }>();
  const placed = (path: string) => {
    let known = bodies.get(path);
    if (!known) {
      const hasRow = contentByPath.has(path);
      const body = contentByPath.get(path) ?? "";
      const file = canonicalRoot ? readIndexed(deps.root, canonicalRoot, path) : null;
      known = { body, offset: hasRow ? bodyOffset(file, body) : null };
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
