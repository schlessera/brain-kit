import { SEARCH_SORTS, type SearchOptions } from "../../lib/types.js";
import { isIsoDate } from "../../lib/search-engine.js";
import { loadVecSupport } from "../../lib/db.js";
import {
  isLineSearchMode,
  LINE_SEARCH_MODES,
  LineSearchInputError,
} from "../../lib/line-search.js";
import { rerankSetup } from "../../lib/registry.js";
import { searchDocuments } from "../../lib/ops/read.js";
import type { CoreCommand } from "../types.js";
import { enumFlag, positiveIntegerFlag, stringFlag } from "../flags.js";
import { emit, openReadonlyDb, parseArgs, UsageError } from "../io.js";

const SEARCH_MODES = [
  ...(["fts", "vector", "hybrid"] as const satisfies ReadonlyArray<SearchOptions["mode"]>),
  ...LINE_SEARCH_MODES,
] as const;

const DATE_FLAGS = ["updated-since", "updated-before", "deadline-from", "deadline-to"] as const;

const HELP = `brain search <query> — hybrid FTS5 + vector search

  --type <type>           Filter by document type
  --tag <tag>             Filter by tag
  --relevance <level>     Filter by relevance (primary|secondary|historical)
  --status <status>       Filter by status (active|archived|draft)
  --mode <mode>           Search mode: fts|vector|hybrid (default: hybrid), or
                          grep (matching lines) or semantic-grep (nearest
                          passages), over canonical brain data only
  --regex                 grep: the query is a JavaScript regular expression
  --rerank <mode>         none|heuristic|jev (default: heuristic; configured
                          provider when reranker.enabled is true and available).
                          jev requires opt-in and orders by relevance judgment;
                          heuristic applies lifecycle factors locally
  --rerank-dry-run        Print the exact rerank request to stderr, send
                          nothing, and return the retrieval ordering
  --include-archived      Include archived documents
  --assets-only           Only return non-markdown assets (images, PDFs)
  --chunks                Add each result's chunks that match the query, best
                          first ({ path, chunk_index, heading, content, score })
  --limit <n>             Max results (default: 20)
  --updated-since <date>  Only documents updated on or after this date (YYYY-MM-DD)
  --updated-before <date> Only documents updated on or before this date
  --deadline-from <date>  Only documents with a deadline on or after this date
  --deadline-to <date>    Only documents with a deadline on or before this date
  --sort <order>          score|updated|deadline (default: score); updated is
                          newest first, deadline is earliest first, undated last
  --upcoming              Same as --deadline-from <today> --sort deadline

--json envelope: { "results": SearchResult[], "warnings": string[] }; grep adds
"matches" and semantic-grep "passages", with "results" empty`;

export const searchCommand: CoreCommand = {
  summary: "Hybrid search across the knowledge base",
  flags: {
    boolean: ["assets-only", "chunks", "include-archived", "regex", "rerank-dry-run", "upcoming"],
    value: [
      "deadline-from",
      "deadline-to",
      "limit",
      "mode",
      "relevance",
      "rerank",
      "sort",
      "status",
      "tag",
      "type",
      "updated-before",
      "updated-since",
    ],
  },
  helpBlock: HELP,
  async run(args, cli) {
    const { args: pos, flags } = parseArgs(args);
    const query = pos.join(" ") || undefined;

    for (const flag of DATE_FLAGS) {
      const value = flags[flag];
      if (value !== undefined && (typeof value !== "string" || !isIsoDate(value))) {
        throw new UsageError(
          `--${flag} needs a date written YYYY-MM-DD, got ${JSON.stringify(value)}`,
        );
      }
    }
    // Every flag is read here, before the database is opened: a malformed
    // value is a usage error that runs no query (#1352).
    const sort = enumFlag(flags, "sort", SEARCH_SORTS);
    const mode = enumFlag(flags, "mode", SEARCH_MODES) ?? "hybrid";
    const limit = positiveIntegerFlag(flags, "limit") ?? 20;
    const type = stringFlag(flags, "type");
    const tag = stringFlag(flags, "tag");
    const relevance = stringFlag(flags, "relevance");
    const status = stringFlag(flags, "status");

    if (flags.regex === true && mode !== "grep") {
      throw new UsageError("--regex applies to --mode grep only");
    }
    const preview = flags["rerank-dry-run"] === true;
    let rerank;
    if (isLineSearchMode(mode)) {
      if (!query) throw new UsageError(`--mode ${mode} needs a query`);
    } else {
      try {
        rerank = rerankSetup(
          cli.brain.config?.reranker,
          typeof flags.rerank === "string" ? flags.rerank : undefined,
          { preview },
        );
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
    }

    const upcoming = flags.upcoming === true;
    const dated = upcoming || DATE_FLAGS.some((flag) => flags[flag] !== undefined);
    if (!query && !type && !tag && !relevance && !status && !dated) {
      throw new UsageError(
        "Provide a search query or at least one filter (--type, --tag, --relevance, a date filter).",
      );
    }
    const input = {
      full: true,
      query,
      mode,
      regex: flags.regex === true,
      rerank,
      type,
      tag,
      relevance,
      status,
      includeArchived: status === "archived" || flags["include-archived"] === true,
      assetsOnly: flags["assets-only"] === true,
      chunks: flags.chunks === true,
      limit,
      updatedSince: stringFlag(flags, "updated-since"),
      updatedBefore: stringFlag(flags, "updated-before"),
      deadlineFrom: stringFlag(flags, "deadline-from"),
      deadlineTo: stringFlag(flags, "deadline-to"),
      sort,
      upcoming,
    };

    const db = openReadonlyDb(cli.brain);
    try {
      if (mode !== "fts" && mode !== "grep") await loadVecSupport(db);
      const response = await searchDocuments(
        {
          db,
          brain: cli.brain,
          embeddings: cli.embeddings,
          withheldEmbeddings: cli.withheld?.embeddings,
          rerankPreview: preview
            ? (request) => console.error(JSON.stringify(request, null, 2))
            : undefined,
        },
        input,
      );
      emit(cli.json, response, () => printSearch(response));
    } catch (e) {
      if (e instanceof LineSearchInputError) throw new UsageError(e.message);
      throw e;
    } finally {
      db.close();
    }
  },
};

function printSearch({
  results,
  warnings,
  matches,
  passages,
}: Awaited<ReturnType<typeof searchDocuments>>): void {
  for (const warning of warnings) console.log(`Warning: ${warning}`);
  if (matches) {
    if (matches.length === 0) console.log("No matches found.");
    matches.forEach((m, i) => {
      if (i > 0) console.log("--");
      m.before.forEach((text, j) =>
        console.log(`${m.path}-${m.line - m.before.length + j}-${text}`),
      );
      console.log(`${m.path}:${m.line}:${m.text}`);
      m.after.forEach((text, j) => console.log(`${m.path}-${m.line + 1 + j}-${text}`));
    });
    return;
  }
  if (passages) {
    if (passages.length === 0) console.log("No passages found.");
    for (const p of passages) {
      const lines = p.start_line === null ? "" : `:${p.start_line}-${p.end_line}`;
      console.log(`  ${p.path}${lines} [${p.heading}] score ${p.score.toFixed(4)}`);
      console.log(`    ${p.content.replace(/\s+/g, " ").slice(0, 200)}`);
      console.log();
    }
    return;
  }
  if (warnings.length > 0) console.log();
  if (results.length === 0) {
    console.log("No results found.");
    return;
  }
  console.log(`Found ${results.length} result(s):\n`);
  for (const r of results) {
    console.log(`  ${r.path}`);
    console.log(`    Title: ${r.title}`);
    console.log(
      `    Type: ${r.type} | Relevance: ${r.relevance} | Status: ${r.status || "active"}`,
    );
    if (r.tags) console.log(`    Tags: ${r.tags}`);
    if (r.summary) console.log(`    Summary: ${r.summary}`);
    if (r.snippet) console.log(`    Snippet: ${r.snippet}`);
    if (r.score) console.log(`    Score: ${r.score.toFixed(4)}`);
    console.log();
  }
}
