/**
 * Pi's read-only bridge to the brain, over core's supported surfaces (#1398):
 * search and document parts through `brain` commands, the context briefing
 * through `brain mcp`, and listings and the link graph through the public
 * query entry. Core alone resolves configuration, embeddings and reranking.
 * Application writes belong to the server.
 */

import { indexDbPath } from "@schlessera/brain-common/internal/index-location";
import {
  resolveContainedSync,
  type ContainmentPolicy,
} from "@schlessera/brain-common/internal/safe-path";
import type { ExecWrapperConfig } from "@schlessera/brain-ui-sdk/server";

// Loaded lazily on first brain tool execution so worker boot does not pay for
// @schlessera/brain until a brain tool actually runs (#6081).
import type { SearchResult } from "@schlessera/brain";
import type { DocumentPage, QueryCode, QueryResult } from "@schlessera/brain/queries";

import { createBrainProcess } from "./brain-process.js";

type BrainQueriesModule = typeof import("@schlessera/brain/queries");

let brainQueriesPromise: Promise<BrainQueriesModule> | undefined;

function loadBrainQueries(): Promise<BrainQueriesModule> {
  return (brainQueriesPromise ??= import("@schlessera/brain/queries").catch((error) => {
    brainQueriesPromise = undefined;
    throw error;
  }));
}

const CORE_CONTAINMENT: ContainmentPolicy = {
  missingRoot: "refuse",
  danglingLinks: "refuse",
  components: "every",
};

function refusedRepoRequest(relPath: string): boolean {
  if (typeof relPath !== "string") return true;
  if (relPath.startsWith("/") || relPath.startsWith("\\")) return true;
  return relPath
    .split("/")
    .some((segment) => segment === ".." || segment.includes(":") || segment.includes("\\"));
}

/**
 * Synchronous repo-contained path resolution matching core's `safeResolve`
 * (`packages/core/src/lib/safe-path.ts`) without eagerly importing `@schlessera/brain`.
 */
export function safeResolveInRepo(root: string, relPath: string): string | null {
  if (refusedRepoRequest(relPath)) return null;
  const contained = resolveContainedSync(root, relPath, CORE_CONTAINMENT);
  return contained.ok ? contained.canonical : null;
}

export interface BrainAccess {
  readonly root: string;
  /** Absolute path of the brain database file. */
  readonly dbPath: string;
  /** Resolve a repo-relative path, refusing anything that escapes the repo. */
  resolveInRepo(relPath: string): string | null;
  search(opts: SearchOptions, signal?: AbortSignal): Promise<SearchResponse>;
  /** Grep or semantic grep over the documents the index covers (#6026). */
  lineSearch(opts: LineSearchOptions, signal?: AbortSignal): Promise<LineSearchResponse>;
  /**
   * A token-limited, retrieval-focused context block for a query (markdown).
   * A scope restricts every lane (#3644) and adds what the block covers.
   */
  context(
    query: string,
    maxTokens?: number,
    scope?: ContextScope,
    signal?: AbortSignal,
  ): Promise<ContextBlock>;
  /** One section of a document, or its outline when the text is over `maxTokens`. */
  readPart(opts: DocumentPart, signal?: AbortSignal): Promise<string>;
  /** Core's bounded multi-read, for the `brain_read_many` input as the model sent it (#3642). */
  readMany(input: unknown, signal?: AbortSignal): Promise<ReadManyResult>;
  /** Metadata-filtered listing (no query) — mirrors the brain_list MCP tool. */
  list(opts: ListOptions): Promise<ListedDocument[]>;
  /** One bounded page of the paged inventory — mirrors brain_list's path_prefix/overview/cursor (#3643). */
  page(opts: PageOptions): Promise<DocumentPage>;
  /** Wiki-link graph traversal from a document, with the documents it touches — mirrors brain_graph. */
  graph(opts: GraphOptions): Promise<GraphResult>;
  /** Stops every child process this access started. A later search, read part or context fails. */
  close(): Promise<void>;
}

/** The `brain search` options this bridge passes on. */
interface SearchFilters {
  query: string;
  type?: string;
  tag?: string;
  limit?: number;
  updatedSince?: string;
  updatedBefore?: string;
  deadlineFrom?: string;
  deadlineTo?: string;
}

export type SearchSort = "score" | "updated" | "deadline";

export interface SearchOptions extends SearchFilters {
  mode?: "fts" | "vector" | "hybrid";
  sort?: SearchSort;
  /** Overrides the brain's configured reranker. */
  rerank?: "none" | "heuristic" | "jev";
}

/** `brain search --json`. */
export interface SearchResponse {
  results: SearchResult[];
  warnings: string[];
}

export type LineSearchMode = "grep" | "semantic-grep";

export interface LineSearchOptions extends SearchFilters {
  mode: LineSearchMode;
  /** `grep` only: the query is a JavaScript regular expression. */
  regex?: boolean;
}

interface LineMatch {
  path: string;
  line: number;
  text: string;
  before: string[];
  after: string[];
}

interface PassageMatch {
  path: string;
  heading: string;
  start_line: number | null;
  end_line: number | null;
  content: string;
}

/** `brain search --json --mode grep|semantic-grep`: the array of its mode. */
export interface LineSearchResponse {
  matches?: LineMatch[];
  passages?: PassageMatch[];
  warnings: string[];
}

export interface ContextScope {
  include?: readonly string[];
  exclude?: readonly string[];
}

export interface ContextBlock {
  /** The block, led by the warnings that fit its budget; empty when nothing matched. */
  text: string;
  /** What a scoped block holds and leaves out: core's record, and its note for the reader. */
  coverage?: { details: unknown; note: string };
}

export interface DocumentPart {
  path: string;
  section?: string;
  maxTokens?: number;
}

/** `brain read-many --json`, as printed: its size is the budget the caller asked for. */
export interface ReadManyResult {
  text: string;
  items: number;
  truncated: boolean;
}

export interface ListOptions {
  type?: string;
  tag?: string;
  status?: string;
  relevance?: string;
  limit?: number;
}

export interface PageOptions extends ListOptions {
  pathPrefix?: string;
  cursor?: string;
  overview?: boolean;
}

export interface ListedDocument {
  path: string;
  title: string;
  type: string;
  relevance: string | null;
  status: string | null;
  tags: string | null;
}

export interface GraphOptions {
  path: string;
  depth?: number;
  direction?: "outgoing" | "incoming" | "both";
}

export interface GraphEdge {
  source: string;
  target: string;
  resolved: boolean;
}

/** A document an edge touches: every source, and every resolved target. */
export interface GraphNode {
  path: string;
  title: string;
  type: string;
  summary: string | null;
  updated: string | null;
}

export interface GraphResult {
  edges: GraphEdge[];
  /** Sorted by path. An unresolved target is link text, never a node. */
  nodes: GraphNode[];
}

/** Only core's typed codes cross this boundary; no native diagnostics escape. */
const QUERY_ERRORS: Record<QueryCode, string> = {
  missing_index: "Brain database not found — run `brain index` first.",
  incompatible_index: "Brain index is incompatible — rebuild it with `brain index --force`.",
  corrupt_index: "Brain index is corrupt — rebuild it with `brain index --force`.",
  busy_index: "Brain index is busy — try again.",
  unavailable_index: "Brain index is unavailable.",
  not_computed: "Brain index results have not been computed — run `brain index` first.",
  not_found: "Brain document is not indexed.",
  invalid_input: "Invalid brain index query.",
};

function queryValue<T>(result: QueryResult<T>): T {
  if (!result.ok) throw new Error(QUERY_ERRORS[result.error.code]);
  return result.value;
}

/** Core's token estimate, for the room a context block leaves for its warnings. */
const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

/**
 * The flags with a value, as `brain` arguments. The CLI reads a value that
 * looks like one of its own switches as that switch, so it is refused here.
 */
function flagArguments(flags: Record<string, string | number | undefined>): string[] {
  return Object.entries(flags).flatMap(([name, value]) => {
    if (value === undefined) return [];
    const text = String(value);
    if (text.startsWith("--") || text === "-h")
      throw new Error(`${name.replaceAll("-", "_")} cannot be ${JSON.stringify(text)}`);
    return [`--${name}`, text];
  });
}

function searchArguments(opts: SearchFilters, flags: Record<string, string | undefined>) {
  return flagArguments({
    limit: opts.limit,
    type: opts.type,
    tag: opts.tag,
    "updated-since": opts.updatedSince,
    "updated-before": opts.updatedBefore,
    "deadline-from": opts.deadlineFrom,
    "deadline-to": opts.deadlineTo,
    ...flags,
  });
}

export function createBrainAccess(
  brainPath: string,
  options: { exec?: ExecWrapperConfig; admittedEnv?: readonly string[] } = {},
): BrainAccess {
  const dbPath = indexDbPath(brainPath);
  const brain = createBrainProcess(brainPath, dbPath, options.exec, options.admittedEnv);

  /**
   * Refuses an index the briefing cannot read, in the words the other index
   * reads use. `brain mcp` opens the index writable: it would create a missing
   * one and migrate an older one, and a read tool must do neither.
   */
  async function requireCurrentIndex(): Promise<void> {
    const [{ listIndexDocuments }, { SCHEMA_VERSION }] = await Promise.all([
      loadBrainQueries(),
      import("@schlessera/brain"),
    ]);
    const probe = listIndexDocuments({ brainPath, limit: 1 });
    queryValue(probe);
    if (probe.ok && probe.snapshot.schemaVersion < SCHEMA_VERSION)
      throw new Error(QUERY_ERRORS.incompatible_index);
  }

  /** `brain search`, with its database refusals in the words the other index reads use. */
  async function search(args: string[], query: string, signal?: AbortSignal): Promise<string> {
    try {
      return await brain.run(["search", "--json", ...args, "--", query], { signal });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (message.startsWith("Database not found."))
        throw new Error(QUERY_ERRORS.missing_index, { cause: error });
      // The CLI names its flag; the model sent the input of the same name.
      const named = message
        .replace(/^--mode (\S+) needs a query$/, "$1 needs a query")
        .replace(/^--([a-z-]+) /, (_, flag: string) => `${flag.replaceAll("-", "_")} `)
        .replace(/^(\w+) needs a date written /, "$1 must be a date written ");
      throw named === message ? error : new Error(named, { cause: error });
    }
  }

  return {
    get root() {
      return brainPath;
    },
    get dbPath() {
      return dbPath;
    },

    resolveInRepo(relPath: string): string | null {
      return safeResolveInRepo(brainPath, relPath);
    },

    async search(opts, signal) {
      const args = searchArguments(opts, {
        mode: opts.mode,
        sort: opts.sort,
        rerank: opts.rerank,
      });
      return JSON.parse(await search(args, opts.query, signal)) as SearchResponse;
    },

    async lineSearch(opts, signal) {
      const args = searchArguments(opts, { mode: opts.mode });
      if (opts.regex) args.push("--regex");
      return JSON.parse(await search(args, opts.query, signal)) as LineSearchResponse;
    },

    async context(query, maxTokens = 4000, scope = {}, signal) {
      await requireCurrentIndex();
      // Identity / current-focus are intentionally NOT included here: the pi
      // session already loads AGENTS.md / CLAUDE.md (and the Layer-1 contract)
      // into its system context via the resource loader, so repeating them in
      // every brain_context call would only burn budget. Only the MCP tool can
      // leave them out; `brain context` always adds them.
      const result = await brain.callTool(
        "brain_context",
        {
          query,
          max_tokens: maxTokens,
          include_identity: false,
          include_current_focus: false,
          ...(scope.include ? { include: scope.include } : {}),
          ...(scope.exclude ? { exclude: scope.exclude } : {}),
        },
        { signal },
      );
      const {
        context: block,
        warnings,
        coverage,
      } = result.structuredContent as { context: string; warnings: string[]; coverage?: unknown };
      // Warnings lead the block, in whatever budget the block left over.
      let budget = maxTokens - estimateTokens(block);
      const lines: string[] = [];
      for (const w of warnings) {
        const line = `> ${w.replace(/\s+/g, " ")}`;
        const cost = estimateTokens(`${line}\n\n`);
        if (cost > budget) break;
        lines.push(line);
        budget -= cost;
      }
      const text = [...lines, ...(block ? [block] : [])].join("\n\n");
      if (!coverage) return { text };
      // Core's note is the result's last text block.
      const note = (result.content as Array<{ text: string }>).at(-1)!.text;
      return { text, coverage: { details: coverage, note } };
    },

    async readPart({ path, section, maxTokens }, signal) {
      const flags = flagArguments({ section, "max-tokens": maxTokens });
      const output = await brain.run(["read", "--human", ...flags, "--", path], { signal });
      // The command prints the text and one newline. Its outline names the
      // CLI's own way to ask for a section; the model has this tool's.
      const text = output.replace(/\n$/, "");
      const outline = `over the ${maxTokens}-token limit. Its outline follows; read one section with `;
      return text.replace(`${outline}--section "<heading>".`, `${outline}section: "<heading>".`);
    },

    async readMany(input, signal) {
      const text = (
        await brain.run(["read-many", "--stdin", "--json"], {
          stdin: JSON.stringify(input),
          signal,
        })
      ).replace(/\n$/, "");
      const { items, truncated } = JSON.parse(text) as { items: unknown[]; truncated: boolean };
      return { text, items: items.length, truncated };
    },

    async list(opts: ListOptions): Promise<ListedDocument[]> {
      const { listIndexDocuments } = await loadBrainQueries();
      return queryValue(listIndexDocuments({ ...opts, brainPath }));
    },

    async page(opts: PageOptions): Promise<DocumentPage> {
      const { pageIndexDocuments } = await loadBrainQueries();
      const result = pageIndexDocuments({ ...opts, brainPath });
      // The query reports only a code; name the inputs that can cause it.
      if (!result.ok && result.error.code === "invalid_input") {
        throw new Error(
          "Invalid brain_list input: path_prefix must be a root-relative folder or file (no .., leading slash or backslash), " +
            "limit a whole number, and a cursor only continues the listing that returned it; restart without cursor.",
        );
      }
      return queryValue(result);
    },

    async graph(opts: GraphOptions): Promise<GraphResult> {
      const { readLinkWalk } = await loadBrainQueries();
      const result = readLinkWalk({ ...opts, brainPath });
      // brain_graph has always returned an empty walk for an absent path.
      if (!result.ok && result.error.code === "not_found") return { edges: [], nodes: [] };
      return queryValue(result);
    },

    close: () => brain.close(),
  };
}
