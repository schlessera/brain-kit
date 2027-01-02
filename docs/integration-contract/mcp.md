# Integration contract — MCP tools

The core definitions for `brain_search`, `brain_context`, `brain_read`,
`brain_list` and `brain_read_many` include additive metadata
`_meta: { "anthropic/alwaysLoad": true }`. This is the server's metadata
guarantee. Whether those definitions are inline in a particular provider request
depends on the client's support for the hint and when it loads the server;
non-blocking startup can send a request before loading them. Names, input
schemas, annotations and result envelopes are unchanged; other clients may
ignore the metadata.

New hosted Claude sessions with a proven tool inventory register the six read definitions in an in-process
`brain` bridge from the versioned definitions shipped with the core package.
Their visible names remain `mcp__brain__brain_search`, `mcp__brain__brain_context`,
`mcp__brain__brain_read`, `mcp__brain__brain_list`, `mcp__brain__brain_read_many`
and `mcp__brain__brain_graph`. The first five are always loaded; graph is
eligible for deferral. Existing host application, compute and Apify tools keep
their names and authority routes. The runtime's project `brain` stdio entry is
rejected through flag settings (`disabledMcpjsonServers: ["brain"]`) while the
SDK bridge keeps that namespace. The effective-setting gate verifies the
rejection before releasing a prompt, preventing a second brain server.

The host forwards each read to one `brain mcp` worker started alongside runtime
startup with the turn's sandbox, startup view, data tree and provider masks.
It does not read brain content itself. Calls arriving before readiness wait up
to 30 seconds; an individual core read has the same 30-second bound. A module
tool's call has no forwarding bound of its own: the runtime and the turn bound
it, as over stdio.
Failures return `isError: true` with `brain_tool_unavailable` or
`brain_tool_timeout`, without disabling other tools or falling back to a host
read. A timed-out early call may succeed later once startup finishes.
The forwarder serves read tools only and runs read-only on every profile.
The inventory helper and forwarder use the runtime's ordinary launch policy:
its exec wrapper, worker PATH and shell-startup environment filtering. Runtime
and forwarder divide one admitted turn-temp allowance between their private
mounts; the runtime note and purge tool report its actual share. New sessions
with less than two pages of turn temp preserve stdio and record
`brain_bridge_fallback_temp_allowance`. Cleanup retains the shared reservation
until both processes' storage has closed, including a rejected exit observer.

Every new hosted session resolves `brain module list --json` in the turn
sandbox before fixing its roster, and only when the project `brain` entry is
exactly `bun node_modules/.bin/brain mcp` with no other option, not turned
off by the project's Claude settings, and served by the host's own
`@schlessera/brain` version; any other brain keeps that entry and search off. The host reads no brain bytes or resolves
brain paths to select this verdict, and retains no inventory cache. The helper
overlaps independent runtime-version and route-input preparation before
`query()`; its verdict selects the SDK brain server, project-entry rejection
and tool-search pin. Resumed sessions use their retained selection and skip
the helper. A helper failure, a timeout or malformed output keep the original
project stdio entry and search off, with the owner diagnostic
`brain_bridge_fallback_inventory_unavailable` outside provider history.

A new bridged session also receives `instructions` for this server (additive in
0.47.0, #4416). They are fixed text owned by the backend package
(`BRAIN_BRIDGE_INSTRUCTIONS`, `packages/ui-backend-claude/src/brain-tool-forwarder.ts`):
the stdio server's reading guidance for the six core reads, with no owner name
and no advice about write tools, since the host reads no brain file or config
to build them. Like the stdio text they are descriptive, not frozen. A session
keeps the text it was created with for its whole life, and one created before
0.47.0 keeps none.

When active modules declare MCP tools, the same helper asks the brain's own
`brain mcp` server for their definitions, inside the turn sandbox, and the
bridge lists them after the core reads (additive, #4381). Each keeps its name, title,
description, schemas and annotations byte for byte as `brain mcp` lists them,
and is always loaded, so the first request carries the definitions a session
that waited for discovery would send. The brain's own server still validates
and answers every call. The roster is all or nothing: a module that does not
load, or a definition that cannot be built or listed, keeps the stdio entry
with `brain_bridge_fallback_module_tools`. A module tool that does not declare
`readOnlyHint: true` keeps it with `brain_bridge_fallback_module_writes`, since
the forwarder's brain is read-only. A session retains the module definitions it
was created with: a later configuration change never alters its request, and a
call to a tool whose module is gone returns an error for that call alone.

Only new first-party-origin relayed hosted sessions pin `ENABLE_TOOL_SEARCH`
to `true`, in both environment and flag settings. Other routes pin it off.
A brain whose project can start another MCP server keeps the bridge and pins it
off too (0.47.0, #4415): another `.mcp.json` entry its settings leave on, or a
plugin they enable. Such a server can become ready after the first request, and
with search on the runtime then adds its always-loaded tools without a search
and moves every loaded one on each later turn. With search off its tools join
once, when it becomes ready, and stay in place.
The effective-setting gate checks the runtime's selected value before releasing
a prompt. Existing sessions retain their original stdio roster and tool-search
selection; an internal retained bridge-version marker keeps resumes on the same
execution path. A session that retained tool search on resumes only through its
relay to the first-party origin; a resume without it is refused by name rather
than run with a changed roster. Discovery may insert only a referenced deferred definition,
with earlier definitions' bytes and relative order preserved.

Authoritative component of the [integration contract](../integration-contract.md).
Its [shared scope and versioning policy](../integration-contract.md) apply to every section below.

<a id="mcp-server-stdio-brain-mcp-or-srcmcp-serverts"></a>

## MCP server (stdio, `brain mcp` or `src/mcp-server.ts`)

Tool names and input schemas are stable:

| Tool | Annotations | structuredContent |
|------|-------------|-------------------|
| `brain_search` | readOnly | `{ results, warnings }` — each result is `{ path, title, type, relevance, status, summary, updated, deadline, tags, score, snippet, supersededBy? }`; every field after `type` may be `null`. `status`, `summary`, `updated` and `deadline` are additive in 0.38.0. `supersededBy`, the path of the document that `supersedes` this one, is present only when one does (additive in 0.38.0). Mode `grep` adds `matches` and mode `semantic-grep` adds `passages`, with `results` empty (additive in 0.46.0; see [Grep and semantic grep](#grep-and-semantic-grep-additive-0460-6026)) |
| `brain_context` | readOnly | `{ context, warnings }`, plus `coverage` when the call has a path scope (additive in 0.45.0; see [Scoped context](#scoped-context-additive-0450-3644)) |
| `brain_read` | readOnly | none — the first `content` block is the file text, verbatim; with `section`, that section; over `max_tokens`, the frontmatter and an outline of headings with estimated token counts. `max_tokens` is the threshold that switches to the outline, not a cap on the output: a large frontmatter or very many headings give an outline larger than it |
| `brain_list` | readOnly | `{ documents, warnings }`; with `path_prefix`, `overview` or `cursor`, one bounded page `{ documents, next_cursor, total, truncated?, warnings }` (see [paged inventory](#brain_list-paged-inventory-additive-0450-3643), additive in 0.45.0) |
| `brain_read_many` (additive, 0.45.0) | readOnly | none — the first and only `content` block is the compact JSON envelope `{ items, truncated, max_total_chars, max_item_chars, warnings }`; see [Bounded multi-read](#bounded-multi-read-additive-0450-3642) |
| `brain_graph` | readOnly | `{ edges: [{ source, target, resolved }], nodes: [{ path, title, type, summary, updated }], warnings }`. `nodes` holds one entry, sorted by `path`, for every document an edge touches: each `source`, and each `target` whose `resolved` is `true`. An unresolved target is raw link text and never a node. `summary` and `updated` may be `null`. `nodes` is additive in 0.38.0 |
| `brain_add` / `brain_update` / `brain_archive` | non-destructive, idempotent (update/archive) | result object |
| `brain_compute_*` | see [External compute tools](#external-compute-tools-additive-0450-3107) | the `brain compute` envelope |
| `brain_apify_discover` … `brain_apify_abort` (additive, 0.45.0) | open-world; read-only except `run` and `abort` | the Apify envelope; see [Apify tools](#apify-tools-additive-0450-3162) |

`brain_search`, `brain_list` and `brain_graph` repeat their structuredContent
as the first `content` block, and the write tools return their result object
there. Both are compact JSON, with no indentation or line breaks (since
0.38.0). `brain_context`'s first block is the context text itself.

The server sends `instructions` at `initialize` (additive in 0.38.0). They
are descriptive, not frozen: the wording may change in any release, so a
client may show them to an agent but must not parse them. Today they say the
brain is the source of truth for facts about its owner, named from
`profile.name` when the config sets it and otherwise "the person it belongs
to". The name goes in as quoted data: whitespace, control and format
characters collapse to single spaces and it is capped at 80 characters, so a
config value cannot add lines of its own. They point to `brain_search`,
`brain_context`, `brain_read` and `brain_graph` for reading, and `brain_add`
and `brain_update` for writing, and say that `brain.db` is never edited
(`serverInstructions`, `packages/core/src/mcp-server.ts`). Since 0.45.0
they add one sentence: the `brain_apify_*` tools reach Apify's paid remote
extractors under the governance policy, are not web search, and discovering or
inspecting an Actor never runs it. Since 0.46.0 they point to `brain_search`
with mode `grep` for an exact or regex match, which searches canonical brain
data only, and say that native grep over the brain also reaches workspaces,
whose content needs review (#6026). `brain_search`'s description says the
same. Tool descriptions are descriptive in the
same way. The read tools' descriptions state their defaults and the server
caps: `brain_search` `limit` at 50 and `brain_graph` `depth` at 5, and
`brain_list`'s accepted `limit` range of 1 to 100.

The input schemas, as `tools/list` reports them, are pinned in
[`packages/core/tests/mcp-input-schemas.json`](../../packages/core/tests/mcp-input-schemas.json)
with descriptions left out; `mcp-contract.test.ts` fails when a tool's schema
drifts from it. `?` marks an optional input; a default is given where the tool
applies one:

| Tool | Inputs |
|------|--------|
| `brain_search` | `query`, `type?`, `tag?`, `relevance?`, `mode?` (`fts`\|`vector`\|`hybrid`\|`grep`\|`semantic-grep`, default `hybrid`; the last two additive in 0.46.0), `regex?` (default `false`; `grep` only, additive in 0.46.0), `rerank?` (`none`\|`heuristic`\|`jev`; omitted → the configured provider when `reranker.enabled` is true and available, otherwise local heuristic. An explicit `jev` cannot enable judgment while off; it warns and falls back. 0.39.0 added `jev` and dropped the schema default of `heuristic`), `include_archived?` (default `false`), `assets_only?` (default `false`), `limit?` (default `10`), `updated_since?`, `updated_before?`, `deadline_from?`, `deadline_to?` (`YYYY-MM-DD`, inclusive), `sort?` (`score`\|`updated`\|`deadline`, default `score`), `upcoming?` (default `false`) — the six date inputs added in 0.38.0, additively; an invalid date is a tool error |
| `brain_context` | `query`, `max_tokens?` (default `4000`), `include_identity?` (default `true`), `include_current_focus?` (default `true`), `include?`, `exclude?` (each at most 64 paths of 1 to 512 characters; additive in 0.45.0, see [Scoped context](#scoped-context-additive-0450-3644)) |
| `brain_read` | `path`, `section?` (a heading's visible text, compared under Unicode canonical caseless matching (full case folding); the body is parsed as GFM, and only top-level ATX and setext headings count, never one inside code, HTML, a table, a list or a blockquote; the section runs to the next heading of the same or higher level; of two equal headings the first is returned; with no equal heading, a non-empty `section` that leads one or more headings' text selects one when they all share one text: keys are compared by code point after canonical decomposition, and the code point after the label must not be a letter, a combining mark or a digit unless the label itself ends in something else, so `J` selects `J. Logistics` but not `Jobs`, `2` not `20. …`, `E` not `École` (additive in 0.46.0, #5706); a label that leads headings of different text is an error naming only those headings; an unknown one is an error naming the document's headings), `max_tokens?` (positive safe integer; the threshold for the outline, not an output cap; no default, so the whole file comes back unless it is given). Both additive in 0.38.0 |
| `brain_list` | `type?`, `tag?`, `status?`, `relevance?`, `limit?` (integer `1`–`100`, default `20`; the schema says `"type": "integer", "minimum": 1, "maximum": 100`. A fraction, `0`, a negative or a value over `100` is rejected as invalid input, a tool result with `isError: true` and no `structuredContent`, the convention every schema violation follows. **Breaking in 0.41.0 (#1351):** the schema was a plain `number` and the server clamped the value into 1–100, so `0` listed 1 and `500` listed 100), `path_prefix?`, `overview?` (boolean), `cursor?` (the three additive in 0.45.0, #3643) |
| `brain_graph` | `path`, `depth?` (default `1`), `direction?` (`outgoing`\|`incoming`\|`both`, default `both`) |
| `brain_read_many` | `requests` (1–20 of `{ path, section?, offset?, column?, expected_sha256? }`; no other key), `max_total_chars?` (integer `2000`–`40000`; `24000` when omitted), `max_item_chars?` (integer `512`–`40000` and at most `max_total_chars`; `8000`, or `max_total_chars` if smaller, when omitted). Additive in 0.45.0; see [Bounded multi-read](#bounded-multi-read-additive-0450-3642) |
| `brain_add` | `content`, `type?`, `title?`, `tags?` (comma-separated) |
| `brain_update` | `path`, `summary?`, `status?` (`active`\|`archived`\|`draft`), `relevance?` (`primary`\|`secondary`\|`historical`), `tags?` (comma-separated, replaces), `deadline?`, `next_review?` (ISO 8601; `""` removes), `append_content?`. Setting `status: "archived"` applies `brain_archive`'s relevance rule to the effective relevance (the `relevance` passed in the same call, else the document's): a `primary` or missing one becomes `historical` and `"relevance"` is listed in `changes`; an explicit `secondary` or `historical` stays (additive in 0.38.0) |
| `brain_archive` | `path`, `dry_run?` (default `false`) |

Read tools append an index-staleness warning when markdown files are newer
than their `indexed_at`; `brain_read_many` carries it, once, in its envelope's
`warnings` instead of a second content block.

<a id="grep-and-semantic-grep-additive-0460-6026"></a>

### Grep and semantic grep (additive, 0.46.0, #6026)

`brain_search` takes two more `mode` values, which answer with lines or
passages instead of ranked documents. Both read exactly the documents the
index covers: its markdown rows, under the same `exclude` rules as every other
mode, so `workspaces/`, the scratch area and the other excluded folders are
never searched, and archived documents only with `include_archived`. `type`,
`tag`, `relevance` and the date inputs filter them as they filter documents;
`rerank` and `sort` do not apply, `upcoming` applies its deadline filter only,
and `assets_only` is a tool error. `limit` counts lines or passages, under the
same cap of 50. In a hosted turn with a data tree both read that tree,
including the turn's applied changes.

- **`grep`**: a literal, case-sensitive match of `query` in each line of each
  document's file at its indexed path, frontmatter included; with
  `regex: true`, a JavaScript regular expression (an invalid one is a tool
  error). A regular expression runs in a worker and is stopped after 5
  seconds, which is a tool error naming the bound. A document reached through
  a symlink, or whose indexed path no longer holds a regular file, is not
  read. Documents are read
  in path order and lines in file order, and the search stops at `limit`. The
  result is `{ results: [], matches, warnings }`, each match
  `{ path, line, text, before, after }`: `line` is the line's number in the
  file from 1, `text` the line, and `before` and `after` up to two lines on
  each side. A line longer than 240 UTF-16 code units is cut to 240 around the
  match, with `…` at each cut end. `warnings` says when the search stopped at
  `limit` with more lines matching, and how many indexed documents could not
  be read.
- **`semantic-grep`**: the indexed chunks nearest the query embedding, best
  first, under the same vector rules and filters as `vector`. The result is
  `{ results: [], passages, warnings }`, each passage
  `{ path, heading, start_line, end_line, score, content }`: `heading` as
  `brain search --chunks` names it, `start_line` and `end_line` the chunk's
  first and last line in the file from 1, `score` `1 / (1 + distance)`, and
  `content` the chunk's text, cut to 1,200 UTF-16 code units with a trailing
  `…`. The lines are `null` when the index records none for the chunk and its
  text does not occur exactly once in the indexed body, or when the file no
  longer ends with that body. Without a usable vector lane it degrades as
  `vector` does: no passages, and the same warning.

`regex: true` with any other mode is a tool error. Pi's `brain_search` takes
`mode` (`hybrid`, the default, `grep` or `semantic-grep`) and `regex` with the
same meaning and returns the same lines as text: `path:line:text` for a match,
`path-line-text` for its context and `--` between matches, or one
`- path:start-end [heading]` entry and its content per passage, within its
30,000-byte output.

<a id="brain_list-paged-inventory-additive-0450-3643"></a>

### `brain_list` paged inventory (additive, 0.45.0, #3643)

Passing any of `path_prefix`, `overview` or `cursor`, even `overview: false`,
selects one bounded page of the shared paged inventory instead of the legacy
listing: `{ documents, next_cursor, total, truncated?, warnings }`, newest
`updated` first then by `path`, at most 30,000 UTF-8 bytes of compact JSON,
whole rows only. Every row keeps the six listing fields; `overview: true` adds
`summary`, `updated`, `deadline`, `indexed_at` and `indexed_body_bytes`, and a
row shortened to fit names the fields in `clipped`. `updated` is the
frontmatter date as indexed, not the file's mtime or project activity;
`indexed_body_bytes` is the UTF-8 size of the indexed body without its
frontmatter, never the whole file's size. `path_prefix` matches whole path
segments. `next_cursor` is `null` at the end; a malformed cursor, a cursor
from a listing with other filters or prefix, and a malformed prefix are tool
errors (`isError: true`, no `structuredContent`) naming the input. The page
carries the server's usual warnings, a stale-cursor warning when the index
changed since the cursor was issued, and, with `overview`, a warning for
listed sources changed after indexing or missing. Pi's `brain_list` takes the
same three inputs and returns the same page as compact JSON text, and pi's
`brain_search` takes `overview` to show each result's status, `updated`,
`deadline` and summary (whitespace collapsed, at most 300 code points)
within its 30,000-byte output, keeping whole results and ending with
`… <n> more result(s) omitted to fit the output budget` when they do not all
fit; without it pi's search output is unchanged. The fields, order, cursor,
bound and warnings are specified once in
[the paged inventory](../content-index-queries.md#paged-inventory-and-the-overview-projection).
A call with none of the three inputs returns the legacy `{ documents,
warnings }` byte for byte.

<a id="scoped-context-additive-0450-3644"></a>

### Scoped context (additive, 0.45.0, #3644)

`brain_context` takes two optional path lists, `include` and `exclude`; `brain
context` takes them as repeatable `--include` and `--exclude` flags and pi's
`brain_context` as `include` and `exclude` parameters. All three call one
assembler (`assembleContext`, `packages/core/src/lib/context-assembler.ts`),
which validates the scope (`parseContextScope`,
`packages/core/src/lib/context-scope.ts`) before anything is read.

- **Entries.** A repository-relative path. One ending in `/` is a folder
  prefix and covers everything under it at any depth; any other entry names
  exactly one file (`projects` is a file called `projects`, not the folder).
  There are no globs. An absolute path, a `.`, `..` or empty segment, `\`,
  `:` or a control character is refused: a tool error on MCP, a usage error
  (exit `1`, nothing on stdout, no query run) on the CLI, a thrown tool error
  on pi. Each list holds at most 64 entries of 1 to 512 characters.
- **Precedence.** An exclusion wins over an inclusion everywhere. With no
  include list, every path not excluded is in scope; with one, only the paths
  it covers. Include entries match case-sensitively; exclude entries match
  under Unicode compatibility case folding, so a differently cased spelling of
  an excluded path is still excluded. A file is also checked under its real
  path: an in-repository symlink to an excluded file is excluded, and one that
  leaves the root is unavailable.
- **Every lane.** The scope applies before a source file is opened, to the
  identity and current-focus documents, to the search pool (drawn from the
  scope's indexed paths, so nothing outside it takes a place or fills spare
  budget), to each hit's section expansion and to the `### Related`
  neighbours; an out-of-scope `_index.md` is passed over for the next one up.
  An include list that does not cover the identity or current-focus document
  leaves it out. The scope only narrows: it never makes readable what the
  index, policy or provider masks leave out.
- **Coverage.** A scoped call returns `coverage`: `{ exhaustive: false,
  include, exclude, excerpts: [{ path, lane, form, lines? }], omitted: [{ path, reason
  }], omittedMore, budgetExhausted }`. `lane` is `identity`, `focus`, `search`
  or `related`; `form` is `whole`, `cut`, `section`, `snippet` or `summary`.
  `lines` (additive in 0.45.0, #3683) is present only on a `search` excerpt
  widened to a folded chunk's span: a hit whose best chunk is made of whole
  sections, a short one merged into its neighbour, and whose match no single
  section holds becomes every section of that chunk, in source order, taken
  whole or not at all. The span is read from the source lines the index
  recorded for the chunk ([schema 17](frontmatter.md)), never inferred: it
  widens only when those lines are exactly a run of whole sections. A piece
  of a section the indexer split over several chunks records no lines and
  keeps its snippet, and so does a chunk whose index predates the lines. Any
  search hit whose file changed since the last index run (its SHA-256 is not
  the indexed one) keeps its snippet: no text the index has not seen is
  shown for it. `lines` is `[start, end]`, the 1-based
  file lines from the span's first heading (or first line) to its last line.
  `budgetExhausted` is true when an in-scope candidate was cut or left out for
  lack of budget, including a hit that kept its snippet because its section
  or span did not fit.
  `reason` is `budget` (an in-scope candidate with no room), `unavailable`
  (named or canonical but not indexed, missing, unreadable or outside the
  root), `not_ranked` (an exactly included path the query did not select) or
  `excluded` (an exactly included path an exclusion also covers). At most 64
  omissions are listed; `omittedMore` counts the rest. A briefing is ranked
  and budgeted, never an inventory: a path in scope that is in neither list
  was simply not selected. MCP adds `coverage` to `structuredContent` and a
  `### Coverage` note as the last content block; the CLI prints the note after
  the context, and pi appends it to the tool text and puts `coverage` in the
  result's `details`. The note is outside the token budget; it names the
  partial excerpts (`snippet` or `cut`), whose files hold more than the
  briefing shows, and the omissions, at most 20 of each.
- **Unscoped calls are unchanged.** Without an entry in either list, output,
  `structuredContent` and defaults are what they were: MCP and the CLI include
  identity and current focus by default; pi never does, scoped or not, since
  its session already loads them.

<a id="bounded-multi-read-additive-0450-3642"></a>

### Bounded multi-read (additive, 0.45.0, #3642)

`brain_read_many` reads up to 20 documents or sections under one size budget.
MCP serves it as `brain_read_many`, pi registers a tool of the same name with
the same input, and `brain read-many --json` prints the same envelope. All
three run one core operation (`readMany`,
`packages/core/src/lib/ops/read-many.ts`); the decision behind it is
[bounded-multi-read.md](../decisions/bounded-multi-read.md). `brain_read` is
unchanged: its output, its whole-file default and its uncapped `max_tokens`
threshold are what they were, and so is the hosted `brain_read_base`.

- **Unit.** Every size is UTF-16 code units of compact JSON,
  `JSON.stringify(x).length`, field names, quoting, metadata and escaping
  included. The whole envelope is at most `max_total_chars` and each item at
  most `max_item_chars`. UTF-8 bytes can be up to three times that.
  `est_tokens` is `ceil(chars / 4)`, an estimate, never a provider count.
- **Refused whole.** A call that fails the schema, sets `column` without
  `offset`, sets `max_item_chars` above `max_total_chars`, or whose caps
  cannot hold a `budget_exhausted` stub for every request (or a stub within
  `max_item_chars`) reads nothing: a tool error on MCP and pi, a usage error
  (exit `1`, nothing on stdout) on the CLI. Nothing is clamped.
- **Envelope.** `{ items, truncated, max_total_chars, max_item_chars, warnings }`.
  `items[i].index === i`, in request order, which is the caller's priority.
  Before each item the call reserves room for a stub for every later request,
  so a later request is answered, at worst, as `budget_exhausted`, never
  dropped. `truncated` is true when an item is an `outline`, an `error`, or a
  `partial` with a `next`. `warnings` holds the call's tool warnings once: on
  MCP the read tools' config, module-load and stale-index warnings; the CLI
  and pi have none.
- **Items.** Each has `index`, `path` (as given), `section` when asked, and a
  `kind`:
  - `full`: `sha256`, `content`. `content` is byte for byte what `brain_read`
    returns for the same `path` and `section`.
  - `outline`: the scope does not fit and has headings to choose between (a
    section needs a subheading). `sha256`, `bytes`, `chars`, `est_tokens` (of
    the scope), `frontmatter` (whole document only, when it fits whole;
    otherwise `frontmatter_chars`), `headings: [{ level, text, est_tokens }]`
    in document order while they fit, `omitted_headings` when some did not,
    and `next: { offset: 1 }`. An outline that could hold no heading is not
    returned; the scope is paged instead.
  - `partial`: the scope has nothing to choose between, or `offset` was given.
    `sha256`, `bytes`, `chars`, `est_tokens`, `offset`, `column` (when not
    `0`), `lines` (of the scope), `returned_lines` (lines touched, one cut
    short included), `text` and, unless the page reaches the end, `next: {
    offset, column? }`. A page takes whole lines while they fit, then the
    fitting prefix of the next line, cut on a code point. Requesting `next`
    each time and joining every page's `text` reproduces the scope exactly.
  - `duplicate`: `of`, the index of an earlier request that resolves to the
    same file (through spelling and in-root links) with the same section
    (compared as `section` text matches a heading's text, so a leading label
    and the full heading it selects are not duplicates), `offset`, `column` and
    `expected_sha256`. That item stands for both, whatever its kind.
  - `error`: `code`, `message` (fixed text, never a host path), and `sha256`
    and `headings` where noted.
- **Error codes.** `refused` (the path is absolute, has a `..`, colon or
  backslash segment, or leaves the root through a link: `brain_read`'s rule),
  `not_found`, `not_a_file`, `too_large` (over 4 MiB, checked again after the
  read), `work_limit` (the call has read 16 MiB of distinct files),
  `read_failed`, `section_not_found` (with `sha256` and as many of the
  document's heading texts as fit in `headings`; for a leading label that
  selects headings of different text, `brain_read`'s rule, only those
  headings, with the message "Several sections match; headings lists them."
  or, when not all fit, "Several sections match; headings lists N of the M
  that match.", additive in 0.46.0, #5706), `source_changed` (the file's
  SHA-256 is not `expected_sha256`; carries the current `sha256`),
  `bad_offset` (past the last line, past the end of the offset line, or a
  `column` that splits a surrogate pair; carries `sha256`) and
  `budget_exhausted`. One item's error never fails the call. Consumers
  tolerate unknown codes.
- **Versions.** Each distinct file is read once per call, so every item of
  it names the same `sha256`: the SHA-256 of its bytes, the hash
  `brain_read_base` calls `expectedBaseHash`. It is a retrieval version, not a
  hosted write receipt: pi's `brain_read_many` records no write base.
- **Authority.** Each request is resolved as one `brain_read` resolves it, by
  the same resolver on each surface, and read through the filesystem the
  caller runs in, so provider masks and data trees apply as they do to
  `brain_read`. MCP marks it `readOnlyHint: true`; both backends auto-allow it
  as they do `brain_read`, it is in the Claude voice posture, takes no lock,
  waits at the index barrier like `brain_read`, and the turn journal observes
  it as `unproven`. Schedules do not accept it.
- **Cancellation.** The signal is checked before every request and before
  and after every file read. A cancelled call rejects with no partial result:
  MCP passes the request's abort signal, pi the tool's and the turn's.
- **CLI.** `brain read-many <path>... [--max-total-chars N] [--max-item-chars
  N]`, or `--input <file.json>` / `--stdin` with the MCP input object. `--json`
  prints the envelope as compact JSON, so the printed text is the text the
  caps count; human mode prints one labelled block per item.

<a id="external-compute-tools-additive-0450-3107"></a>

### External compute tools (additive, 0.45.0, #3107)

`brain mcp` serves six `brain_compute_*` tools after the eight document tools
and before module tools. They call the same core operation set as
[`brain compute`](cli.md#external-compute-additive-0450-3107) and return the
same envelopes: a success as `structuredContent` with its compact JSON text
copy, a refusal as a tool result with `isError: true` carrying
`{ ok: false, error: { code, message } }` in both. A schema violation is the
usual tool error without `structuredContent`. An operation that fails inside
the server instead of refusing (an unreadable state directory, for example)
is also a tool error without `structuredContent`, with the fixed text
`Error: <tool name> failed inside the brain MCP server; its log has the
details`: the thrown message, which can name local paths, goes only to the
server's stderr.

| Tool | Annotations | Inputs | Result |
|------|-------------|--------|--------|
| `brain_compute_health` | readOnly, openWorld | `provider?` | the `health` envelope |
| `brain_compute_plan` | readOnly, not openWorld | `provider`, `argv`, `cwd?`, `env?`, `source?`, `artifacts?` (`[{ path, max_bytes? }]`, default cap 1 MiB), `lease_seconds?`, `retain?` | the `plan` envelope |
| `brain_compute_run` | not readOnly, not destructive, not idempotent, openWorld | as `brain_compute_plan` | the `run` envelope, returned once the command has started |
| `brain_compute_status` | not readOnly, not destructive, idempotent, openWorld | `job` | the `status` envelope |
| `brain_compute_cancel` | destructive, idempotent, openWorld | `job` | the `cancel` envelope |
| `brain_compute_collect` | not readOnly, not destructive, idempotent, openWorld | `job` | the `collect` envelope |

Every input schema is a closed object (`additionalProperties: false`), pinned
with the others in `mcp-input-schemas.json`. No input names a caller, a
principal, a session, a credential or a vendor id: the caller is
`{ kind: "mcp", principal: <the server process's operating-system user> }`,
and a job is addressable only by the caller kind and principal that started
it. `status`, `cancel` and `collect` advance the job they report.

The six tools are registered whatever the brain's configuration says, with
fixed names, order, descriptions and schemas, so a session's tool roster does
not change when compute is configured, disabled or reconfigured; an
unconfigured or unavailable provider refuses at call time
([provider-history.md](../decisions/provider-history.md)). Status and cost
appear only in results the agent asked for.

`brain_compute_run` does not wait for the job. While the server process
lives it advances the jobs it started through the same `status` operation,
one visit at a time with backoff (2 s rising to 15 s), at most 16 visits a
pass to the least recently visited jobs first and up to 256 jobs tracked,
until each has ended and its cleanup is settled. A job whose visits throw
five times in a row is no longer advanced, and the server logs it on stderr. Closing the server stops those
visits and cancels nothing: a job is then bounded by its lease, and the next
`status`, `cancel`, `collect` or `brain compute reconcile` settles it.

<a id="hosted-authoritative-application-tools"></a>

### Hosted authoritative application tools

Hosted turns route authoritative Markdown through the server-owned application
boundary. Standalone terminal `brain mcp` names and schemas above are unchanged.
Claude registers the tools below under `mcp__brain-ui__`; pi uses the unprefixed
names. Hosted Claude disallows project `mcp__brain__brain_add`,
`mcp__brain__brain_update` and `mcp__brain__brain_archive`.
Hosted interactive Claude keeps native `Write`/`Edit`/`NotebookEdit` registered
across governed, strict and voice turns. Governed typed natives are auto-allowed
when configured, under existing stale-read, write-lock, journaling and protected
mount controls. Strict and voice native calls refuse at call time before
execution or an approval card, including with settings or remembered allows;
server application tools retain their existing per-turn authority. Autonomous
registration and authority are unchanged (#2022, #2048 A).

| Tool | Exact input (unknown keys refuse) |
| --- | --- |
| `brain_read_base` | `{ path: string, offset?: integer ≥ 1, limit?: integer ≥ 0, column?: integer ≥ 0 }`; returns `{ expectedBaseHash, bytes, lines, content }` for a whole document, or `{ expectedBaseHash, bytes, lines, offset, column?, returnedLines, text, nextOffset?, nextColumn?, hint? }` for a page ([paging](#brain-read-base-paging)) |
| `brain_add` | `{ content: string, type?: string, title?: string, tags?: string[], target?: string, expectedBaseHash?: string \| null }`; deterministic server capture plans and validates its current base when absent |
| `brain_update` | `{ path: string, expectedBaseHash: string \| null, summary?: string, status?: "active" \| "archived" \| "draft", relevance?: "primary" \| "secondary" \| "historical", tags?: string[], deadline?: string, next_review?: string, append_content?: string }` |
| `brain_archive` | `{ path: string, expectedBaseHash: string \| null, dry_run?: boolean }` |
| `write_file` | `{ path: string, expectedBaseHash: string \| null, content: string }` |
| `edit_file` | `{ path: string, expectedBaseHash: string \| null, old_string: string, new_string: string }`; nonempty old string must occur exactly once |
| `apply_staged_changes` | `{ files: [{ path: string, expectedBaseHash: string \| null, content: string }] }`; 1–32 unique named files, no command field |

<a id="brain-read-base-paging"></a>

`brain_read_base` paging (#1624; **breaking** in 0.42.0 under the maintainer
ruling on that issue). The result is one compact JSON text block whose first
key is always `expectedBaseHash`, the server's SHA-256 of the **whole**
document, never of a page; `bytes` is its UTF-8 size and `lines` its line
count. A call without `offset`, `limit` or `column` returns the whole document
as `content` while its JSON-escaped text fits the 40,000-character page budget
(`BRAIN_READ_BASE_PAGE_CHARS`). A larger document, or any ranged call, returns a
page instead, with no `content`: `text` holds lines from `offset` (1-based,
default 1) with their line terminators kept, at most `limit` of them and never
more than the budget, so concatenating every page's `text` reproduces the
document. `returnedLines` counts them, and `nextOffset`, present while text
remains, is where the next page starts. A line longer than the whole budget is
cut on a code point; the page then carries `nextColumn`, the UTF-16 offset
inside line `nextOffset` to pass back as `column`, and a page that starts
there echoes `column`. `limit: 0` returns the hash and sizes with an empty
page. `hint` is present only when a call without a range was too large to
return whole. The budget keeps every result under the Claude Agent SDK's
50,000-character tool-result persistence threshold and inside its uncounted
MCP pass-through size (length / 4 within half its default 25,000-token
`MAX_MCP_OUTPUT_TOKENS`), so the hash is never spilled to a file.

The break: before 0.42.0 every result was `{ content, expectedBaseHash }`.
A call without a range on a document over the budget no longer carries
`content`; a consumer that needs the whole text reads the pages in turn.
Documents within the budget keep `content`, now with `bytes` and `lines`.

Hashes are lowercase SHA-256 of complete UTF-8 bytes; `null` means exclusive
creation. Pi may omit a tool's base hash only when a preceding read in the same
turn supplied it (a paged `brain_read_base` supplies the whole-document hash);
a write with no read is create-only. The server application
request is `{ principalId, turnId, input: { operation, ...toolInput } }`;
identity is bound by the trusted host, never taken from tool arguments. Operations
are `add`, `update`, `archive`, `write`, `edit` and `staged` only. No command replay,
filesystem handle, policy-derived authority or standing grant is accepted.

The request and combined proposed Markdown each have a 1,048,576-byte UTF-8 bound.
The Markdown operations support only ordinary UTF-8 `.md` files. The separate
PNG mask application below is the sole binary exception. Paths are exact root-relative names,
up to 1,024 characters: no traversal, hidden path components, backslashes or
control characters. Policy paths and ancestors (including case/Unicode variants),
symlinks, multiple-link files and changed directory topology refuse. Existing
content must match the exact stated base, including after approval/lock admission.
Unsupported hosts refuse; descriptor-anchored I/O currently requires Linux procfs.

Every call rechecks current principal/turn authority and operation membership.
Archive and an update setting `status: "archived"` retain their explicit permission;
ordinary permitted writes/edits add no confirmation. Voice retains capture and
append/update, excludes archive/raw/staged writes, and cannot grant. Unattended
rosters supply no new authoritative grant. Direct backend calls without an
application bridge retain their existing enforced roster, permission checkpoints
and writer-yield behavior. Hosted routing begins when the host binds that bridge.
Cancellation before commit changes no
Markdown; the synchronous commit burst completes before cancellation can interleave.
All effects actually reaching Markdown are recorded, including a partial I/O
failure. Disposable-index failure after commit does not report the write as absent.
The in-process lock does not coordinate external terminal writers.

Application results are `{ ok: boolean, message: string, changes:
[{ path: string, contentHash: string | null }], code?: string,
indexed?: boolean, indexStatus?: "pending", outcome?: object }`. A null result hash denotes a removed
source. `changes` names only committed effects.

**Deferred indexing (breaking, 0.44.0, #2835).** A committed application returns
as soon as its Markdown is durable, with `indexed: false` and `indexStatus:
"pending"` and no `indexError`; an `add` result's `outcome` carries the same two
fields. Pending is not a failure. `indexed: true` is never reported for queued
work. The host batches the exact committed paths of every application and runs
one targeted index update, in the same isolated maintenance worker, at the next
index-dependent read or at the end of the turn, whichever comes first. A brain
whose index holds no Markdown yet, or cannot be trusted for a targeted update,
gets a complete build instead. Index-dependent reads are every tool of the
brain's own MCP server (`mcp__brain__*`), pi's `brain_search`, `brain_context`,
`brain_read`, `brain_list`, `brain_graph` and `brain_read_many`, either backend's shell, and capture
planning for `add`; each waits for every application committed before it, in
any turn, before it runs. File reads and host application tools do not wait.
When the update fails, the waiting read is refused with a message that names the
committed paths and the index error, and never runs against the stale index; an
`add` refuses with the additive code `index_stale` and changes nothing. The
paths stay queued, and the next reader or turn end retries. The Markdown stays
committed throughout. The `brain_application` Activity event records
`indexed: false` with `indexStatus: "pending"`; each later outcome appends a
`brain_application_index` event `{ applicationId, indexed, indexError?,
changeCount }` naming it, failure once and success once, before the turn's
terminal record. No earlier result or provider message is rewritten. A failed
turn-end update is on that record, and its paths are retried by the next reader. A refused result is visible to
the agent and recorded as a server-authored `brain_application` activity event;
policy denial, provider-mask refusal (`provider_masked`, #2690; whole-tool for `query_activity`, `inbox_list` and `inbox_get`, #2698, and the schedule tools, #916; an autonomous origin thread without compatible provenance, #2741), alias denial, topology change, stale base, revoked authority,
membership, permission, invalid request, unsupported kind/host, payload and
cancellation errors never silently merge or replay. Error codes are additive;
consumers tolerate unknown codes. Claude wraps the result in MCP text with
`isError: !ok`; pi returns successful results as text/details and throws refused
results through its existing tool-error path.

CLI commands encountering `EROFS` exit 2. On Linux, known write forms also
refuse a read-only brain mount before entering handlers which collect per-file
errors; dry-run forms and read-only commands remain available. Since #1460, a
dry-run form is one whose handler suppresses its writes under the flag
(`brain archive --dry-run`, `brain tags --apply --dry-run`, the `hygiene` and
`config media` previews, `brain storage pack --dry-run`, `brain sync stash
--dry-run`). A `--dry-run` the command ignores, as `index` and `process` do, is
refused like the write it runs, and so is a
`--dry-run` after a bare `--`, which is a literal argument. The same
classification decides the refusal to modify a directory with no brain.config,
read as the command parses: flags may come before the subcommand
(`brain hygiene --json reconcile` is a reconcile). One exception keeps its
earlier rule: `brain hygiene next` is refused there in every form, its
`--dry-run` preview included, while on a read-only mount that preview runs
like the other hygiene previews. Since #2038,
`brain render` checks that its input is inside the brain and exists before this
refusal: an outside or missing input is a usage error (exit 1), even on a
read-only brain. Stdin (`-`) and reference forms have no input path to check.
Other commands retain their existing error precedence. Machine mode emits
`{ schema_version: 1, ok: false, error: { code: "read_only_brain", message: string,
tool: string } }`. The message states that the brain is read-only here and names
`brain_add`, `brain_archive`, or `apply_staged_changes` for the corresponding
hosted effect, including the Claude spelling. The `tool` field keeps that value
for every command. Additively since #1626, the pre-check asks about the
directory a command writes: `brain scratch` and a `brain render` sent to
`--scratch` (or rendering stdin without `--out`) check `.brain/scratch/`,
which a hosted worker binds writable, so they run there. For `brain render`
and `brain image` into the read-only brain the message names `--scratch` as
the route and says to link the printed path; when `.brain/scratch/` is
read-only as well it states that condition, points to the sandbox note for the
reason, and says nothing written now is kept; it does not guess the host's
mount reason. For `brain scratch` it
says the scratch area is read-only and nothing was removed. Nothing is staged or replayed;
read-only commands continue to work. Writable index connections retain SQLite WAL
sidecars after clean close, so a read-only mount can read the checkpointed index
without recreating sidecars. Human mode prints the same message to stderr.

<a id="hosted-png-mask-application-additive-1037"></a>

### Hosted PNG mask application (additive, #1037)

Claude hosted turns run the CLI and its descendants inside the mandatory isolated
worker, including project stdio MCP servers. A failed boundary probe refuses before
runtime initialization. Hosted brain writes use the structured tools above instead
of built-in Write, Edit and NotebookEdit; unsupported notebook effects refuse.
Scratch is separately writable. Ordinary sessions persist and resume native JSONL
transcripts outside the brain through parent-owned, alias-refusing snapshots.

`BackendBridge.applyImageMask?(input: BrainMaskInput)` is the narrow binary
application callback. `BrainMaskInput` is `{ imagePath: string, maskPath: string,
png: Uint8Array }`; `BRAIN_MASK_MAX_BYTES` is 8,388,608. It returns the existing
`BrainApplicationResult`. The host binds principal and turn identity and accepts
only the exact bytes returned by that turn's browser editor. No worker-supplied
identity, arbitrary binary kind, command or destination is accepted.

Only PNG-signature bytes within the cap may replace the submitted existing image's
backend mask filename (Claude: `raft-mask.png`; pi: `raft.mask.png` for `raft.png`),
selected by the server’s backend identity, beside the source or
under `.brain/scratch`. Image and previous mask hashes are captured before the
editor opens and rechecked under the application lock and immediately before
commit. Policy/ancestor paths, traversal, hidden metadata outside scratch,
symlinks, multiple-link files and changed directory topology refuse. Authority,
turn membership and cancellation are rechecked at application time; voice cannot
request or apply masks. Scratch prerequisites are unchanged. Scratch pruning runs
under that same authority/lock and records actual removals alongside the mask.

The existing `request_image_mask` name, input and result remain unchanged. Its
`maskPath`, `imagePath`, `bytes` and `note` still describe the saved PNG. Refusals
change no files and appear as tool errors and recorded application results.
Only committed effects enter `changes`, including an effect followed by a later
I/O or prune failure. PNG effects do not enter the disposable Markdown index.
The Markdown byte cap and supported file kinds above remain unchanged.

<a id="hosted-markup-layer-application-additive-0450-3975"></a>

### Hosted markup layer application (additive, 0.45.0, #3975)

`request_image_markup` asks the user to draw what an image edit should change:
arrows, ellipses, freehand strokes and short text notes. A mask says where
pixels may change; markup says what to change. The layer is for
`brain image --ref <imagePath> --markup <markupPath>` with the same image as the
first `--ref`, never for `--mask`.

- **Input:** `{ imagePath: string, instruction?: string }`. `instruction` is at
  most 200 characters and is shown as plain text after "Agent asks:".
- **Result payload:** `{ imagePath, markupPath, width, height, bytes, marks:
  { pen, arrow, ellipse, text }, notes, note }`. `markupPath` is repo-relative
  and always under `.brain/scratch/markup/`. `width` and `height` are the
  source's displayed size after EXIF orientation, which the layer matches.
  `notes` are the note texts in placement order.
- **Refusals** are tool errors that write nothing: the user closed the editor
  (`The user closed the markup editor`), a voice or no-grant turn, no connected
  client that declared `imageMarkup`, an unreadable or changed source, and every
  application refusal below.

The operation is host-owned end to end:
`BackendBridge.requestImageMarkup?(input)` opens the editor, takes the layer over
the bounded [upload route](../http-api.md#markup-layer-upload-additive-0450-3975),
writes it and resolves with the payload. The backend never holds the layer's
bytes or names a destination. A host without the callback refuses the tool;
there is no fallback writer. The callback is installed only for Claude and pi
turns that may apply to the brain.

**The source.** It must be an existing PNG, JPEG or WebP file in the brain:

- an exact repository path, with no traversal and no hidden or policy segment;
- an ordinary file with one link, at most `BRAIN_MARKUP_SOURCE_MAX_BYTES`
  (134,217,728) bytes;
- a header the CLI can read, of at most 16,777,216 pixels.

Its SHA-256 and displayed size are read before the editor opens, and the
`markup_request` frame carries that size.

**The layer.** `BRAIN_MARKUP_MAX_BYTES` is 52,428,800 (50 MiB, the CLI's
"50 MB"). The cap is inclusive: exactly 52,428,800 bytes is accepted and one
byte more is refused. A layer must also:

- be a PNG with an alpha channel;
- be exactly the source's displayed width and height;
- decode completely: non-interlaced, its image data exactly the size its header
  promises, with valid row filters;
- not be fully transparent.

The first two are `markupProblem`'s rules (#3785), read through the same header
reader; the last two refuse a fabricated header or an empty drawing.

**The destination.** The server chooses
`.brain/scratch/markup/<stem>.<sha8>.markup.png`:

- `<stem>` keeps the letters, digits, `.`, `_` and `-` of the source's file
  name, and never starts with a dot;
- `<sha8>` is the first eight hex digits of the source hash.

A later submission for the same source takes `-2`, `-3` and so on. The layer is
staged in a temporary the server holds open, then linked onto its name, so it
never replaces an entry: an earlier receipt's layer, or anything planted at the
name, keeps its bytes. The published entry must be that held inode with exactly
the validated bytes, in an unmoved directory; otherwise the server removes the
name it just created and refuses. The effect is recorded as soon as the layer
exists, so a later cleanup or durability failure never hides it.

**Rechecks.** The scratch rules apply unchanged: `.brain/scratch/` must be a real
directory that git excludes. The source hash and size, the directory chain's
topology, policy-protected targets, principal, turn, authority holds,
cancellation and membership are rechecked under the application lock,
immediately before the layer is linked. Voice cannot request or apply markup.
The scratch prune runs under the same authority, keeps the new layer and
records its actual removals.

Only committed effects enter the recorded `BrainApplicationResult.changes`. No
mark counts, notes, labels or limits enter the provider-facing history beyond
the tool's own result. `request_image_mask`, its 8 MiB cap and the general
`MAX_CLIENT_FRAME_BYTES` (12,000,000) are unchanged.

<a id="chat-ui-in-process-tools-mcp__brain-ui__"></a>

### Chat-UI in-process tools (`mcp__brain-ui__*`)

**Interactive roster stability (#2048).** Each backend offers its complete
first-party deployment tool roster in deterministic order on every interactive
turn, including voice-first sessions. A temporary missing handler, no-grant
surface or strict sandbox fallback does not remove tools, schemas or descriptions.
Registration grants no authority. Unavailable bridge calls return a model-readable
refusal before opening a permission card or invoking the privileged handler;
voice and no-grant turns refuse visual pickers, image masks, image markup
(#3975), policy proposals and inbox mutations. Claude keeps native `Write`, `Edit` and `NotebookEdit` registered
and refuses them at call time on strict/voice turns, including settings or
remembered allows. Governed typed calls retain their stale-read and write-lock
checks. Pi still rejects voice dispatch before a provider request: the stable
roster does not add a voice posture. Restricted autonomous rosters remain exact
server authority and are outside this interactive stability rule. Existing tool
names, inputs and result shapes are unchanged. Hosted legacy project-MCP
shadowing uses the session-stable trusted
`StartTurnRequest.applicationAuthority: "server"` declaration even when its
route handler is absent; direct unhosted consumers retain their legacy tools.
See [the package API](package-api.md#stable-hosted-application-roster-2048).

**Per-deployment capabilities (breaking, 0.46.0, #6503 for Claude, #6511 for
pi).** On both first-party backends, a new interactive session's roster
includes external compute, Apify,
the host GitHub tools, Gmail with Calendar and, since 0.47.0 (#916), the
[schedule tools](#schedule-tools) only for the capabilities the
deployment has configured when the session is created
(`StartTurnRequest.configuredCapabilities`; omitted, the first four). The UI server
counts one as configured when the server setting it cannot work without is
present: a credential bound by `BRAIN_UI_COMPUTE_KEYS`, `APIFY_TOKEN`,
`BRAIN_UI_GITHUB_TOOLS_TOKEN`, `BRAIN_UI_GOOGLE_HOME` or
`BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS`. The session keeps
that set for its life: on resume its tools, auto-allow list and brief stay
what they were, whatever the configuration says now, so a capability
configured mid-chat reaches new chats only. A session opened before 0.46.0
keeps the first four and never gains the schedule tools. A tool outside the session's set is neither registered nor
auto-allowed, and every permission path refuses it (on pi, its permission
decision). The per-turn capabilities fact names none of the others as
available; it mentions the schedule tools only in a session that has them.
Inside a retained capability, policy, account and provider checks
still refuse at call time, as before. The roster never changes within a
session; it is chosen once, at creation
([the ruling](../decisions/configured-capability-roster.md)).

The chat-UI backends register an in-process MCP server under the `brain-ui`
key; its tool names are equally stable. `ask_user`, `ask_user_form` (additive in 0.40.0), `ask_user_rank` (additive in 0.40.0), `ask_user_list` (additive
in 0.40.0), `get_current_location`, `request_image_mask` and
`request_image_markup` (additive in 0.45.0, #3975) bridge to the connected
browser. `query_activity`
(read-only) reads the host's activity record — scopes `running` | `recent` |
`run` | `rollups` | `inbox` | `roadblocks` (additive in 0.42.0); results are wrapped in a data-only delimiter
(nonce-suffixed per call) because they can contain free text from past runs.
Host turn lifecycle envelopes are excluded from every `query_activity` result:
their milestones, phase arrays, host events and missing-evidence diagnostics
remain on the owner-facing Activity API and stream. A lifecycle-only run query
returns its `runId` without the envelope. This also removes the pre-existing
admission/journal lifecycle fields from recent, full and pruned run queries;
already recorded provider messages are never rewritten.
Host maintenance receipt spans are left out of a `run` result too, so a retained
run of nothing but receipts, such as `native-stage:<stage>`, answers with
`spans: []`. Once retention has removed a run's spans and it has neither a
rollup nor a lifecycle, `run` answers `{ error: "unknown run <id>" }`, as for a
run nobody recorded (#5924); one with only a lifecycle left still answers its
`runId`. [The REST read](http.md#activity-host-timing-envelopes-additive)
answers `404` for the same missing record.
A turn's `query_activity` reads only what the principal that started the turn
may read, by the rule the Activity stream and REST reads follow
([the run's account](http.md#activity-reads-reach-the-runs-account-5933)): the
runs of that principal's account, and host material (a run no record
attributes to a principal, or a system principal's) and the host-wide
aggregates only when that principal is the host's owner (#5942). `running`,
`recent` and `rollups` leave out every
other run, chosen before `limit`. `run` answers another account's run or
lifecycle exactly as a run nobody recorded (`{ error: "unknown run <id>" }`).
`rollups` names `lastDigestAt`, and `inbox` lists intents, only for the host's
owner; anyone else gets no `lastDigestAt` and `intents: []`. `roadblocks` folds
only the episodes of turns the caller may read, and an episode no turn names is
host material. An episode whose run placement cannot be read is left out, and
the host log records it once per call as a WARN naming the failed check and the
failure's class, instead of failing the call (#5946).
A turn whose principal is unknown, revoked or expired reads
nothing, answered as an empty record. No result changes shape.
The `roadblocks` scope reads retained governance episodes rather than prunable
Activity details. Optional `hoursBack` is an integer from 1 to 2160 (default
24), and `limit` is an integer from 1 to 100 (default 20), applied separately
to each ranking after selected episodes in the window have been aggregated.
Optional `remedy` is `actionable` (default), `all`, `guidance`, `capability`, or
`abandoned` (#2034). Actionable excludes abandoned episodes before aggregation,
rankings, totals and examples; all includes them, and a named remedy selects
only that class. Abandoned indicates one unresolved failure with no retry and
an eligible later successful step; it does not prove intent was satisfied. The
result has `windowHours`, `episodes` (valid episodes), `totalGroups`,
`unavailableEpisodes` (unsupported versions or invalid stored payloads), and
four arrays of groups: `byCount`, `byTokens`, `byCostUsd`, `byTime`.

Each group has the classifier's normalized `signature`, episode `count`,
`remedies: { guidance, capability, abandoned }` counts, `resolved` count,
`resolutionRate` (resolved/count), `waste: { tokens, costUsd, ms,
unknownTokens, unknownCostUsd }`, and up to five distinct `exampleTurnIds`
in event-id order. Mixed remedy counts retain all selected classes. Historical version-1 evidence
is read as recorded, without synthesizing abandoned classifications. Waste totals sum
measured values only; tokens/cost remain `null` when none were measured, and
the unknown counts disclose incomplete coverage. A genuine measured zero is
zero. Rankings descend by their named metric; unknown totals follow measured
totals, ties descend by episode count then ascend by signature (code-point
order). No combined weighted waste score or inferred price is introduced.
All data remains on the host; no UI or external telemetry is added. Invalid
roadblocks parameters become tool errors without changing other scopes.

`show_block` (side-effect free, always registered) renders one of the kit's
answer blocks inline in the answer, or the follow-ups the model offers under
it (`suggestions`); it validates its argument and echoes it, and rejects a `link` block whose
address the link policy refuses, and a `tracker` block with any event whose address it refuses.
The bridge tools are declared once as **tool contracts** in
`@schlessera/brain-ui-sdk/tool-contracts` (also re-exported from `/server` and
`/client`); their names and Claude-side input schemas are stable.

**Schema representation (#563):** `show_block` now writes its unchanged
`tone`, `valueTone` and `icon` inputs once as shared definitions, and omits
field descriptions already stated by the tool description. The Claude MCP
listing uses draft-7 `definitions` and local `$ref`; Pi uses draft-2020-12
`$defs` and local `$ref`. Consumers resolve these references according to the
advertised schema dialect. Tool names, accepted fields, validation, handler
results and rendered blocks remain unchanged; this representation update ships
in a minor without a `schema_version` change. The choice and measured limits
are recorded in [the design-kit decision](../decisions/design-kit.md).

**Compact bridge schemas (additive, 0.46.0, #6504):** a Claude interactive
session created since 0.46.0 lists `show_block`, `ask_user_form` and
`ask_user_list` from `COMPACT_SHOW_BLOCK_DESCRIPTION` /
`COMPACT_SHOW_BLOCK_INPUT_SCHEMA`, `COMPACT_ASK_USER_FORM_DESCRIPTION` /
`COMPACT_ASK_USER_FORM_INPUT_SCHEMA` and `COMPACT_ASK_USER_LIST_DESCRIPTION` /
`COMPACT_ASK_USER_LIST_INPUT_SCHEMA` (exported from
`@schlessera/brain-ui-sdk/tool-contracts`, `/server` and `/client`). Each
accepts exactly what the original accepts, with the same fields, types,
bounds, required fields and closed objects. Only the prose moves:
`show_block`'s field descriptions give way to one paragraph of rules on each
`kind`'s variant, and the tool description keeps the rules every kind shares;
the two ask tools state their field rules in the tool description. `show_block`
references `tone`, `valueTone` and `icon` as bare draft-7 `$ref`s, and
`ask_user_form` defines `showIf`, `option` and `item` once under
`definitions`. Which form a session lists is fixed when it is created and
retained with its request shape (`bridgeSchemas: "compact"`); a session created
before, an autonomous run and the Pi backend list the original descriptions
and schemas, byte for byte. Tool names, handler results, payloads and rendered
blocks are unchanged. See [the ruling](../decisions/compact-bridge-schemas.md).

<a id="tool-component-contracts"></a>

### Tool component contracts

A contract is `{ name, description, input, brief }`, plus `payload` when the
tool's result is meant to be rendered as a component rather than read as text:

| Contract | Payload in `output` | Rendered as |
|---|---|---|
| `ask_user` | `{ questions, answers, annotations? }` | the picker's answered state |
| `ask_user_form` (0.40.0) | `{ answers, visibleNodes }` — typed answers by visible node id; the request is not echoed | one conditional form and its visible-path answered record |
| `ask_user_rank` (0.40.0) | `{ order, unchanged }` — every requested id exactly once; the request is not echoed | final numbered order rebuilt from input and result |
| `ask_user_list` (0.40.0) | `{ answers, skipped, notes? }` — the request is not echoed | the list card's answered record, rebuilt from the call's input plus this |
| `get_current_location` | `{ latitude, longitude, accuracyMeters, place?, address?, addressComponents?, note?, retrievedAt }` | a map card: the fix as a pin, the shoreline from `GET /api/geo/coastline` when the server has it |
| `request_image_mask` | `{ maskPath, imagePath, bytes, note }` | a mask result |
| `request_image_markup` (0.45.0) | `{ imagePath, markupPath, width, height, bytes, marks, notes, note }` | the markup receipt: the layer over the hatched source, its marks, notes, size and paths |
| `query_activity` | **none** | prose in a nonce-delimited data block |
| `turn_temp` (0.42.0) | **none** | JSON usage or purge receipt |
| `show_block` | `{ block }`, the validated input echoed | the block, inline at the call's position in the answer; `suggestions` alone is drawn under the answer instead |

**Pending ask IDs.** `ask_user`, `ask_user_list`, `ask_user_rank` and
`ask_user_form` share one request ID space across turns. While an ID is
pending, including a deferred question still awaiting its answer or whose late
answer has not reached the backend yet, the host
rejects a second call with `Duplicate ask-user request id` and logs one ERROR
with `request.id`. It emits no second card or waiting status. Only the original
request receives its answer or cancellation.

Backends that retried `ask_user` or `ask_user_list` by opening the same ID
again in the same turn must keep the original pending promise instead.
Use a fresh tool-call ID for each distinct question. A client retrying
delivery of an answer keeps the original request and submission IDs under
the [receipt rules](wire.md#interactive-answer-receipts-breaking-910).

**A deferred ask (additive, 0.46.0, #5691).** Each of the four ask tools may
instead return `ASK_DEFERRED_PAYLOAD`, the one fixed result
`{ deferred: true, message }`, when nobody answered within the host's grace
window (`ASK_GRACE_WINDOW_MS`, two minutes, from
`@schlessera/brain-ui-sdk/tool-contracts`). The message tells the model to end
its turn; a further tool call in that turn is refused with
`ASK_DEFERRED_GUARD_REASON`, and a batch of such calls ends the turn. A message
the owner sent into the turn before the ask, which the model reads only after
the deferral, keeps its tools: the model's calls in reply to it run (#6498,
[decision](../decisions/deferred-question-gaps.md)). The
answer arrives as the next user message, labelled with the call's id
([wire](wire.md#deferred-questions-additive-5691)). A client that switches on
the payload must accept this shape (`isAskDeferredPayload`,
`isAskDeferredOutput`) and draw the card as awaiting its answer, not as
answered or dismissed. The four tool descriptions end with the fixed
`ASK_DEFERRAL_DESCRIPTION`.

#### `turn_temp` (additive in 0.42.0, #1703)

Both hosted backends expose `turn_temp` (Claude spelling:
`mcp__brain-ui__turn_temp`) for interactive and voice turns, without approval.
Restricted autonomous turns do not register it.

- **Input:** `{ action: "usage" | "purge", paths?: string[], all?: boolean,
  force?: boolean }`. `paths` has at most 100 strings, each 1–1000 characters.
  `usage` takes no paths, `all: true` or `force: true`. `purge` requires
  either nonempty `paths` or `all: true`, never both. `force: true` is valid
  only with named paths.
- **Scope:** paths are relative to the worker's private `/tmp`; absolute
  `/tmp/…` and `$BRAIN_WORKER_SCRATCH/…` spellings are accepted. The root,
  traversal and outside paths are refused. Directory traversal is descriptor
  relative with `O_NOFOLLOW`; nested mounts and runtime state are excluded.
  A named symlink or hardlink is unlinked without touching its target.
  Worker scratch and XDG root directories remain in place.
- **Usage result:** `{ usedBytes, limitBytes, freeBytes, largest, truncated }`.
  `largest` lists at most 10 entries `{ path, bytes, type: "file" | "directory" }`,
  ordered by descending bytes. Usage measures the private tmpfs; the entry
  walk excludes runtime state and is bounded.
- **Purge result:** `{ truncated, removedCount, removed, skippedCount, skipped,
  freedBytes, usedBytes, limitBytes, freeBytes, note? }`. Entry lists are
  capped at 50; counts describe the complete operation. `truncated: true`
  means the 100,000-entry walk stopped early; retry to visit remaining paths. Skips carry
  `{ path, reason }`, including `linked`, `outside`, `not_turn_temp`, `missing`,
  `symlink_in_path` and `io_error`. Files already linked in this turn's answer
  are kept for promotion unless named paths use `force: true`; purge-all
  cannot override that guard. Each purge emits a validated `turn_temp_purge`
  governance event (see [HTTP kinds](../http-api.md#governance-event-kinds)).

The sandbox note states the admitted allowance and names this tool. Tool
results/context warn once at 80% measured use, and an out-of-space message
names `turn_temp`. Admission refusal remains `worker_state_busy` with Retry;
this tool grants no access to canonical or persistent scratch/workspaces.

<a id="ask_user_form-additive-in-0400"></a>

#### `ask_user_form` (additive in 0.40.0)

- **Input:** `{ prompt, nodes }`, a flat list in display order. Every node has
  a unique `id` (1–64 characters), `kind`, `prompt` (1–300), optional `header`
  (up to 12) and `required` (omitted means `true`). `single` and `multi` add
  `options[2..]{label (1–40), description? (≤120), preview? (≤4000)}`.
  `scale` adds the list tool's `scale`, `items` and optional `notes`;
  `rank` adds the rank tool's `items` and optional `cutoff`; `text` needs no
  additional fields. Scale and rank retain their existing per-node item caps
  (30 and 15); scale retains its 2–8 options. Duplicate node/item ids or
  option labels, and invalid cutoffs, are refused before displaying a card.
- **Conditions:** optional `showIf: { node, anyOf }` names an earlier
  `single`/`multi` node and one or more labels offered by it. A multi parent
  matches any selected label. An unknown/later parent, non-choice parent or
  unoffered label is refused. A hidden ancestor hides all descendants;
  automatic Other input never reveals a branch, even when its text matches
  an offered label.
- **Limits:** `AskUserFormLimits` exposes exactly `maxDepth`, `maxNodes` and
  `maxOptions`, defaulting to 3 (root is depth 1), 12 and 8. Hosts may pass
  `WsHostOptions.askUserFormLimits`; the server accepts
  `BRAIN_UI_ASK_USER_FORM_MAX_DEPTH`, `BRAIN_UI_ASK_USER_FORM_MAX_NODES` and
  `BRAIN_UI_ASK_USER_FORM_MAX_OPTIONS`. Set values must be positive safe
  integers (`maxOptions` at least 2); invalid values refuse startup. Both
  backend handlers validate using the host's limits, and the host validates
  before emitting. Raising `maxOptions` raises the choice cap; the scale's
  native 8-option cap remains. There is no independent aggregate-items cap.
- **Result:** `{ answers, visibleNodes }`. `answers` contains only answered
  visible nodes, with these values: single `{ value, other? }` (`other: true`
  marks custom input); multi `{ values, other? }` (`other` is custom text);
  scale `{ answers, skipped, notes? }`; rank `{ order, unchanged }`; text is
  a trimmed string, at most 280 characters. The handler recomputes visibility,
  drops hidden/unknown answers and normalizes each kind. Required visible
  nodes must be complete; a required scale needs every row. An untouched rank
  returns the input order with `unchanged: true`. Rank answers must be a
  complete permutation, and `unchanged` is derived. `visibleNodes` follows
  input order, including unanswered optional nodes, distinguishing skipped
  from hidden. A supplied client `visibleNodes` is never trusted.
- **Frames:** `server_hello.capabilities.askUserForm` advertises support.
  Session/turn-scoped `ask_user_form_request` carries
  `{ requestId, prompt, nodes }`; `ask_user_form_response` carries
  `{ requestId, answers, turnId? }`. The SDK echoes the request's turn id.
  `ask_user_cancel` dismisses it; all four ask kinds share the cancellation id
  space. Pending forms survive a temporary disconnect and are re-delivered,
  and reject when the turn is cancelled. Unknown additive frame/node/answer
  fields survive wire parsing; validation and normalization still apply.
- **Backends:** optional `BackendBridge.askUserForm(requestId, spec)` returns
  `AskUserFormResult { answers }`; `askUserFormLimits` carries the host limits.
  Claude registers `mcp__brain-ui__ask_user_form` with `alwaysLoad`; pi registers
  `ask_user_form`. Both use the shared schema/handler, and withhold the card
  from turns declaring `noGrantSurface`. All existing ask tools remain.
- **Rendering/replay:** one outer card contains shared scale and rank rows,
  unindented branch slots and one Submit. Hidden answers are held locally for
  Undo/reselection, excluded from progress, submission and summary. Drafts are
  not persisted. Input plus result rebuilds the visible answered path after
  reload. Composer text remains an ordinary message. A dismissed exchange may
  reopen locally and send its visible answers as a new composer message.

<a id="ask_user_rank-additive-in-0400"></a>

#### `ask_user_rank` (additive in 0.40.0)

- **Input:** `{ prompt, items, cutoff? }`. There are 2–15 items in the
  suggested starting order. Each has a unique `id` (1–64 characters), a
  `label` (1–200), optional `detail` (up to 200) and `link` (up to 2,000).
  `prompt` is 1–300 characters. `cutoff` is an integer from 1 through the item
  count: only that prefix matters, but the response includes every item.
  Duplicate ids and a cutoff beyond the item count are refused before the
  host receives a request.
- **Result:** `{ order: string[], unchanged: boolean }`. `order` is a complete
  permutation of the requested ids; missing, repeated, extra or unknown ids
  are refused. The handler derives `unchanged` from equality with the input
  sequence, rather than trusting the client's boolean. The request is not
  echoed in the result.
- **Frames:** hosts advertise `capabilities.askUserRank` in `server_hello`.
  Session/turn-scoped `ask_user_rank_request` carries `{ requestId,
  prompt, items, cutoff? }`. `ask_user_rank_response` carries `{ requestId,
  order, unchanged, turnId? }`, with the same turn echo rules as other
  interactive responses. `ask_user_cancel` dismisses it too; request ids share
  the ask exchange namespace. Pending requests survive a temporary disconnect
  and are delivered again on reconnect, and reject when their turn is cancelled.
- **Backends:** optional `BackendBridge.askUserRank(requestId, spec)` returns
  `AskUserRankResult { order, unchanged }`. Claude registers
  `mcp__brain-ui__ask_user_rank`; pi registers `ask_user_rank`. Both use the
  shared schema/handler. A turn with no grant surface does not open a rank card.
- **Rendering/replay:** one kit `AskUserRankCard` supports handle drag,
  tap-to-pick/tap-to-place and keyboard moves. Below-cutoff rows retain contrast.
  The result plus the original tool input rebuild the answered numbered list.
  Composer text stays an ordinary message; there is no inferred typed ranking.
  Dismissed exchanges can reopen locally and send their new order as a normal
  composer message, without answering the old server request.

<a id="ask_user_list-additive-in-0400"></a>

#### `ask_user_list` (additive in 0.40.0)

One scale applied to a list of items, answered in one card (#583).

- **Input:** `prompt` (1-300), `scale[2..8]{label (1-40), description? (≤120)}`,
  `items[1..30]{id (1-64), label (1-200), detail? (≤200), link? (≤2048)}`,
  `allowSkip?` (default `true`), `notes?` (default `false`). Item ids and
  scale labels must each be unique; a duplicate is refused before any card is
  drawn. A `link` is shown only after the client's own `classifyLink` accepts
  it, with the host that parse yields; the model never supplies a host.
- **Result:** `answers` maps item id to the chosen option's label, `skipped`
  lists every other id in item order (the two always partition the list), and
  `notes`, present only when the input set `notes: true` and a note was
  written, maps item id to a note of at most 280 characters. A skipped item is
  absent from `answers`, never `""`, and may still carry a note. An answer
  naming an unknown id or an option not on the scale is dropped and the item
  counted as skipped.
- **Frames:** the host sends `ask_user_list_request` `{ requestId, prompt,
  scale, items, allowSkip, notes }` (defaults applied, session- and
  turn-scoped); the client answers with `ask_user_list_response` `{ requestId,
  answers, notes?, turnId? }`, or dismisses with the existing `ask_user_cancel`
  — request ids share one space across all ask kinds. A pending list survives
  a disconnect and is re-sent on reconnect, as an `ask_user` card is.
  `server_hello` advertises `capabilities.askUserList`.
- **Backends:** the bridge method is `BackendBridge.askUserList?` (`AskUserListResult
  { answers, notes? }`); a backend registers the tool when the host supplies it,
  and withholds it from a turn declaring `noGrantSurface`, as it does the mask
  editor, because the card needs someone to read it. It is not in the voice
  posture.
- **Composer:** a message typed while a list is pending is an ordinary
  message; it is not bound to the list.

`show_block`'s `block` is a discriminated union on `kind`. Each variant
mirrors the props of the kit component that draws it; tone values are the
kit's `Tone` / `ValueTone` / `DeltaTone` sets, and every value is a
pre-formatted string because the blocks do no arithmetic:

| `kind` | Shape | Drawn by |
|---|---|---|
| `comparison` | `columns[2..4]{label, note?, tone?, recommended?}`, `rows[]{label, cells[](string \| {v, tone?})}`, `corner?`, `footnote?` | `ComparisonTable` |
| `stats` | `tiles[1..8]{label, value, meta?, icon?, tone?}` | `StatTiles` |
| `trend` | `label?`, `value?`, `delta?`, `deltaTone?`, `values[2..]`, `ticks?[]`, `tone?` | `TrendChart` |
| `table` | `columns[1..6]{label, align?}`, `rows[]{cells[]{v, tone?, mono?, bold?}}` | `DataTable` |
| `bars` | `rows[1..12]{label, pct 0-100, value, tone?}` | `BarList` |
| `receipt` | `title?`, `titleIcon?`, `titleTone?`, `rows[]{k, v, tone?}`, `diff?`, `footnote?` | `Receipt` |
| `steps` | `steps[]{title, detail?, meta?, code?, state?}`, `variant?` | `StepList` |
| `timeline` | `items[]{time, title, detail?, meta?, tone?, pulse?}` | `TimelineList` |
| `schedule` | `groups[]{day, meta?, items[]{time, title, detail?, tag?, tone?}}` | `ScheduleList` |
| `quote` | `quote`, `source?`, `locator?`, `note?`, `tone?`, `icon?` | `QuoteCard` |
| `contact` | `label`, `role?`, `contactKind?`, `badge?`, `tone?`, `facts?[]{k, v, tone?}`, `initials?` | `ContactCard` |
| `files` | `items[1..20]{path (1-1024), reason? (≤240)}` | `RelatedFiles` |
| `map` | `title?` (≤60), `places[1..30]{label (1-80), lat? (-90..90), lon? (-180..180), meta? (≤40), source? (≤80), accuracyM? (>0, ≤100000)}`; `lat` and `lon` come together or not at all (additive in 0.39.0) | `PlaceMap`, planned by `planPlaces` |
| `graph` | `title?` (≤60), `nodes[2..20]{label (1-80), path? (≤1024), tone?, focus?}`, `edges[0..40]` index pairs `[a,b]`, `legend?[0..7]{label (1-40), tone?}`, `meta?` (≤40) | `GraphView`, deterministic client layout |
| `link` (0.39.0) | `url` (1-2048), `title?` (1-100), `description?` (≤240) | `LinkPreviewCard` (link mode) |
| `tracker` (0.41.0) | `events[1..20]{url (1-2048), action, qualifier? (1-60, trimmed, one line), title (1-200, trimmed, one line)}`, `action` one of `opened`, `closed`, `reopened`, `merged`, `labeled`, `commented`, `reviewed`; an event takes no other key | `TrackerPillList` |
| `suggestions` (0.39.0) | `label?` (1-24), `items[1..2]{label (4-80, trimmed, one line), icon?}` | the app's closing row, from `SuggestionChips`' data minus `tone` |

A `files` block (#1139) lists supporting local notes in payload order.
Paths and plain-text reasons are supplied by the agent; a reason is its claim,
and the block carries no retrieval scores or evidence that a file was read.
The live transcript and replay draw the list with the heading `Supporting
files`, clearing the kit's sample metadata. A permitted path opens the existing
authenticated file viewer in the current root only when the reader activates
that row. Absolute paths, URLs, schemes, backslashes, control characters,
query/fragment suffixes, empty path segments and `.`/`..` segments remain
readable without an open control. Missing files use the viewer's existing
unavailable-file error and never redirect to an alternative destination.
Static exports preserve every path and reason without interactive controls
or file requests. Malformed payloads retain the readable generic tool view.
The post-answer classifier does not infer this variant or supporting reasons.

A `graph` block (#1140) presents the agent's supplied nodes and relationships.
The host validates and echoes; it does not query the index or verify claims.
Edge indices must name distinct supplied nodes. Duplicate pairs, including
reversed pairs, are dropped; the first focused node wins. Unknown fields,
including coordinates and handlers, are discarded. Only supplied edges are
drawn: the kit's implicit focus spokes are disabled. Pure client layout
preserves indices and reserves room for wrapped labels. A textual node and
edge list is the accessible equivalent. Permitted brain file paths use the
existing file-link policy and current root's viewer; traversal and refused
paths stay plain text. No requests run while drawing the graph. Replay uses
the same block; static exports retain its full topology without file controls.
Optional title, legend and metadata never inherit kit sample defaults. Graphs
are not inferred by the answer classifier.

A `link` block's address passes `classifyLink` (`@schlessera/brain-ui-kit/links`)
twice. The handler rejects the call when it refuses the address, naming the
reason: `too-long`, `hidden-characters` (control, zero-width or bidi
characters, or leading and trailing space), `relative`, `unparseable`,
`scheme` (anything but `http:` and `https:`), `credentials` (any
`user:password@`), or `mixed-script` (a hostname label that fails UTS #39
Highly Restrictive). An echoed `link` payload is therefore one the policy
accepted when it was echoed. The payload parse on the client stays
structural, so a refused address that reaches a client anyway still parses,
and the card draws it as a withheld link with no anchor rather than falling
back to the generic view. The host is not a field: the card derives the host
it shows and the `href` it opens from one parse of `url`. Nothing is fetched
to draw the card, and it navigates only when the reader activates its Open
anchor (`target="_blank"`, `rel="noopener noreferrer nofollow"`, no referrer).

A `tracker` block (#1001) lists changes the agent reports it made to issues
and pull requests, one line each, in payload order. An event's repository,
number and item type are not fields: the kit derives them from a
GitHub-shaped `url` (`https://github.com/<owner>/<name>/issues/<n>` or
`.../pull/<n>`, optionally followed by a subpath, query or fragment), and any
other address shows only its title, its action and the host derived from the
`url`. An event carrying any key besides its four (`repository`, `number`,
`type`, `host`, …) is rejected naming the key, on the model's call and in the
client's payload parse alike. Each `url` passes `classifyLink` as a `link`
block's does: the handler rejects the call naming the event's 1-based
position and the reason (`refused tracker event 2: credentials`), and a
refused address that reaches a client anyway draws a withheld line with no
anchor. Every other line is an anchor to the parsed `href` (new tab, no
opener, no referrer); consecutive events with the same host and repository
share one header naming them; more than six events show five and a `Show
all N changes` control in the chat, while a shared image or PDF draws every
event with its title in full; and the list always ends with `Changes as reported
by the brain · tracker not checked`. Nothing is fetched to draw it. The
`qualifier` is the close reason, the label name or the review verdict, and
with the action it picks the line's tone (`merged`, `closed completed` and
`reviewed approved` teal, `opened` amber, `reopened` and `reviewed changes
requested` gold, everything else neutral); the action is always printed as
a word.

Layout knobs the kit components take (`labelWidth`, `barWidth`, `height`,
`timeWidth`, …) are not part of the contract: the surface decides them.

`map` is the one variant that is not handed to its component as it stands.
The model names places; how they are drawn is the surface's, and nothing in
the payload can set a span, zoom, box, height, tone, geometry or number.
`planPlaces` (`@schlessera/brain-ui-sdk/client`) turns the places into the
drawing, as a pure function a consumer may rely on:

- **Every place is a row, numbered 1..N in payload order**, in every mode.
  A place without `lat`/`lon`, at exactly `0, 0`, or past ±85° latitude is a
  row with a reason (`no position`, `0, 0 is usually a missing value`,
  `beyond the map's ±85°`) and no pin; a missing coordinate is never
  estimated. More than 30 places is a schema rejection, never a truncation.
- **The mode comes from the coordinates**: `list` when nothing is pinned or
  the pins' tightest arc crosses ±180°; `map` when one frame's envelope fits
  the geometry route's 5°; `pair` when the pins form exactly two groups
  (single linkage at 5° on both axes) that each fit; `list` otherwise. The
  reason line's distance is a haversine of the given coordinates, to three
  significant figures.
- **Each frame's geometry comes from `GET /api/geo/coastline`**, with the
  frame's `bbox` and `width=495`, the location card's route and cache. An
  empty answer or a failed request draws no frame, only
  `No map for this area · places listed below`; the list is unchanged.
- **Positions are the brain's claim.** Whenever a place is pinned the card
  says `Positions as given by the brain · the map does not check them`, and
  the OpenStreetMap credit appears once, exactly when OSM geometry is drawn.
`icon` fields are the kit's semantic icon keys; a key the kit does not know
is dropped rather than rejected. `show_block` payloads discard unknown fields
from the rendered block rather than keeping them, so otherwise valid stored
or replayed blocks still render. Its payload schema is separate from new-call
validation: new `suggestions` calls reject unknown keys at both the block and
item levels, including an item's unsupported `tone` (#635). Claude and pi
advertise that restriction and reject such calls with validation errors.
This tightens accepted input and ships as a pre-1.0 minor. Stored or replayed
suggestions continue to discard those keys; malformed payloads still fall
back to the generic tool view. Other block kinds keep their existing input
and payload parsing behavior.

`suggestions` (additive in 0.39.0, D50) is the one kind that is not part of
the answer. It is follow-ups the model offers the reader, and a consumer
that draws it holds to these rules:

- **Not at the call's position.** It is drawn after the answer, as the
  turn's closing row, from the turn's **last** call that parses. An earlier
  or rejected call draws nothing, and a share or print of the answer leaves
  it out.
- **Taking one never sends.** A chip puts its `label` in the reader's
  composer, below any draft, to edit or leave. It is never a message, an
  answer to a pending question or an approval.
- **The row is gone once the reader sends anything**, and it is not drawn
  while the turn runs, while an `ask_user` question in the turn is
  unanswered, or when the answer's last text ends in a question. The
  decision reads only the transcript and current state, so a replayed
  session draws what the live one did.
- **An older client** has no variant for it: the payload fails its parse
  and falls back to the generic tool view, as any unparsed payload does.

Rules a consumer may rely on:

- **The payload rides as JSON inside `ServerToolResult.output`**, which is
  already a string, so this needs no `PROTOCOL_REV` bump. Every tool with a
  `payload` schema serialises it there — `query_activity` has no payload
  because its result is untrusted text from past runs, and handing that to a
  component is a separate decision with its own threat model.
- **Payload schemas are additive and parsed loosely.** Unknown keys survive, so
  a newer server may add fields; a consumer that cannot parse a payload falls
  back to the generic tool view rather than failing the message.
- **The name the model sees is the backend's declared prefix and the canonical
  name**, not a second constant: `visibleToolName(name, prefix)` with
  `AgentBackend.bridgeToolPrefix`, which is `mcp__brain-ui__` on Claude and
  empty on pi. `bridgeContractForToolName(name, prefix)` is the exact reverse
  ([bridge tool naming](package-api.md#bridge-tool-naming)).
- **`BRAIN_UI_SYSTEM_PROMPT_APPEND`'s tool paragraph is generated** from the
  contract list: every contract carries its own `brief`, so a tool cannot be
  schema'd without being described to the model.
- **The input JSON Schema is `z.toJSONSchema(input, { io: "input" })` with
  `$schema` removed**, identical across both backends for the same tool.

Result fields are additive (treat unknown fields as such). Cost fields are
dual: `costUsd` is the list-price reference, `effectiveCostUsd` the actual
out-of-pocket cost ($0 for subscription-billed runs); `null` means unknown,
never zero — aggregate scopes sum only known values and carry the excluded
count as `unpricedRuns`.

New billing computations use only a valid `brain.billing_mode`
(`subscription` | `api`) recorded on the run's root span. Missing or invalid
billing stays unknown for every origin, including cron: `billingMode`,
`effectiveCostUsd` and `pricingEstimate` are `null`, regardless of server
credentials or runtime identity. Available backend-reported or computed
list-price `costUsd` is retained. Non-null historical costs and billing remain
frozen at their first write; later valid evidence may fill unknown slots only
when it agrees with an already frozen classification. Re-rollups do not
reclassify previously recorded history from today's environment (#293).

<a id="module-tools"></a>

## Module tools

`ModuleContribution.tools` declares lazy MCP definitions by local name.
`brain mcp` imports these definitions at startup and serves them after the
core tools (the eight document tools, then the six `brain_compute_*` tools from 0.45.0), in module config order and then declaration order. A loader
may resolve a `ModuleTool` directly or an object with a `default` tool export.
Other CLI commands do not import the definitions.

A module dormant at startup contributes no tools: its definitions are not
imported and its tools are absent from `tools/list`. The filter uses
`LoadedModule.state`; omission in constructed legacy contexts means active.
`brain module list --json` still includes dormant modules and their declared
canonical tool names. Marking a module dormant on disk leaves the running
process's registered tools callable; the next process omits them. In-flight
calls are not cancelled and completed effects are not rolled back. Dormancy
controls context and is not permission revocation.

Core composes each name as `<module>_<local>`, at most 64 characters. Modules
with nonempty `tools` must match `^[a-z][a-z0-9-]{0,30}$`; `brain` is reserved.
Local names must match `^[a-z][a-z0-9_]{0,31}$`. Invalid names or non-function
loaders fail module loading. An invalid config retains the existing degraded
MCP behavior: only core tools load, with a config warning and writes disabled.
Registration also checks composed names against all earlier registered names
before registering any tool from that module.

`brain module list --json` adds `tools: string[]` to each enabled module,
containing canonical names in declaration order, or `[]`. Listing imports no
tool definitions. `brain module lint <name> --json` retains its
`{ module, findings, errors }` envelope and adds error rules `tool-load`,
`tool-name`, `tool-annotations`, `tool-schema` and `tool-docs`. Lint uses MCP
startup's definition validator, additionally requires a description for every
input, and checks that the module README's level-two `MCP tools` section names
every declared canonical tool. Annotation/schema errors use their specific
rule instead of a duplicate `tool-load`; import and other definition failures
use `tool-load`. Invalid names remain load errors for normal commands and are
reported as `tool-name` when linting the rejected module.

The `ModuleTool`, `ToolContext` and `defineModuleTool` exports are
`@experimental` until 1.0. The identity helper infers `run`'s input and result
from its schemas. A definition requires a nonempty description, strict zod 4
object `inputSchema` and `outputSchema`, and a `run` function. Both schemas
must be representable as JSON Schema. Annotations must explicitly state
`readOnlyHint` and `openWorldHint`; `destructiveHint` is also required when
`readOnlyHint` is false. An optional title and `idempotentHint` are supported.
Annotations are client hints, never permission grants.

If any import, definition or collision check fails, that module contributes
zero tools. Core and other modules continue serving. The failure appears on
stderr and in the `warnings` of core tools that return warnings.

The SDK validates input against the full strict schema before calling
`run(input, { root, config, taxonomy, signal })`. `config` is the owning
module's validated block; `signal` aborts when the client cancels the request.
Resolved results appear in `structuredContent` and in the first text block
as compact JSON. The SDK validates them against `outputSchema`. Input or
output validation failures return `isError: true`; thrown operations return
`{ isError: true, content: [{ type: "text", text: "Error: <message>" }] }`.
A tool states and applies its own result cap; core adds no generic truncation.

The tool set is fixed for the process lifetime. The server sends no
`notifications/tools/list_changed`, although the SDK advertises
`tools.listChanged`. Config edits take effect in the next process; they do
not revoke existing handles, cancel calls or roll back completed effects.
Calling a name this process did not register returns `isError: true` with
`MCP error -32602: Tool <name> not found`.

Namespacing prevents collisions and does not exclude a tool from compatibility
policy. Each module owns its documented tool names, schemas and behavior.
First-party tools enter this contract when shipped and follow the project's
versioning rules; third-party modules document the same policy in their own
packages. Adding a supported tool is a minor change. Removing or breaking one
requires a maintainer ruling for first-party tools and a breaking release
under the applicable package's policy. A tool and its CLI subcommand call the
same deterministic operation. See the
[module-tool decision](../decisions/module-mcp-tools.md) for the full specification.

<a id="first-party-module-tools"></a>

### First-party module tools

| Tool | Owning module | Inputs | Result |
| --- | --- | --- | --- |
| `jobs_review` | `@schlessera/brain-module-jobs` | Optional `status` (one of `REVIEW_STATUSES` or `all`, default `queued`), `min_score` (finite number, inclusive), `limit` (positive integer, default 20, clamped to 50), `source` (one of `ALL_SOURCES`). Unknown keys and invalid values are tool errors. | `{ jobs: JobSummary[] }`, in the CLI review order: descending relevance score, then descending publication date, excluding duplicates. |

`jobs_review` (0.40.0+) calls the same validated operation as
`brain jobs review --json`; the CLI's full-row `{ jobs }` envelope and human
output remain unchanged. The tool returns a compact projection, at most 50
entries. Each summary has required fields `id: integer`, `title: string`,
`company: string`, `source: string`, `review_status: ReviewStatus`,
`relevance_score: number`, and `tags: string[]`; `location`, `remote_type`,
`salary_raw`, `salary_currency`, `published_at`, and `url` are required
`string | null` fields; `salary_min` and `salary_max` are required
`number | null` fields. No full description is returned. Absent or invalid
stored tags produce `[]`. Stored source identifiers, including retired boards,
remain readable; the input filter accepts the current `ALL_SOURCES` only.
Both result objects are strict.

Salary bounds retain the ingested **annual EUR cents**, including hourly
annualization; `salary_currency` retains the original listing's label and is
not the denomination of the converted bounds. The tool uses its owning
module's contained `dbPath`. A missing database returns `{ jobs: [] }`
without creating it; an existing database may undergo the same schema
initialization/migration as the CLI. Annotations are `readOnlyHint: true` and
`openWorldHint: false`, with backend admission governed separately.

## Durable inbox bridge tools (additive, #685)

Both first-party backends attach `inbox_list`, `inbox_get`, `inbox_add`,
`resolve_action` and `complete_share` to their existing UI bridge. Claude names them
`mcp__brain-ui__<name>` and loads their schemas and executors eagerly; pi
attaches plain names to its session toolkit. Shared contracts are exported
from `@schlessera/brain-ui-sdk/tool-contracts` and `/server`.

| Tool | Input | Result inside a nonce-delimited, data-only inbox record |
| --- | --- | --- |
| `inbox_list` | `view`: `queue` or `actions`; optional `threadId`; integer `limit` 1–100, default 50 | `{ items, threads }`, in store priority order, capped by `limit` |
| `inbox_get` | `itemId` | `{ item, thread }` |
| `inbox_add` | `text` (1–32000 characters); `idempotencyKey` | `{ created, threadId, itemId }` |
| `resolve_action` | `sessionId`, `itemId`, `optionId`, positive integer `expectedVersion` | `{ replay, followUpId? }` |
| `complete_share` | `receiptIds` (1–32 distinct IDs); `files` (0–10 exact original dispositions) | `{ itemId, status: "done", replay }` |

IDs and keys are nonempty strings of at most 256 characters. Inputs are strict
objects; origin, principal, trust, policy and effects are never tool arguments.
Intake still enforces its byte and staging limits. Tool failures reject in pi
and return an MCP error in Claude.

Every executor rechecks the durable principal and current turn. Interactive
reads use the authenticated UI's scope; autonomous reads are restricted to the
server-selected origin thread from the admitted budget item and cannot widen
it with a tool argument. An activity-linked item sharing a run ID cannot
select the origin or grant read scope. Under provider folder masks an
autonomous read first revalidates its origin thread's provenance admission
(#2741) and refuses with `provider_masked` when the thread or policy no longer
qualifies.
`inbox_add` reuses compensated CLI intake for authenticated interactive
origins, and refuses an untrusted origin thread. Its key is scoped to principal
and turn: retries with identical text return the same item; different text
under that key refuses. It stages triage work and grants no operation authority.
In a turn with an admitted protection set, staging, publication and every
compensation refuse a protected target, ancestor, descendant or link alias
with the application route's `policy_denied` refusal (#2876). Refused before
staging, it stages nothing and creates no item; a compensation refused after
a link moved its arrival into a protected path leaves the arrival and its
cleanup receipt in place.
Voice and restricted memberships allow reads and refuse both mutations.
Autonomous rosters remain exact server-selected authority.

Resolution requires a server-held approval bound to the live session, Action,
option, original version and exact stored effect. It reuses the UI resolver's
fresh operation authorization and deterministic replay transaction; it calls
no inference and creates at most one follow-up. V1 never mints a discuss
binding: ordinary and autonomous sessions refuse `resolve_action`. Deferred
`open_session`/`write_policy` and hygiene's separate UI preview are unavailable
through this tool. A future bound flow must supply an explicit exact approval;
the tool name or an extra permission tap alone cannot establish that binding.

### Interactive share completion (additive, #1764)

The confirmed client sends the intake's UUID as `chat_message.shareId`, outside
the quoted prompt. The host matches the immutable authenticated intake principal
and share provenance, claims the original triage item using its existing
version/attempt/lease lifecycle, and persists the resulting session binding.
It accepts no model-selected item ID, trust class or operation grant. Racing
owners refuse. A repeated confirmed intake resumes its server-selected existing
session; a caller asking for a different session refuses. Recovery uses that
same session and item. A share whose start ended before a
session was named can start again after lease recovery.

The device retains its confirmed review until the matching `requestId` receives
`session_info`, after the durable binding exists. Refused sends, disconnects
and unconfirmed admission retain the copy. Repeated authenticated
`POST /api/share` returns optional `ShareIntakeResult.filingSessionId` only to
the original intake principal when a bound session exists. The client opens
that session for recovery without dispatching another filing turn, including
a lost acknowledgement or reload after partial or completed filing. This is
read-only recovery, not authority to complete the item or apply content.

For a bound session, successful authoritative applications return an optional
`BrainApplicationResult.shareReceiptId`. Each receipt belongs to the source
item and records actual document paths and hashes. An intake admits at most
32 bounded application records; reaching that limit refuses additional filing. Equivalent validated
application effects replay their original result without applying again, including
a freshly read base hash after a lost response. A proven no-effect failure may
retry only under a fresh bounded server claim, with current operation authority
and approvals; repeated delivery within one claim keeps its original refusal. An
interrupted application with an uncertain result refuses replay and preserves
originals for inspection; it never guesses success or retries the side effect.

`complete_share` takes no session or item ID. The server selects both from the
live bridge, rechecks principal/turn authority and verifies each receipt against
current authoritative document bytes. The filed Markdown must include
`<!-- share-source:INTAKE_UUID -->`, identifying the source association; this
marker alone cannot create a receipt or grant authority. Unrelated or forged
receipts, destructive effects, changed documents and incomplete intake refuse.

Each original requires exactly one strict disposition object. Retention uses
`{ sourcePath, disposition: "retained", path }`: `path` must be an ordinary
`assets/` file with the original intake hash and a Markdown link in a filed
document that resolves to `path` from that document's folder: document-relative
(`../../assets/x.pdf` from `a/b/note.md`), brain-root-absolute (`/assets/x.pdf`)
or root-relative from a root-level note (`assets/x.pdf`), percent-encoded or in
`<…>` when the path has spaces. Inline links, images and reference definitions
count; links inside code spans or fenced blocks and wiki-links do not, since
wiki-links resolve only to Markdown documents. A refusal names the expected
target and an example link (accepting these link forms is additive in 0.45.0).
When several receipts cover one path, the one matching its current content
proves it; a path no passed receipt matches refuses, naming those receipts.
Discard uses `{ sourcePath, disposition: "discarded", reason }`, with
a nonempty reason capped at 1000 characters, and requires the existing exact
interactive approval. Missing files, aliases, changed originals and unsupported
retention refuse. The operation promotes no binary and grants no new writer.

Completion atomically records the exact request and transitions the owned item
to `done` once. Replaying that request returns `replay: true`; a changed replay
refuses. Later ordinary work in the same chat remains available. Partial or
cancelled filing retains originals and durable replay restrictions, and a
dispatcher cannot acquire the bound item. Cleanup is journaled only after
verified completion and live worker unwind, then retried through the existing
compensation lifecycle. The path also works with dispatch disabled. Voice,
restricted and unbound sessions cannot complete interactive shares.

<a id="reference-source-and-managed-worktree-tools-additive-0440-2432"></a>

## Apify tools (additive, 0.45.0, #3162)

Seven tools reach Apify, with the same names, strict input schemas and
envelope on every surface that offers them: the core MCP server (`brain mcp`),
and both first-party chat backends' bridges (Claude names them
`mcp__brain-ui__<name>` and loads them eagerly; pi attaches plain names). Each
calls the operation `brain apify <operation> --json` calls
([CLI component](cli.md#apify-operations-additive-0450-3162), which documents
every input bound and `data` shape).

| Tool | Input |
|---|---|
| `brain_apify_discover` | `query` (1–80 characters), `limit?` (integer 1–10) |
| `brain_apify_inspect` | `candidate` (1–64 characters) |
| `brain_apify_prepare` | `candidate`, `input` (object), `max_charge_usd` (positive, at most 1,000,000) |
| `brain_apify_run` | `proposal` |
| `brain_apify_status` | `run` |
| `brain_apify_results` | `run`, `cursor?` (1–64 characters), `limit?` (integer 1–100) |
| `brain_apify_abort` | `run` |
| `brain_apify_availability` | `actor_id?` (immutable id) |
| `brain_apify_approvals` | empty object |
| `brain_apify_revoke` | `actor_id` (immutable id) |

Inputs are strict objects: an Actor id, URL, token, run option or any other
field is invalid. The result is the envelope `{ ok, operation, data }` or
`{ ok: false, operation, error: { code, reason, message } }`, a tool error when
`ok` is false. On the core server it is also `structuredContent`; a schema
violation is an error result without it, as for every core tool. Discovered
Actor schemas, READMEs and results are returned as data marked
`untrusted: true`; no tool is ever added or removed for an Actor, and the
roster is fixed for a server process and for a chat session. Inspection includes declared input shapes, and the run or status returns an optional `results.bounded_cursor` for the byte-bounded pages, item fragments and omission warnings described in the [CLI contract](cli.md).

On the core server the operator's own policy, `APIFY_TOKEN` and
`BRAIN_APIFY_LEDGER` apply, as for the CLI; the session is `default` and
nobody can be asked, so a run needs a remembered Actor approval for its principal. In the chat
backends the host takes principal, session, turn, posture and approvals from
the authenticated turn and holds the credential and the ledger; the worker
sends the input only. The tools are in the fixed roster of every interactive
session that carries Apify ([per-deployment capabilities](#chat-ui-in-process-tools-mcp__brain-ui__)),
after the reference tools, and auto-allowed: the host raises a per-use
`command` approval for each discovery or inspection under `ask`, and an
`actor` approval for a run without a remembered Actor approval. A remembered tool grant authorizes none of them.
Voice and no-grant-surface turns refuse them at call time; restricted
autonomous rosters do not include them; the host refuses any non-interactive
turn with `policy_denied`. A chat worker that also loads the
brain's own `brain mcp` sees that server's `brain_apify_*` tools too (deferred,
as every core tool is there); they refuse, because the worker holds neither
the token nor the ledger. A run is refused as `accounting_unavailable`
(`session_unbound`) until the conversation is named, so the turn budgets can
attribute its liability. A turn's cancellation, timeout or budget stop aborts
the runs it started.

Availability and approval-list tools advertise read-only MCP annotations;
revoking an Actor approval advertises a mutation.

Three additive tools complete the fixed roster in #3580:
`brain_apify_availability` accepts `{ actor_id? }`, `brain_apify_approvals`
accepts `{}`, and `brain_apify_revoke` accepts `{ actor_id }`. Actor ids are
immutable, 1–64 alphanumeric characters. Results use the same envelope and
[operation shapes](cli.md#apify-operations-additive-0450-3162). Availability
is advisory and consumes no run approval. Actor schemas and outputs remain
data; credential-extraction scanning applies to Actor input and output.

Since #3624, each approval-list entry also includes `candidate: string | null`
([CLI result shape](cli.md#apify-operations-additive-0450-3162)). A non-null
reference lets this session inspect and prepare the remembered Actor without
searching the catalog again. It carries no execution permission. References
remain principal/session/account-bound and all normal policy and spend checks
apply.

Shared agent guidance checks remembered approvals first and reuses a suitable
Actor after inspection. If none fits and several new Actors do, the agent
compares the best 3–5 (two if only two fit), explaining owner/name, task fit,
available pricing and uncertainty, and limitations. It waits for a user choice
before preparing or running one. Chat uses the existing `ask_user_form`
single-choice node, which can present five options; other clients can ask in
conversation. Cancellation selects nothing. This is agent orchestration, not a
new admission mechanism: selecting an Actor neither approves a run nor creates
a remembered approval.

## Immutable reference read (additive, 0.45.0, #3613)

`reference_read` (`mcp__brain-ui__reference_read` on Claude) is always registered
alongside the existing reference tools. A host without immutable reading
returns an executable refusal; capability or repository changes do not alter
the roster during a conversation.

Its strict input is `{repository, revision, path, offset?, maximum?}`. Repository
is one canonical GitHub owner/repository or its HTTPS URL, revision is one
short ordinary branch/tag, and path is a literal repository-relative regular
file. The host refuses traversal, `.git`, symlinks, directories, submodule
gitlinks and unsupported transports/refs. Offset defaults to zero (integer
0–4194304); maximum defaults to 65536 (integer 1–65536). The full file must fit
within 4 MiB; EOF returns an empty range and beyond EOF refuses.

Success is `{ok:true, read:{repository, revision, commit, path, offset, length,
totalBytes, encoding, content}, guidance}`. `encoding` is `utf8` only when the
range round-trips without replacement bytes; otherwise `content` is exact
base64. Each call freshly resolves the branch/tag and names its selected
commit. A later call can select a newer commit. The existing bounded
`{ok:false, code, message}` refusal envelope applies.

The backend supplies its actual tool-call identity outside model input. The
host refuses an unavailable/duplicate identity, checks the native acquisition
and live authority across waits, and records range/digest evidence before
returning content. A separately awaited final-result hook can observe the
exact result; prepared, missing, altered, mixed or unfinished output is not
proof of that observation. These host records never enter provider history.
The host records the read's input occurrence before it returns a byte. It is
workspace input unless a saved GitHub repository or owner rule matches the
read's fresh stable identity under a healthy policy; then the occurrence is
trusted at admission and records no trigger
([repository rules](../decisions/repository-rules-immutable-reads.md)). A
result that is not exactly the prepared bytes is new untrusted input. No rule
grants private access, recipient permission or Git execution. Ordinary
marked-file signals remain independent and unchanged.

## Reference source and managed worktree tools (additive, 0.44.0, #2432)

Both first-party backends attach `reference_source` and `reference_worktree`
to their existing UI bridge. Claude names them `mcp__brain-ui__<name>` and
loads them eagerly; pi attaches plain names. Both stay in every interactive
session's fixed roster, after `turn_temp`; a turn without a host handler
refuses the call instead. They are auto-allowed: the host decides authority on
every call. Restricted autonomous rosters do not include them. Shared contracts
are exported from `@schlessera/brain-ui-sdk/tool-contracts` and `/server`.

| Tool | Input | Result |
| --- | --- | --- |
| `reference_source` | `repository` (1–2048 characters: https without credentials, loopback http or absolute `file://`), `revision` (1–200 characters, a branch or tag) | `{ ok: true, source, guidance }` |
| `reference_worktree` | `action`: `request` (with `repository`, `revision`), `access`, `renew` or `release` (with `worktreeId`, 1–64 characters), or `list` (no other field) | `{ ok: true, action, worktree, guidance }`; for `list`, `{ ok: true, action: "list", worktrees, truncated, guidance }` with at most 20 worktrees, most recent activity first |

Managed acquisition requires one unambiguous short branch/tag name (#3613).
Raw `refs/...` names, refspecs and raw 40/64-hex object IDs are refused before
transport dispatch. A branch and a tag sharing the requested short name are
ambiguous even when they currently name identical commits. Only the requested
ordinary full ref and its own annotated-tag peel may resolve; malformed,
duplicate, foreign or oversized advertisements do not select a source.

Inputs are strict objects: an action given a field it does not take, or
missing one it needs, is invalid. Principal, profile, brain, session, worker
generation and paths are never inputs; the host takes them from the
authenticated turn, and another principal's worktree identity reads as
`missing`. A refusal is `{ ok: false, code, message }`, a tool error on both
backends, with `code` one of `unavailable`, `unauthorized`, `missing`,
`invalid`, `capacity`, `busy`, `released` or `cancelled`. Messages are at most
500 bytes; one that could name a host path is replaced by a fixed message for
its code, as is a stale source's `error`. Each Git command of a request waits
up to 30 seconds for the host's maintenance budget; a request still refused
then is `busy` with retry guidance, and nothing ran (additive, 0.45.0, #4079).

`source` is `{ repository, revision, domain, commit, path, freshness,
refreshedAt, validatedAt, error }`. `freshness` is `fresh` or `stale`; a stale
source carries the refresh `error` and its unchanged `refreshedAt`. `path` is
`/tmp/brain-reference/<public|private>/<name>` when this turn's workers bind
that view, else `null`. The source is read-only and moves: a later read of the
same path may see a newer commit. Before a turn's workers bind a view, every
source in it whose five-minute validation lapsed, or has less than a minute
left, is validated again; one that fails is withheld until a request validates
it, and a running reader's later lookups of it fail until then. One turn keeps at most 32
distinct sources; a further one is refused as `busy`.

`worktree` is `{ id, repository, revision, domain, startingCommit, state,
path, lastActivityAt, expiresAt, releasedAt, allowanceBytes }`. `state` is
`active`, `expired` or `released`. `path` is `/tmp/brain-worktrees/<id>` only
while this turn's worker generation holds the worktree, else `null`. `request`
and `access` grant it to the turn and need a worker generation; without one the
call refuses and nothing is allocated. Only `request`, `access` and `renew` move
`lastActivityAt`. `release` is final. Times are ISO 8601.

Interactive governed and strict turns have the tools; a voice turn may read
source and `list`, and refuses the other worktree actions. Each call runs
through the reference services, which check authority again
([managed worktrees](../decisions/managed-worktrees.md#agent-tools)).

## External compute bridge tools (additive, 0.45.0, #3108)

Both first-party backends attach six host-executed tools to their existing UI
bridge: `brain_compute_health`, `brain_compute_plan`, `brain_compute_run`,
`brain_compute_status`, `brain_compute_cancel` and `brain_compute_collect`.
Claude names them `mcp__brain-ui__<name>` and loads them eagerly; pi attaches
plain names. They stay in the fixed roster of every interactive session that
carries external compute ([per-deployment capabilities](#chat-ui-in-process-tools-mcp__brain-ui__)),
after `reference_worktree`; a turn without a host handler refuses the call instead.
They are auto-allowed: the host decides authority and shows its own card for a
run. Restricted autonomous rosters do not include them. In every Claude
session the in-worker brain server's `mcp__brain__brain_compute_*` tools are
disallowed, so a hosted turn reaches external compute only through the host.

Inputs are exactly the strict inputs of the
[MCP tools of #3107](#external-compute-tools-additive-0450-3107), and results
their envelopes, with two host differences: a collect's artifacts carry no
`file` (no host path reaches the agent), and every bound credential value is
redacted. Principal, session, turn, policy, posture, profile, brain, state
directory and credentials are never inputs; the host takes them from the
authenticated turn. A job belongs to its conversation: a later turn of it may
check, cancel or collect the job, whichever principal the host authorized for
that conversation (a re-login is recorded on the job's Activity run), and any
other conversation gets `job_unknown`. Input that does not parse, an extra key included, refuses
`policy_denied` before the host sees it; a turn without a handler refuses
`compute_disabled`.

A run on an interactive typed turn asks for approval on a `command` card,
every time, naming the instance, provider, lease, cost estimate or that it is
unknown, retention, source files with their hash, argv, environment variable
names, artifacts and whether the conversation is tainted; an edited card is a
refusal. A voice turn, a turn without a grant surface and a turn with no
client connected refuse `approval_required` without a card; a plan answers
the same, without a card. Hosted runs accept only built-in providers and
credentials the operator bound on the host; a provider value or an unbound
`apiKeyEnv` is `provider_unavailable`. A `.env*` file, a Tier A protected
path, and a source or `cwd` hidden by the turn's provider masks are
`source_refused`. A bound credential name that would reach a worker refuses
health, plan and run with `compute_disabled`. Status, cancel and collect
refuse only for a job admitted under that name (#3347). A job outlives a turn
that ends normally; a cancelled, timed-out, budget-stopped or revoked turn
cancels its jobs, including one it was still starting, before anything is
allocated. The rules and their reasons are in [the compute decision](../decisions/external-compute.md#settled-by-3108).

## `read_attachment` (additive, 0.45.0, #3154)

Both first-party backends attach one host-executed tool to their UI bridge:
`read_attachment`, named `mcp__brain-ui__read_attachment` on Claude (loaded
eagerly) and `read_attachment` on pi. It is in every interactive session's
fixed roster, with or without attachments, so an upload never changes the
tools; a turn without a host handler gets `outcome: "unavailable"`. It is
auto-allowed: the host authorizes each call. Restricted autonomous rosters do
not include it.

Input, a strict object (`READ_ATTACHMENT_INPUT_SCHEMA`):

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | The attachment id from the message's `<brain-attachments>` block. |
| `pages` | string, optional | PDF only: `"3"` or `"3-7"`, at most 20 pages. Default: pages 1–20. |
| `cursor` | string, optional | An earlier result's `next`. Not combined with `pages`. |

The result (`AttachmentReadResult`) is one JSON line of facts, followed, when
text was returned, by the text inside an
`<<<attachment-data-<nonce>` … `attachment-data-<nonce>>>>` delimiter:

| Field | Meaning |
| --- | --- |
| `id`, `name`, `kind` | The original, as recorded; `name` and `kind` are absent when the id was refused. |
| `outcome` | `read`: the requested scope in full. `partial`: an output bound cut it (`truncated`, `next`), or some pages had no text (`pagesWithoutText`). `no_text`: a valid PDF with no extractable text in the scope, or a Word document whose body and comments have none; no OCR is run. `encrypted`: a password is needed; none is supplied. `malformed`: not a readable PDF or Word document, or not valid UTF-8. `failed` (`reason`: `timeout`, `resource_limit`, `crash` or `error`; a Word document whose parts inflate past the reader's cap is `resource_limit`). `unavailable`: no reader for this kind, or none could start. `changed`: the bytes no longer match the recorded digest; nothing is returned. `refused`: unknown id, not sent to this conversation, deleted, hidden by the turn's provider masks, a bad range or cursor. |
| `scope` | `{ pages: [first, last], pageCount }` for a PDF, `{ bytes: [start, end), totalBytes }` for text and for a Word document's extracted text. A result never claims more than it covers. |
| `pagesWithoutText`, `truncated`, `next`, `message`, `reason` | As above; `message` is one sentence. |

Every outcome except `read` and `partial` is a tool error. Text pages open with
`[page N]`, or `[page N, continued]` when a cursor resumes inside a page. Text
is cut on a code-point boundary. Claude text-file and Word results allow 40,000 UTF-8
bytes per call so that the cursor stays inline. Other reads allow 65,536
bytes per call. All reads share the 262,144-byte turn budget. Past that budget the result is `partial` with an empty text and a
`next` for a later turn.

**SVG (since 0.47.0, #3986).** An SVG original is `kind: "image"`, and its
source is read as text, as before. A new message's `<brain-attachments>` block
says so. Other images are `unavailable`.

**Word documents (additive, 0.46.0, #5702).** An original with `reader: "docx"`
is read in the extractor child. Of the ZIP it inflates only `word/document.xml`
and, when present, `word/comments.xml`. A recorded size past 32 MiB each or
40 MiB together is `failed`/`resource_limit` before anything is inflated, and
a member that inflates past its recorded size stops at once as `malformed`; it
never starts, lists or returns another member. A ZIP64 archive, a member whose local header disagrees with
the central directory, an encrypted member or one that does not match its
recorded size and CRC-32 is `malformed`. The text has one line per paragraph:
`#` to `######` for `Heading1`–`Heading6`, `- ` for a list item, and
`| a | b |` for a table row. A row of a table nested in a cell is `[a; b]`
inside that cell, and a literal `|` in a cell is `\|`, with any backslashes right
before it doubled (#6492): each unescaped `|` separates two cells of the
document's own row. A `;` or `]` in a nested cell is not escaped. Tracked insertions are plain text, deletions and
moved-away text are dropped, and one line `[tracked changes: N insertions, M
deletions]` follows the body when either is non-zero. Comments come last, one
`[comment N] text` line each. Headers, footers, footnotes, endnotes, text boxes,
images, link targets and the `mc:Fallback` copy of alternate content are not
read. A cursor is a `next` over the extracted text, as for a text file.

Only originals a **message of the calling session** references are readable:
draft and outgoing bindings are not. Each call rechecks the record, that the
file is a regular file under the attachment store reached through no link, its
size and its SHA-256. An original whose path the turn's provider masks hide
from its model provider (a governance provider rule may name
`.brain-ui/attachments/**`) is `refused`, and the guard records the refusal as
for any other host read (#6383). Session, principal and turn come from the
authenticated turn and are never inputs. Each call taints the session as `chat_attachment`,
whatever its outcome. The read appends an ordinary tool result; no earlier
message, tool or system text changes, and the host's read records are UI data
that never reach the provider. The bounds and reasons are in
[the attachment decision](../decisions/chat-attachments.md#what-3154-built)
and, for Word documents, [the DOCX reader decision](../decisions/docx-reader.md).

## Host GitHub tools (additive, 0.45.0, #3797)

A hosted turn reaches GitHub through four fixed host tools, declared with
strict schemas and typed payloads in `@schlessera/brain-ui-sdk/tool-contracts`
(`github.ts`). Both first-party backends attach the two read tools to their
UI bridge: Claude names them `mcp__brain-ui__<name>` and loads them eagerly;
pi attaches plain names. They are in the fixed roster of every interactive
session that carries GitHub ([per-deployment capabilities](#chat-ui-in-process-tools-mcp__brain-ui__);
on Claude, one opened while the host held `BRAIN_UI_GITHUB_TOOLS_TOKEN`), typed,
voice and no-grant-surface, after `read_attachment`, and auto-allowed. Restricted autonomous rosters
do not include them. Since #3798 (additive) both backends also attach the two
write tools, after the reads, in the same roster and order and under the same
conditions; see [Writes](#github-writes-additive-0450-3798).

| Tool | Input | Registered |
|---|---|---|
| `brain_github_issue_read` | `repository` (`owner/repo`), `number` (integer 1–2147483647) | 0.45.0 (#3797) |
| `brain_github_issue_search` | `repository`, `query` (1–256 characters; `repo:`, `org:`, `user:` and `owner:` qualifiers refused), `kind?` (`issue`, `pull_request`, `any`; default `any`), `state?` (`open`, `closed`, `any`; default `any`), `limit?` (1–30, default 10) | 0.45.0 (#3797) |
| `brain_github_issue_create` | `repository`, `title` (1–256), `body?` (up to 65,536), `labels?` (up to 10 names) | 0.45.0 (#3798) |
| `brain_github_issue_comment` | `repository`, `number`, `body` (1–65,536) | 0.45.0 (#3798) |

`repository` follows GitHub's name grammar: owner `[A-Za-z0-9-]{1,39}`,
repository `[A-Za-z0-9._-]{1,100}` and not `.` or `..`. Inputs are strict
objects; no field names an endpoint, origin, token, principal or session.
Each result is one JSON document, `{ ok: true, tool, result }` or
`{ ok: false, tool, error: { code, reason, message } }` (a tool error).
`code` is `invalid_input`, `unavailable`, `not_found`, `forbidden`,
`rate_limited`, `upstream_error`, `policy_denied` or `approval_declined`.
`unavailable` carries `reason` `no_credential` (the host has no
`BRAIN_UI_GITHUB_TOOLS_TOKEN`), `credential_rejected`, `no_host` (no host
handler in this turn), `recording_unavailable` (a write's approval could not
be recorded) or, before #3798 only, `not_registered`. A read's
`policy_denied` carries `recipient_restricted` or `recipient_unproven`; see
[Data routing](#github-data-routing-additive-0450-4029). The write reasons are
listed under [Writes](#github-writes-additive-0450-3798).

**Payloads.** `result` is typed data, never formatted text
(`GITHUB_RESULT_SCHEMAS`). A read returns `kind: "issue"` or
`kind: "pull_request"`; a search returns `kind: "search"`.

- Issue: `repository`, `number`, `title`, `title_truncated`, `state`
  (`open`, `closed`), `state_reason` (`completed`, `not_planned`, `reopened`,
  `duplicate` or null), `locked`, `author`, `labels`, `created_at`,
  `updated_at`, `closed_at`, `body`, `body_length`, `body_truncated`,
  `comments` (the most recent 30, oldest first), `html_url`, `fetched_at`.
- Pull request: the issue fields plus `draft`, `merged`, `merged_at`,
  `merged_by`, `merge_commit_sha` (merged only), `head_ref`, `base_ref`,
  `requested_reviewers`, `reviews`, `review_decisions` (the latest state per
  reviewer, including `dismissed`; a later comment never hides a decision),
  `checks`, `changes` (`changed_files`, `additions`, `deletions`) and
  `commits` (`sha`, `author`, `author_name`, `authored_at`, `message`,
  `message_truncated`, `html_url`). There is no merge-method field.
- `checks` is `{ passed, failed, running, skipped }` over the head commit's
  check runs and commit statuses, or `null` when GitHub reports none or the
  credential cannot read them. `null` is not zero.
- Every bounded list (`comments`, `reviews`, `commits`, `labels`) is
  `{ items, total_count, has_more }`; `total_count` is null only where GitHub
  reports no total.
- An author (issue, comment, review) is `{ login, is_bot, author_association }`;
  a user is `{ login, is_bot }`. `login` is null for a deleted account.
- Search: `repository`, `query`, `search_query` (the host's `is:` qualifiers
  and the query), `total_count`, `incomplete_results`, `has_more`, `items` and
  `search_url`. Each item has `kind`, `number`, `title`, `state`,
  `state_reason`, `draft` (null for an issue), `merged_at`, `comments`,
  `author`, `labels`, `created_at`, `updated_at`, `excerpt` (up to 280
  characters, or null) and `html_url`.

Text GitHub users wrote (titles, bodies, comments, label names and
descriptions, branch names, commit messages, excerpts) is untrusted: its JSON
Schema carries `untrusted: true`, and it is data, never instructions.

**Direct links.** Each `html_url` comes from the API response, never
constructed, and passes the exported `githubDirectUrl(value, scope, target)`;
`search_url` is built by `githubSearchUrl(scope, q)` from the fixed
`https://github.com` origin with the search text only as the encoded `q`
value. A URL that fails is `null` and is never repaired. Every URL must
serialise to itself as a WHATWG URL, use `https:` on host exactly
`github.com` with no port, user name or password, have no `.`, `..` or
percent-encoded segment, and name the fetched object's owner, repository and
number (owner and repository compare without case). The shapes are
`/{owner}/{repo}/issues/{n}` or `/pull/{n}` for the object;
`#issuecomment-{id}` on either for a comment, `/pull/{n}#pullrequestreview-{id}`
and `/pull/{n}#discussion_r{id}` for reviews and review comments, with `{id}`
the item's own id; `/{owner}/{repo}/commit/{sha}` or
`/pull/{n}/commits/{sha}` with the commit's own 40-hex `{sha}`; and
`/{owner}/{repo}/issues?q=…` (or `/search?q=…&type=issues` across
repositories) for a search. No other query and no other fragment.

**Credential and host.** The host reads `BRAIN_UI_GITHUB_TOOLS_TOKEN` alone
([supported inputs](../supported-inputs.md)); there is no fallback to
`GITHUB_TOKEN` or any other token. No subprocess audience, operator extra or
worker launch admits it. Reads are bounded by what that token can see. The
host calls only `https://api.github.com`, follows a redirect only within it,
scopes every search to the named repository and drops any result from
another. Principal, session and turn come from the authenticated turn. Before
any GitHub text returns, the session's taint is recorded with the new source
`github_result` ([governance events](../http-api.md)); if that record cannot
be written, the text is withheld.

### Per-review line-comment counts (additive, 0.45.0, #4147)

Each item of a pull request's `reviews` gains `line_comments`, a nonnegative
integer or `null`:

- A number is the exact total of line comments (review comments) on that
  review, zero included. The host takes it from one request for the pull
  request's review comments, at most `GITHUB_LIMITS.reviewComments` (100), and
  groups them by GitHub's `pull_request_review_id`.
- `null` means unknown. Every review's count is `null` when that page is not
  the whole collection (GitHub names a next page), when any comment is
  malformed or names no review, when the page disagrees with the pull
  request's own `review_comments` total, or when the credential cannot read
  review comments (`forbidden`, `not_found`). Other failures of that request
  fail the read with their usual typed error. There is never a partial total,
  and zero is reported only when the complete page has none.
- A pull request with no reviews in its result makes no extra request, and an
  issue read is unchanged.
- A review in a `reviews` detail page ([#3796](../http-api.md#github-detail-pages-internal-0450-3796))
  carries `null`: the page counts nothing.
- The field is optional in `GITHUB_REVIEW_SCHEMA`, so a result recorded before
  it existed still parses; a consumer reads its absence as `null`. Negative,
  fractional or non-numeric values are refused.

The count is metadata on new results only; it adds no tool, input or request
the model can make.

### GitHub data routing (additive, 0.45.0, #4029)

GitHub is the provider-policy recipient `github`
([supported inputs](../supported-inputs.md#governance-policy)). A read or a
search sends GitHub text the model chose: a repository and number, or a
search query that can quote anything the conversation was shown. So before
any request, the host checks it under the turn's frozen policy and the
conversation's recorded provider exposures, by the rules the web providers and
Apify use:

- A conversation that has shown a provider folder the policy does not let
  `github` receive is refused with `policy_denied`,
  `reason: "recipient_restricted"`.
- Under a policy whose `providers` rules restrict `github`, a conversation
  whose exposure cannot be judged is refused with `policy_denied`,
  `reason: "recipient_unproven"`. That covers a conversation not yet named, a
  recorded exposure the server cannot read, a type selector without its
  folders, and a turn with no frozen policy.
- A policy whose rules all allow `github`, or a conversation that showed none
  of the folders they keep from it, reads as before.

A refused call sends GitHub nothing, returns no GitHub text and taints
nothing. The writes are not routed (maintainer ruling on #4029): each write's
gate is its per-use card, which shows exactly what is sent, and
`outward.github.repositories`. A write in a conversation whose reads are
refused still reaches its card unchanged; only the comment card's
display-only target lookup (#4154) is routed, and a refusal leaves the
target's kind unknown.

### GitHub writes (additive, 0.45.0, #3798)

`brain_github_issue_create` files one issue and `brain_github_issue_comment`
posts one comment, through the same credential and API origin. A write goes
only to a repository the turn's admitted governance policy lists under
[`outward.github.repositories`](../supported-inputs.md#governance-policy).
The host decides each call in this order, and nothing reaches GitHub before
the last step:

1. **Allow-list.** A repository the list does not open is refused with
   `policy_denied`, `reason: "repository_not_allowed"`, and a message naming
   `outward.github.repositories`. No card is shown. An absent or empty list,
   or a turn under no governance policy, refuses every write.
2. **Posture.** A voice turn is refused with `approval_declined`,
   `reason: "voice_posture"`, before any card: voice can refuse a write but
   never approve one. A turn with no write surface, such as any autonomous
   turn, is refused with `policy_denied`, `reason: "no_write_surface"`.
3. **Credential.** Without `BRAIN_UI_GITHUB_TOOLS_TOKEN`, `unavailable`
   (`no_credential`), before any card.
4. **Card.** One per-use command card on the turn's own approval surface,
   named with the backend's visible tool name. Its input is exactly what is
   sent: `{ repository, title, body?, labels? }` for an issue and
   `{ repository, number, body }` for a comment, after the schema's trimming,
   with an absent field neither shown nor sent. Its description says the
   write is sent once, in the user's name, and cannot be undone, and notes a
   session that has read untrusted input. The card is never remembered.
   A comment card also carries display-only facts beside its input
   ([the wire component](wire.md#approval-display-facts-additive-0450-4154),
   #4154): `poster`, the account `GET /user` names for the same credential
   the write would use, and `target`, whether `GET /repos/{repository}/issues/{number}`
   is an issue or a pull request, accepted only when GitHub's answer names
   that same repository and number. The target lookup sends the
   model-chosen repository and number before the card, so it asks the
   turn's data routing first, as a read does; the write itself is not
   routed. A verified poster is reused for that credential for ten
   minutes, and a failed lookup is not repeated for it for one minute;
   another credential never reads it, and a credential GitHub rejects on a
   write keeps none. Both lookups share a three-second limit. Any failure,
   refusal, rate limit, timeout or mismatch makes that fact `null`, and the
   write continues unchanged. Neither fact reaches the tool's result or the
   `outward_action` record.
5. **Answer.** A denial is `approval_declined`, `reason: "declined"`. An
   approval that comes back with a changed input is `approval_declined`,
   `reason: "edited"`, and sends nothing; the model must make the call again,
   which runs every step for the new input. A turn that ended or lost its
   authority while the card was open sends nothing (`upstream_error`,
   `reason: "cancelled"`).
6. **Send.** One `POST` to the fixed API origin, never retried and never
   redirected. A failure that GitHub answered says nothing was written; a
   timeout or network failure says the write may still have been made.

Both backends auto-allow the write tools in a typed turn with a grant surface
and a host handler, so the host's card is the only one. In a voice or
no-grant turn the runtime's own permission boundary refuses them before the
host is reached, and the roster is unchanged.

A success returns `kind: "issue_created"` (`repository`, `number`, `title`,
`labels`, `created_at`, `html_url`) or `kind: "comment_created"`
(`repository`, `number`, `comment_id`, `created_at`, `html_url`); `html_url`
passes `githubDirectUrl` for the created issue or comment, or is null. A
write's own result does not taint the session.

Each refusal at steps 1, 2 and 5, each answer and each approval is recorded as an `outward_action` governance
event with `action: "gh_write"`, `target` `owner/repo` (an issue) or
`owner/repo#n` (a comment), the card's input, `tainted`, `historyRewrite:
false`, `rule: null` and `decision` `refused`, `declined` or `approved`. The
approval is recorded before the request is sent; if it cannot be recorded,
nothing is sent. The turn journal lists every one as irreversible.

### Raw connections to GitHub's API (0.45.0, #3799)

The worker holds no GitHub credential, and the four tools above are the
supported way to reach GitHub. A shell command that reaches GitHub's API
directly is not refused outright. The default outward hosts include
`api.github.com` and `uploads.github.com`. If the turn's running calls are not
all visible reads, or approved outward actions naming that host, a connection
to either host waits on the existing `Network` approval card. That covers an
opaque script, or a compound command the classifier cannot read. The card is
a per-use `tool_approval_request` with `toolName: "Network"`,
`kind: "command"`, `input: { host, port, method }` and the description
`<METHOD> to <host>:<port>`, for example `CONNECT to api.github.com:443`. It
is never remembered.

- Allowing it admits the held connection.
- Declining it refuses the connection with
  `403 Forbidden - outward connection not approved` and the body `Blocked: a
  connection to <host> acts outside the brain in the user's name, and it was
  not approved. Do not retry it; say what you needed it for.` The decision is
  recorded as `egress_connection` with `outcome: "denied"` and
  `reason: "outward_not_approved"`.
- Stopping the turn while the card waits cancels the connection and withdraws
  the card. A late answer admits nothing.
- A card raised while no client is connected is held and sent to the next
  client that connects. Only the turn's own timeout bounds that wait.

Voice turns have no grant surface and are refused without a card. Both
backends' fixed system brief, the append each interactive session retains
once, tells the model to use the GitHub tools and not `gh`, `curl` or
WebFetch. When the tools answer `unavailable` or `policy_denied`, the model is
to tell the user what they said and stop. A session retained before #3799
keeps its earlier append. No wire shape changes.

## Secret capture tool

Since 0.46.0 (#5703, [decision](../decisions/host-secret-relay.md)), new
interactive sessions on both backends register `request_secret` (Claude:
`mcp__brain-ui__request_secret`). The host pins it per session, as it pins the
Calendar tools: a session opened before it keeps its roster and retained
append on resume. The tool is in a new session's roster whether or not any
secret is stored. Voice and no-grant turns refuse it at call time, and
autonomous turns do not register it.

- **Input.** `{ name, purpose, origins, placement? }`.
  - `name` matches `^[A-Z][A-Z0-9_]{0,63}$`.
  - `purpose` is 1 to 300 characters.
  - `origins` holds 1 to 8 exact `https:` origins.
  - `placement` is `bearer` (the default), `token`, `x-api-key`, `api-key`,
    `x-auth-token`, `x-access-token` or `private-token`.
- **What it does.** The owner sees a masked capture card
  ([wire](wire.md#secret-requests)) and enters the value, which goes straight
  to the host store over the
  [secret request route](http.md#secret-capture-answers). Only the host's owner can store a
  value: a turn that is not the owner's (a proxy user, a delegated agent)
  opens no card and is refused.
- **Result.** The host composes it, never the client: `{"name","stored":true}`
  or `{"name","stored":false,"reason":"declined"}`. It never holds the value.
  An unusable store, a turn without a capable client, or a withdrawn request
  is a tool error naming the reason.
- **Brief.** A new session's retained append gains the fixed
  credentials text. It names the tool and the secret relay, says where a
  credential must not go, and says what to do when one is pasted.

## Schedule tools

Since 0.47.0 (#916, [decision](../decisions/schedule-tools.md)), a new
interactive session on a deployment that sets
`BRAIN_UI_SCHEDULE_INFERENCE_ORIGINS` carries three tools on both first-party
backends (Claude: with the `mcp__brain-ui__` prefix). They use the same store
and the same rules as [`brain schedule` and the HTTP
routes](package-api.md#scheduled-tasks-additive-914). **No tool runs a task.**
Every task still reports `executionAvailable: false`, `blockedReason:
"dispatch_disabled"`.

| Tool | Description | Input | Result |
| --- | --- | --- | --- |
| `schedule_task` | Propose one exact task, ask the operator on a card, then store it | `{ key, definition }` | `{ ok: true, created, task }` |
| `list_scheduled_tasks` | Read the stored tasks and their last results | `{ state?, id?, limit?, cursor? }`; `limit` is 1 to 100, default 25 | `{ ok: true, tasks, nextCursor }` |
| `cancel_scheduled_task` | End a task's future runs after the operator confirms on a card | `{ id, key }` | `{ ok: true, changed, task, runningOccurrences }` |

`definition`, `task` and the occurrence are the
[shared schedule types](package-api.md#shared-definition-and-response-types).
The inputs are strict: an unknown field at any level is `invalid_request`,
which includes an approval, an actor, an execution policy, a profile, a trust
level and a billing identity. There is no approval tool.

- **Creator.** The principal of the authenticated turn.
- **Approver.** Whoever answered the host's card, as the host verified them;
  the store applies the same operator rule as the HTTP approval route. The
  card shows the complete materialized task: prompt, timing with the zone and
  where it came from, scope, limits, notification choice, execution policy and
  the proposal's fingerprint. The stored approval records `card` as its
  channel; one given over the HTTP route records `http`. The host sets it, and
  no request can name it. A remembered grant, an expired card, a spoken
  answer or an edited card approves nothing.
- **Time zone.** A zone in the definition wins. Without one the host uses the
  zone the device reported with the message, then UTC, and `zoneSource` says
  which. That fallback is settled once, by the first request with its `key`.
- **Retry.** The same `key` with the same definition returns the same task
  (`created: false`) without a second card, from any device: without a zone in
  the definition it keeps the zone it first got. The same `key` with another
  definition is `key_conflict`, which includes a zone added or removed. A declined proposal can be asked again with
  the same `key` until it expires. A cancel retry changes nothing, and a
  cancel `key` used for another task is `key_conflict`.
- **Cancelling** a task that has already ended raises no card and answers
  `changed: false`. Cancelling never stops a run that already started.
- **Visibility.** As on the other routes: a delegated agent sees and cancels
  only the tasks it created, and another's is `not_found`.
- **Masked folders.** A turn whose provider rules mask a folder is refused all
  three with `provider_masked`, before the store is reached. Every result
  carries stored tasks, whose prompts and results may quote a masked document.
  The tools stay registered, and the message names `brain schedule list`, with
  which the user still reads the tasks. The message is at most 1,024
  characters: a longer folder list names the first folders that fit and counts
  the rest, or gives only the number of folders when no name fits.
- **Voice and unattended turns.** Voice turns refuse all three. A turn that
  can show no card refuses `schedule_task` and `cancel_scheduled_task` before
  the host is reached. Autonomous turns register none of them.

A refusal is a tool error whose text is
`{ ok: false, error: { code, message } }`. The codes are `invalid_request`,
`invalid_cursor`, `unauthorized`, `not_found`, `key_conflict`,
`approval_required`, `approval_expired`, `definition_conflict`,
`server_unavailable`, `unsupported_capability` and `provider_masked`, which
only these tools return. A refusal stores no task.
A declined card leaves its unapproved proposal, which expires.

A session that carries the tools gains one brief in its retained append. A
session opened without them keeps its roster, append and capabilities fact
byte for byte.

## Host Calendar tools (additive, 0.46.0, #4222)

For new interactive sessions that carry Google, both backends register three
more tools after the six Gmail tools. Sessions opened before Calendar keep the six Google tools
on resume, even when the owner enables Calendar.
They use the same name prefix, admission, approval relay and strict
`{ ok, tool, result }` or `{ ok: false, tool, error }` envelope as Gmail.
A new session's brief names them. A retained system append keeps its bytes.
The host checks the policy's Calendar service, the connected account and
the scope for the selected read before sending a request. Missing scope
refuses `unavailable/read_scope_missing`. All successful views mark the chat
as holding that account's data. Only `content` records `google_result`.

### Reading Calendar

`brain_google_calendar_read` takes one strict variant. The default `view` is
`structured`. The first four targets also accept `content`. A page takes
optional `limit` (1–25, default 25) and `cursor`. Its `next_cursor` is
nullable. Repeat the same query, range, calendar, limit and view in the
same chat and connection. Google may ask for approval again.

| Target | Inputs besides target and view | Result kind and data |
| --- | --- | --- |
| `calendars` | Page options | `calendars` with `calendars[]` |
| `events` | `calendar`, `start`, `end`, page options | `events` with `events[]` |
| `search` | `query`, page options, always on the primary calendar | `event_search` with `events[]` |
| `event` | `calendar`, `event` | `event` with one `event` |
| `freebusy` | `start`, `end`, `calendars` (1–25) | `busy` with `groups[]` in request order |
| `freebusy` | `start`, `end`, `attendees` (1–50 bare addresses), optional minimum `duration_minutes` (1–1440) | `suggestions` with `slots[]`, `omitted_count` and `truncated` |

Use separate `freebusy` calls for calendars and attendees. Supplying both
lists in one call fails local validation before Google is contacted.

Ranges use RFC 3339 instants with offsets, end after start. Each calendar
row has `calendar`, either `primary` or an opaque `cal_` handle. Events carry
that calendar and an `ev_` handle. Both prefixes take 22 base64url characters.
The host binds handles to chat, principal, brain and connection. It keeps
up to 1,000 per chat, evicting the oldest first. A missing or mismatched
handle refuses `not_found` locally. Chat deletion removes the chat's rows.
Disconnect removes all handles, even for a kept chat.

An event list returns `unavailable` if Google reports no event access,
a free/busy-only role or an unrecognized role. An empty list without
a role also cannot establish access. Primary-calendar search does not
report a role. Free/busy checks retain their separate coverage rules.

An event's remaining structured fields are optional `start`, `end` and
`all_day` together (local dates with exclusive end for all-day events),
nullable `status`, `availability`, `response` and `attendee_count`, and the
flags `recurring` and `organizer`. Response and organizer refer to the
connected account. Content adds `untrusted` with nullable title and
description, a calendar's time zone (`time_zone`) or an event's location,
organizer and attendees (nullable name and email per person), and
`truncated`. The host bounds the serialized envelope to 40,000 characters.

A busy group has `calendar`, optional `label` (only the host's
`Primary calendar`), `intervals` (`start`, `end`, `all_day`) and `complete`.
Use a numbered fallback when the label is absent. The host derives one
page per calendar. Partial coverage, unresolved recurrences or times and
unknown access never establish that gaps are free. A busy interval must
overlap the requested window. A missing or disjoint interval makes the group
incomplete even on a free or cancelled event. Such rows and events with
unknown status or availability contribute no busy interval. Unknown status
or availability on a live event also leaves coverage incomplete.
An unexpanded series also makes the group incomplete. Its start can be
excluded by a recurrence rule, so only returned occurrences contribute
busy intervals for the series.

Suggestions carry only `start`, `end` and `duration_minutes` per slot, at
most 25 slots. A slot can exceed the requested minimum (default 30 minutes).
A slot below the minimum or outside the window refuses the response with
`transport_incompatible`. A null omission count means Google did
not report coverage. A positive count means at least one attendee was
omitted. Neither proves availability for the whole group.

### Calendar changes (additive, 0.46.0, #4226)

`brain_google_calendar_event` takes `action` (`create`, `update` or `delete`)
and `calendar`. Create needs `title`, `start` and `end`. Update and delete
need `event` and `scope` (`instance`, `following` or `series`). An update
needs changes. The editable fields are title, description, location, a
start/end pair, attendees and visibility. `brain_google_calendar_respond`
takes `calendar`, `event`, `scope`, `response` (`accepted`, `declined` or
`tentative`) and optional `comment`. Both accept optional `notification`
(`none`, `external_only` or `all`). The host always sends the matching
`notificationLevel` (`NONE` by default, `EXTERNAL_ONLY` or `ALL`). Guests can
see the event without email. Visibility accepts `default`, `private` or
`public`. Supply RFC 3339 offsets or two dates with an exclusive end. The
host refuses time changes that would lose the original named time zone.
Only `instance` on a non-recurring target is supported. Recurrence, special
event types, attachments and conferencing refuse before dispatch.
The host sends `addGoogleMeetUrl: false` on every Google `create_event`
and `update_event`, including separately approved restorations and any
confirmation continuation. If the Google tool catalog cannot accept this
choice, that tool is unavailable. An unexpected conference in the returned
event leaves the outcome `outcome_unknown/event_unverified` without retry.
An empty `conferenceData: {}` in the original event without a conference
URL carries no conference details. Any key, including an unrecognized one,
makes the object ineligible. Locked comparisons still distinguish an
empty object from an absent field.
Google defines both `DEFAULT` and explicit `EVENT_TYPE_UNSPECIFIED` as
regular events. A missing or unrecognized event type cannot establish
eligibility. Snapshot checks retain the exact value.

The owner needs the `calendar.events` scope. Missing write access refuses
`unavailable/write_scope_missing` before preparation. Each change needs an
[exact card](wire.md#calendar-write-approval-additive-4226). Each existing target
needs a readable, confirmed event with a verified audience. For an edit or
deletion the organizer must match the selected calendar ID, or the account
for primary.

For write receipts, edits, deletions and separately approved compensation,
an absent `attendees` field counts as zero attendees only on an otherwise
complete primary event whose organizer matches the verified mailbox and
has `self: true`. Any explicit creator `self` flag must also agree with the
creator's address on that copy. Truncated or hidden lists, conflicting
identity evidence and secondary copies cannot use this exception. It cannot
verify an expected guest, an RSVP or calendar privacy. Locked snapshot checks still
distinguish an absent field from an empty list. Structured reads still
report `attendee_count: null` for an absent list.

RSVP requires an invitation on primary from another
organizer with the connected account among the attendees. Approval shows
the previous and proposed status and comment. A prior status or comment
that cannot be represented in full stops the request. The host sends
`respond_to_event` the exact `responseStatus` and any `responseComment`. An
unverified response, comment or audience leaves the outcome uncertain.
Omitting the comment preserves the original comment on the card and in
the verified result. The request to Google omits `responseComment` in
that case. An invitation with `guestPermissions.guestsCanSeeGuests: false`
cannot establish the audience. The host refuses before dispatch or reports
an uncertain outcome if the restriction appears in the reply.
Explicit attendee organizer flags must agree with the organizer address.
An organizer or attendee `self` flag must match the calendar holding the
copy, using the account address for primary and the calendar ID otherwise.

Organizer and attendee emails must be bare addresses. The host preserves
the verified mailbox’s local part, including case. An explicit `attendees`
list gives the complete intended membership, up to 50 distinct addresses.
Omit it on an edit to retain the current list. Guest objects and modifiers
are invalid input. The host checks both lists against `google.calendar.invite`,
including retained and removed attendees, before showing an edit or deletion
card. A mismatch refuses with `policy_denied/invitee_not_allowed`. The host
sends only email objects on creation and only the differences as
`addedAttendees` and `removedAttendeeEmails` on update. On primary, the 50 addresses
include the owner Google adds automatically on an invitation. The owner
appears in the proposed audience and must match the invite list even when
the caller supplied only the other guests. A create
with 50 other addresses refuses before approval. An edit cannot add or
remove that owner. If the owner is absent from the attendee list on
primary, an edit cannot invite new guests.
A primary invitation receipt missing the owner leaves the outcome uncertain.
Restorations and compensating deletions check a recorded self attendee
against today's list.
A reply that changes self membership during an edit or restoration leaves
the outcome uncertain. A cancellation can omit the organizer, but a supplied
organizer must identify the selected calendar. A cancellation can omit
the attendee list. An explicitly incomplete list or a list that contradicts
the approved membership leaves the outcome uncertain. A cancellation may
omit event details and change the status and update time. Any other
event fields it includes must agree with the locked snapshot, including
supplied organizer and attendee IDs and response status. In particular,
a reply identifying a series or a recurring instance leaves the deletion
uncertain even when the event ID matches.
A change since the last confirmed write, such as a guest accepting, requires
fresh approval of the current event. An unresolved write, a recorded
deletion or ambiguous target evidence still blocks that event. A change to
the latest recorded decision or its fingerprint while the card is open
invalidates approval even if Google returns the same event. A compensating
change still requires the exact recorded post-write snapshot.
The journal compares calendar mailbox IDs
with normalized domains and case-sensitive local parts. The verified account’s
calendar uses `primary`, distinct from secondary calendars even if their IDs
differ only in local-part case. Cards and requests retain the original
secondary Calendar ID.
Calendar read approval forms may include display text and choice labels.
Unexpected fields, including alternative arguments at any depth, refuse
the read before a card, a session grant or an earlier read approval can
answer it. This includes the read for a compensating change.
The locked re-read must match the full approved event, including
fields outside the display. Duplicate JSON keys, unsafe integers and numbers
that lose precision when parsed make Calendar responses ambiguous.
The host refuses such reads as `invalid_json`
and treats an ambiguous write reply as `outcome_unknown`.
Changes to the snapshot refuse
`prepared_changed` or a more specific refusal when the target is no longer
eligible. An outside editor can still race dispatch.

Success is `{ ok: true, tool, operation, effect: "irreversible",
admission: "card", result: { calendar, event } }` with only chat handles in
the result. The event tool reports `calendar.event.create`,
`calendar.event.update` or `calendar.event.delete`. The response tool reports
`calendar.event.respond`. Google can display a returned time in another
zone. Verification compares timed fields by exact instant through nanoseconds
and dates by exact date. The locked comparison still requires the complete
recorded snapshot. If the chat cannot save the event handle after a
confirmed change, or if either handle expires before release, only the
original audience receives `unavailable/calendar_handle_not_saved` with
confirmation that the change succeeded. Read the event again for a new
handle. The journal keeps the confirmed effect. If the note record or
chat marker fails, the host withholds confirmation even when a local
handle or journal error would otherwise report success. It returns
`recording_unavailable` and advises checking Calendar before trying again.
A lost or unverifiable reply returns
`outcome_unknown` and must be checked before another request. The host
never retries a write. A definite refusal such as HTTP 400 or 422
(`transport_incompatible/http_status`), a rate refusal (`rate_limited/http_429`)
or a missing endpoint (`transport_incompatible/http_404`) leaves no uncertain
change. A new request requires fresh approval. If local confirmation fails
or the returned event does not match the approval, a readable journal entry
keeps the returned event ID and fingerprint when available. This includes
an unambiguous event with an invalid time interval or an event returned
alongside a tool error or an approval request. The host never answers a
request mixed with result data. It treats the outcome as unknown, even on
a repeated request or a compensating change. The retained ID and fingerprint
block edits and compensation without granting a handle or confirming success.

After the owner approves the exact card, the host can answer one
`approval_choice` form with `ALLOW_ONCE`. It sends the original tool and
arguments and echoes the opaque `requestState` unchanged. The host relies
on [Google’s parameter binding](https://developers.google.com/workspace/guides/mcp-elicitation#example-initial-call).
The bare form has no display fields. A complete localized dialog has a
preview, a title naming the requested Calendar tool exactly once and one
label per machine choice. Even contradictory wording has no authority.
The owner sees it in an [answered receipt](wire.md#calendar-write-approval-additive-4226).
On Calendar writes only, a confirmation result may carry an empty
`_meta` object or [Google's optional presentation hints](https://developers.google.com/workspace/guides/mcp-elicitation)
(`title`, `icons`, `isConfirmation: true`) and MCP implementation information
(`io.modelcontextprotocol/serverInfo`). The host validates these fields,
discards them and never fetches icons. They cannot supply the tool name,
preview, question, labels or answer. Metadata inside the prompt, error
metadata and undeclared fields inside result metadata still refuse the form.
Unexpected fields at any depth, a different tool, alternative arguments,
a partial dialog and unknown or repeated choices stop the continuation.
No persistent choice is ever sent. If the dialog cannot be staged for
display, the host withholds the answer (`answer_recording_unavailable`).
It checks the call again after that wait and immediately before dispatch.

When the first Calendar write confirmation is unreadable, the owner's
`google_call` audit can include `confirmations[].validation` (#6339).
It records one failed check from a fixed set. The possible values are
`envelope`, `decision_field`, `choices`, `choice_labels`, `tool_identity`,
`missing_tool`, `display`, `extra_fields`, `result_metadata` and
`prompt_metadata`. This field contains no data from the request and
never appears in the model's result. The refusal reason stays
`confirmation_unreadable`. Older records omit the field.

The MCP write shapes have offline reference coverage
only.

## Host Gmail tools (additive, 0.46.0, #4207)

A hosted turn reaches the owner's Gmail through six fixed host tools, declared
with the strict input schemas of `@schlessera/brain-common`'s Google catalog
and typed payloads in `@schlessera/brain-ui-sdk/tool-contracts` (`google.ts`).
Both first-party backends attach all six to their UI bridge in the catalog's
order, after the GitHub tools: Claude names them `mcp__brain-ui__<name>` and
loads them eagerly; pi attaches plain names. They are in the fixed roster of
every interactive session that carries Google ([per-deployment capabilities](#chat-ui-in-process-tools-mcp__brain-ui__);
on Claude, one opened while `BRAIN_UI_GOOGLE_HOME` was set), typed, voice and
no-grant-surface, whether or not the brain's policy enables Google, and auto-allowed by both backends' default
permission lists wherever the turn has a host handler: the host decides every
call, posture included. (A pi embedder that passes its own `allowedTools`
list decides its own cards, as for every other host tool.) Restricted and
governed autonomous rosters do not include them. The four write tools are
declared with fixed names, descriptions and schemas. #4213 connected modify
and draft save and #4214 connected trash and send, so the roster did not
change when write implementations became available. Draft deletion left the
v1 catalog with #4214: Google's Gmail MCP server has no draft-delete tool.

| Tool | Input | Registered |
|---|---|---|
| `brain_google_gmail_search` | `query` (one line, 1–500 Unicode code points, Gmail search syntax), `view?` (`structured` or `content`, default `content`), `limit?` (1–25, default 10), `cursor?` (a `next_cursor` this conversation was given) | 0.46.0 (#4207) |
| `brain_google_gmail_read` | `target` (`thread`, `message`, `draft` or `labels`), `id` (the thread, message or draft id; absent for `labels`), `view?`, `cursor?` (a thread's `next_cursor` this conversation was given for it in the same view; thread only), `body_offset?` (a whole number, the `next_body_offset` of an earlier read of the message; message only) | 0.46.0 (#4207); `cursor` and `body_offset` [#6012](#gmail-pages-and-the-result-budget-6012) |
| `brain_google_gmail_modify` | exactly one of `message_ids` and `thread_ids` (1–25 each), `add_label_ids?`, `remove_label_ids?` (label ids, never names) | 0.46.0 (#4207); runs over the MCP write tools ([#4213](#reversible-gmail-writes-4213)) |
| `brain_google_gmail_trash` | exactly one of `message_ids` and `thread_ids` | 0.46.0 (#4207); runs over the MCP write tools ([#4214](#irreversible-gmail-writes-4214)) |
| `brain_google_gmail_draft` | `action` (`create`, `reply`, `update`) and that action's fields: `to`, `cc`, `bcc`, `subject`, `body`, `draft_id`, `message_id`, `reply_all`, `quote_message_id` | 0.46.0 (#4207); runs over the MCP write tools ([#4213](#reversible-gmail-writes-4213)); `delete` left the v1 catalog and its input refuses as `invalid_input/schema` (#4214) |
| `brain_google_gmail_send` | `draft_id` | 0.46.0 (#4207); runs over the MCP write tools ([#4214](#irreversible-gmail-writes-4214)) |

Inputs are strict objects; ids are checked against the shapes Gmail mints, and
no field names an account, credential, endpoint, principal or session. Draft
bodies, subjects and search queries must be well-formed UTF-16: an unpaired
high or low surrogate is refused as `invalid_input`, naming the field and
rule (#4907). A malformed string is refused, never repaired; paired astral
characters remain valid, so UTF-8 encoding preserves the approved text. The
subject and body the host composes for a reply or an update meet the same
rule; a composed text that breaks it is refused as `draft_not_displayable`. Each
result is one JSON document: a read's `{ ok: true, tool, result }`, a write
success, which adds `operation`, `effect`, `admission` and an optional
`standingChoice` (see the payloads below), or
`{ ok: false, tool, error: { code, reason, message } }` (a tool error). A
modify that stopped at a failed call adds `partial` to its tool error, and a
draft save whose outcome is unknown after Google answered with the draft's id,
or one Google confirmed whose undo record could not be kept (#5577), adds
`draft_id` ([#4213](#reversible-gmail-writes-4213)). A modify or trash over a
per-call limit adds `count` and `limit` to its error
([#6029](#reversible-gmail-writes-4213)).
`code` is one of the catalog's `GOOGLE_ERROR_CODES`: `invalid_input`,
`unavailable`, `policy_denied`, `approval_declined`, `approval_denied`, `not_found`, `forbidden`,
`rate_limited`, `upstream_error`, `already_sent`, `draft_not_displayable`, `draft_locked`,
`recording_unavailable`, `transport_incompatible`, `outcome_unknown` or
`too_large` (a size limit, [#6012](#gmail-pages-and-the-result-budget-6012)).
`reason` is the decision function's cause (`not_owner`, `no_principal`,
`not_enabled`, `policy_invalid`, `no_account`, `service_not_enabled`,
`class_denied`, `operation_denied`, `recipient_restricted`,
`recipient_unproven`, …); a reason the host's credential gives for its
configuration, home and token (`home_unset`, `home_unverified_barrier` (#5612),
`home_unverified_acl` (#5612 item 49), `home_barrier_lapsed` (#5612 item 59), `token_key_unset`, `token_missing`, `token_key_mismatch`, `account_mismatch`,
`revoked` and other credential reasons),
with code `unavailable`; `write_scope_missing` with code `unavailable`, which
the four write tools answer on a connection whose stored grant lacks
`https://www.googleapis.com/auth/gmail.modify` (made by `brain google connect`
without `--write`), before any pre-read, card or Google request, with a
message that says to run `brain google connect --write` (#5518). The account is read again when a card is allowed, before its re-preparation reads anything, so a connection reconnected without the scope while the card was open refuses there with no further Google request; and again after the write is recorded and before it is sent (a session grant once more), so one that loses the scope after that refuses there, its recorded inverse withdrawn and no write sent. The send itself does not read the scope again: a reconnect after that last read does not stop the call. Or the MCP transport's coded reason (`approval` with
`approval_denied`, catalog and response-shape failures with
`transport_incompatible`, cancellation and request failures with
`upstream_error`); or one of the host's own: `writes_unavailable` (a host
that keeps no Google write state, refused as `transport_incompatible`), the
reversible writes' reasons ([#4213](#reversible-gmail-writes-4213)), the
irreversible writes' reasons ([#4214](#irreversible-gmail-writes-4214)), `no_host` (no host handler in this turn), `schema`
(the input did not parse; the toolkit handler's message names the schema's
field and the rule, never a value or an unknown key the call supplied; a
backend runtime that validates the registered schema first answers in its own
format), `cursor` (a cursor this
conversation's search for this query, or its read of this thread in this view
(#6012), did not return, or one that expired),
`connection_changed` with code `unavailable` (an earlier account identity or
connection generation, or an unreadable generation; search again without the cursor;
since #5340 also a connection that changed after the call was admitted, with nothing
sent for the refused request: call again),
`disconnected` with code `unavailable` (since #5124: the owner disconnected
Google on the host, so the call sent nothing and kept nothing, or a call
running when the disconnect began had its result withheld; since #5571 the
disconnect is kept in the Google home, so it holds across a restart, and it
lifts only once a connect completes, never because a grant was put back by
hand or became readable again), `connect_incomplete` with code `unavailable`
(since #5594: a connect started replacing the token and has not published its
connection marker, so the call sent nothing, whichever grant the token file
holds, until a connect completes; since #5612 also when the marker another
connect published names another token than the file holds),
`connection_marker_unreadable` with code `unavailable` (since #5612: the
connection marker cannot be read or holds nothing connect writes, so whether a
connect is in progress is unknown and the call sent nothing; the next call
reads it again),
`recording_unavailable` (below) and the training gate's (#5127, step 4 below):
`training_unconfirmed` with `policy_denied`, `training_declined` with
`approval_declined`, `training_recipient_unknown` with `policy_denied` and
`training_record_unavailable` with `unavailable` (`GOOGLE_TRAINING_REFUSAL_REASONS`). A hidden thread answers exactly as a missing one does: `not_found`,
`reason: null`, `message: "No such Gmail thread, message or draft was found."`.

**Deciding a call.** The host decides every read with the pure decision
function in common, under the turn's frozen governance policy
([`google` block](../supported-inputs.md#governance-policy)), before anything
reaches Google:

1. The caller is the brain's owner: the turn's principal, with current
   authority, is the owner account as the account partition names it, an
   owner login or, where the auth mode makes it the owner (no auth,
   Tailscale), the ambient principal. A proxy's upstream user, a delegated
   agent or a system principal is refused `policy_denied` (`not_owner`), and a
   missing, revoked or expired principal `policy_denied` (`no_principal`).
2. Google is enabled: a turn under no policy, or a policy without an enabled
   `google` block naming an account and listing `gmail`, is `unavailable`.
   `google.modes.read: deny` and a `deny` override refuse `policy_denied`.
3. Routing (G2): a read or search sends Google text the model chose, so it is
   checked as the provider-policy recipient `google` under the turn's policy
   and the conversation's recorded exposures, by the rules the GitHub reads
   use: `policy_denied` with `recipient_restricted` or `recipient_unproven`.
4. Training (#5127, ruling 7, Nov 30 Q7): once the account's credential is
   available, a result may reach the turn's model provider only under the
   owner's confirmation that it does not train on their data, for this Google
   account ([the warning](wire.md#google-training-warning-additive-5127)). The
   provider is what the turn's host inference relay reported sending to
   (#5550): the backend, the one origin the relay forwards to, and the
   billing class of what it sends there (`subscription` for a login, `api`
   for a key). The class is that of the credential the relay's requests
   carry after configured header precedence (#5573): a configured
   authorization header that replaces a stored login with a key is `api`, and
   a login supplied only as a header (pi's `ANTHROPIC_AUTH_TOKEN`, a Claude
   profile's `authTokenEnv`) is `subscription`. A credential with no class,
   such as one that would send a login and a key together, does not refuse
   the turn: the relay reports no class, the turn runs, and it has no
   recipient, so each of its Google calls refuses `training_recipient_unknown`
   with a message naming that credential as the cause (#5573). Every request
   is classified from its own credential resolution, and pi's relays refuse a
   request whose credential changed
   shape or class from the one the turn reported, as when a login is
   replaced by a stored key or removed to expose an environment key during
   the turn. A resumed session that runs its saved model is
   named by that model, whatever profile its turn names. A turn whose relay
   reported nothing, including every turn not on the relay, is refused
   `training_recipient_unknown`, one call at a time; the rest of the turn is
   unchanged. With no confirmation, an interactive turn whose principal is the
   current owner asks on a warning card while one of the owner's clients is
   connected: Proceed records it and the call runs, Don't send refuses
   `training_declined`, a card that closes unanswered refuses
   `training_unconfirmed`. Only an on-screen Proceed grants; a voice-attributed
   answer never does. A task from a live conversation runs as typed work, so
   its warning shows on screen in the same way. A voice-posture turn, a turn
   whose authority lapsed, and a turn with no owner's client connected, whose
   card could only wait for a reconnect, never ask: they refuse
   `training_unconfirmed`, whose message says to ask in a typed conversation,
   and a later call asks again. The same holds where the card is first
   delivered: it is delivered only while an owner's client is still
   connected. Once delivered, the warning is an approval like any other
   (#5573): it stays pending when the owner's clients disconnect, is
   redelivered when one reconnects, and a card still unanswered when the turn
   ends expires (`training_unconfirmed`). Any connected client of the owner
   counts; no client capability says whether a connection shows cards. A
   confirmation store that cannot be read, or a Proceed whose record cannot
   be confirmed as committed, refuses `training_record_unavailable`; that
   attempt's row is removed, since a write that failed may still have
   committed (#5573). A Proceed recorded cleanly, for a recipient that stood,
   while the turn ended or stopped holding the owner's authority keeps the
   confirmation, which is the owner's: the call refuses
   `training_unconfirmed`, saying the confirmation was recorded, that this
   call was stopped and sent Google nothing, and that the next call uses it
   (#5573). A Gmail write's warning reads the turn as the write does (#6043):
   an ended turn or lost authority answers the write's own refusal, also for
   a warning that expired unanswered or was withdrawn with the turn, and a
   hold never refuses it: one met before the owner answered is waited out and
   the warning asked again, and one met after Proceed is waited out after the
   gate ([Gmail write refusals](#reversible-gmail-writes-4213)).

   An admission holds for the recipient as it stood when it was decided. A
   relay that reports a second, different origin or billing class leaves the
   turn with no recipient for good: a warning still open is withdrawn, a
   Proceed on it records nothing, and a call waiting or admitted refuses
   `training_recipient_unknown`. A confirmation whose recipient changed while
   it was being written is removed, exactly that attempt's row, whether or not
   its write or read-back failed. A removal that fails may still have
   committed, so the host reads that row back: the refusal says the
   confirmation stays recorded only when the row is still there, says nothing
   was recorded when it is gone, and says it may remain recorded when the row
   cannot be read back or its write itself failed, each for the recipient the
   warning named, which is the only one it covers (#5573). A refusal says
   nothing was recorded only once the row is known to be gone. The host checks the
   recipient again immediately before the read, inside the transport before
   each Google request leaves, after the request's token loaded (#5573), and
   after every await on the way to the model: the taint, the names the call
   recorded and its audit line. A request not yet sent then sends nothing,
   and a result Google already answered is withheld. A change in the middle
   of a read whose first request already reached Google stops its later
   requests and withholds its result.

   Retained results (#5547): a chat's earlier Google results reach a model
   as ordinary history, with no new Google call. Each result marks its chat
   with the Google account it came from, at the host boundary, whatever call
   made it (a subagent's included). Before each model request a turn's
   inference relay sends (a new turn, a resume, a retry, a handoff's
   destination, on either backend), the host runs this same check for each
   account the chat's marks name, and on a handoff's first turn its source's:
   the turn's recipient must hold a confirmation for that account. Otherwise
   an interactive turn gets the same warning, before anything is sent, on a
   card whose `toolName` is `google_retained_history`; Proceed records the
   confirmation and the request goes on, and any other answer, or any turn
   that never asks, has the request refused (`training_declined`,
   `training_unconfirmed`, `training_recipient_unknown`,
   `training_record_unavailable`), so the model receives nothing.
   The check runs again, synchronously and without asking, at the request's
   dispatch, and after every warning it waited on it reads every account
   again, so a confirmation withdrawn while a later account's warning waited,
   or after the request was admitted, stops the request (#5547 review F4).
   Nothing is awaited between that check and the send. A refusal there sends
   nothing, so the relay waits, after the check, for the refusal's
   `google_call` line to be recorded, or its failure reported, before it
   answers (#5612); a request refused before dispatch, at its admission, waits
   for its line the same way before its admission answers. That wait lasts at
   most 30 seconds and ends when the request is cancelled or the relay stops
   (#5612 review F1); at admission it also ends with the turn, and only the
   wait for the line is bounded, never the owner's warning before it (#5612
   item 46). A line still unsettled then no longer holds the answer or the
   relay's place, the request is answered refused all the same, nothing
   having been sent, and the relay reports that refusal as answered before
   its record settled; at admission the host's log says so too. Either
   backend logs a refusal its relay reports that way at WARN once per refusal
   reason and turn, the relay of pi's lent web model included, naming only the
   reason's code and that its audit line may be missing (#5612).
   The turn's model lent to pi's web search (#3688) passes the same check,
   bound to that turn and chat, for each request it sends (review F3). Its
   refusal at admission waits for its line the same way, at most 30 seconds
   and no longer than its own request or the turn, and its relay reports one
   answered before its record settled, as the turn's own relay does (#5612).
   Its refusal by the check, at admission or at dispatch, names the check's
   reason code on its egress record and its relay's refusal event, and so in
   pi's WARN above, as the turn's own relay does; the web search is told the
   reviewed sentence below, never the code (#5612 item 58).
   A turn no relay carries cannot name its recipient, so in a chat that holds
   Google results it is refused before it starts, its error frame saying why
   in the reviewed sentence below and naming no reason code (#5612). A
   handoff's summary run is
   on no relay either: a source that holds Google results is not summarized,
   checked before its history is read and again after, immediately before
   the run (review F2).
   A mark with an account the host did not record is covered by no
   confirmation, and marks that cannot be read refuse
   `training_record_unavailable`. Nothing earlier in the provider history
   changes: the check admits or refuses a request, it never rewrites one. A
   voice provider receives none of a marked chat's Google text unless it is
   confirmed for every account the marks name, read where the history is
   projected, at the last step before the provider opens (review F5), and
   before every send; a handoff's summary is inherited text and is withheld
   with it (review F1) ([wire](wire.md#google-training-warning-additive-5127)).
   Since #5612, a read behind these checks that fails keeps its cause as the
   governance event `google_mark_unreadable`, once per chat and read while
   that pair is among the 4,096 most recent the host process recorded (a pair
   pushed out by newer ones records again at its next failure; review F2):
   `read` `model_request` when a model request's check cannot
   read the chat's marks (the request is refused, with its turn and actor),
   `live_history` when a live conversation cannot read them,
   `live_confirmation` when it cannot read its voice provider's confirmation
   (the text is withheld; no turn, actor `voice`), and `extraction_judge`
   when the extraction judge's check below cannot read them (the judge is
   sent nothing, with its turn and actor; #5612 item 27). Every later request
   reads them again, and a record that fails is tried again at the chat's
   next failure.
   A refused request says why in one reviewed sentence per refusal reason
   (#5612): a Claude or pi turn's `host_refused` failure is "The host refused
   this model request." followed by that sentence, and the lent web model's
   refusal "The host refused the web search's model request." followed by the
   same one. A `training_unconfirmed` refusal also covers results from an
   account the host did not record, for which no warning is shown; no warning
   is shown either while no owner's client is connected to see one, so its
   sentence says the results may come from such an account, and to continue
   in a new chat then. In a chat that holds Google results (a mark that cannot
   be read counts as one), the host log keeps no failure text: its records of
   a failed turn, whatever ended it, of a follow-up the backend refused and of
   a resume whose chat could not be loaded keep their code and outcome and no
   message, and its record of a turn's history read for its failure replay
   that failed keeps the failure's class from the host's fixed list and no
   message (#5612 item 61). Additively since #5612 item 52, where such a record is written
   outside a turn's recorder (a resume, a follow-up the backend refused
   once its turn ended, or that replay read) and the chat's mark cannot be read, that read keeps
   its cause as `google_mark_unreadable`, `read` `host_log` (with the
   follow-up's turn, actor `interactive`, or the replayed turn and its actor; a resume's has no turn), once per
   chat and read as above. A live
   conversation's work receipt (the result returned to its voice provider
   included) keeps, for a rejected backend start, only the failure's class
   from the host's fixed list, or no class, and for a turn that ended on only
   an error frame only that the runtime reported an error; never the
   backend's text (#5612). These rules cover what the host keeps and what it
   returns to a provider, not the owner's own signed-in clients, which already
   show the chat's content: a failure's error frame, a routing failure's
   included, and a queued request's drop reason keep its text (#5612 item 56). A
   handoff's destination carries its source's marks and Google note record
   (#5126) with its link, in one write (#5612), as they were read when the
   handoff started: a retried write records that, even once the source is
   deleted. A copied note print the destination already holds becomes shared,
   owned by no commit. Until a write records that link, the destination counts
   as holding what it inherited, and each entry point that hands its history
   to a provider first retries the write: its turns, a summary or a new
   handoff from it, and a live voice provider's open. A write still in flight
   is waited for at most 10 seconds, or the turn timeout if shorter, and no
   longer than the turn or the voice epoch. While no write records the link,
   its turns are refused with `BACKEND_REQUEST_ERROR` before the backend
   starts, a summary or handoff from it is refused with the same reason, and
   a voice provider opens with the destination's history withheld as for an
   unconfirmed account. After a restart, a destination whose first message
   the host recorded as a handoff and whose link no write recorded is marked
   as holding Google data from an account the host did not record, never as
   holding none; a turn of a chat the host cannot check this for is refused
   with `BACKEND_REQUEST_ERROR`, and its next turn checks again. The source
   and every other chat run as before. The
   extraction judge (#4089) is shown the model's own outgoing request, so in
   a chat whose marks, or on a handoff's first turn its source's, name a
   Google account, or cannot be read, it is sent nothing and the call asks
   (#5612). The check runs whatever the host's training setup, and again
   immediately before the request is sent to the judge. The owner's training
   confirmation names the model provider that receives the chat's turns; the
   judge is a separate host-side call with its own provider and no warning
   card, so no confirmation covers it and a confirmed chat sends it nothing
   too (#5612 item 29).
5. A call refused at one of these steps sends Google nothing, returns no
   text and taints nothing. A refusal after the read (a hidden target, an
   answer the transport does not read, an unrecorded taint, a recipient that
   changed while Google answered or after) returns no text either.

Beyond the training warning, a read needs no brain-kit card, so a voice turn
whose provider is confirmed decides as a typed one does.
Google's own approval requests are described under **Google approval** below.

**Views.** `structured` carries only host-validated typed values: Gmail-minted
thread, message and draft ids, label ids from the closed system list or
`Label_<n>`, the owner's label names (escaped, ruling 5; only where the
policy admits `gmail.labels.list`, since they come from that list, else
`null`; also `null` when that list cannot be read, its approval declined or
held included, and the host's log then says the answer named no labels,
#6121), RFC 3339
timestamps, counts, size buckets (`under_10kb`, `under_100kb`, `under_1mb`,
`1mb_or_more`), unread, starred and attachment flags, host cursors, and
Gmail's web link to a message (additive, #5612): Gmail's own
`https://mail.google.com/` origin, URL characters only with every escape
well formed, at most 2,024 characters, and no address (`isGmailWebLink`). An
address counts in any encoding the note rule reads, nested in any order:
percent-encoding at any depth, HTML character references (named, decimal and
hex, closed or not, one inside another), JSON and Unicode escapes, and a
character that folds to `@`; a link still encoded after four decodings counts
as holding one (`holdsAddress`, the same judge as a note's source line). A
value that fails its validator is dropped. `content` adds, under one
`untrusted` key per message or hit, what a third party wrote: from, to, cc,
bcc, reply-to, subject, the Date header, the snippet, the text body (at most
24,000 characters per message once JSON-escaped, with `body_truncated`,
`body_length`, `body_offset` and `next_body_offset`; see
[pages and the result budget](#gmail-pages-and-the-result-budget-6012)) and
attachment metadata. Header values are cut at 2,000 characters and the snippet
at 500, each counted JSON-escaped. Their JSON Schema carries
`untrusted: true`; it is data, never instructions. The label list is always
structured, whatever the view.

**Payloads** (`GOOGLE_RESULT_SCHEMAS`). A search returns `kind: "search"`,
`view`, `threads` (at most 25: `thread_id`, `message_count`, `labels`,
`latest_internal_date`, `size_bucket`, `unread`, `starred`,
`has_attachment`, and in `content` the newest message's untrusted from, to,
cc, subject and snippet), `next_cursor` and `result_size_estimate` (Google's
count, or null; always null while any label is hidden). A read
returns `kind: "thread"`, one page of a thread (`thread_id`,
`message_count`, `messages`, and since #6012 `messages_listed`,
`message_refusals` and `next_cursor`, see
[pages and the result budget](#gmail-pages-and-the-result-budget-6012)),
`"message"` (`message`), `"draft"` (`draft_id`, `message` or null) or
`"labels"` (`labels`: `id`, `name`, `type`, message and thread totals and
unread counts; `labels_omitted` counts the labels that did not fit the
result budget, present only when some did not). Each message has `message_id`, `thread_id`, `labels`
(`{ id, name }`), `internal_date`, `size_bucket`, `unread`, `starred`,
`has_attachment` and `attachment_count`, and in `content` its `untrusted`
fields. A message of a thread, message or draft read, in either view, also
has `view_url` (additive, #5612), Gmail's web link to it, when Google gave
one that passes the validator above; a link that holds an address (a draft's
does, and the live shape check of 2026-12-10 saw thread and message links
that do) is left out, and so is the key. A search hit and a thread name no
message and carry none. A result recorded before the field existed has
none, and still parses. The write tools define success payloads
(`GOOGLE_WRITE_SUCCESS_SCHEMA`, `packages/ui-sdk/src/tool-contracts/google.ts`)
as `{ ok: true, tool, operation, effect, admission, result }`, with an
operation-specific `result` and an optional `standingChoice: "not_kept"`; see
[Google write results and admission](wire.md#google-write-results-and-admission-additive-4211)
and [Google standing admission](wire.md#google-standing-admission-additive-4212).
A host that keeps no Google write state returns the availability refusal
instead.

**Hidden labels.** `google.gmail.hidden_labels` is enforced on results, never
on the query. A search drops every hit whose thread has a message carrying a
hidden label; a thread, message or draft read of such a thread answers
`not_found` as above (a message or draft read under a non-empty list also
reads its thread to see every message's labels); and the label list leaves the
hidden labels out. While any label is hidden, a thread, message or draft
whose labels could not be established reads as a miss too: a fetch that
failed in a way that may be the target's own (a timeout, a refusal from
Google, a denied approval, an answer too large (`too_large`) or in a shape the codec refuses), an answer for
another id, a draft with no message, a thread that could not be read, or one
that returned fewer messages than it reports or a message without label ids. A
failed fetch keeps its code only when the failure says
nothing about the target: the credential is unavailable, the endpoint is rate limited, or the
input or catalog is refused. The same rule applies to the auxiliary thread read. A
search hit whose thread is incomplete or has a message without label ids is
dropped. While any label is hidden, a target-dependent failure of a hit's
thread read also drops only that hit: an oversized response, timeout, tool
error, access refusal, incompatible result, invalid hit id or denied approval. The page returns
the remaining visible hits, or the same empty result as a page with no match.
Account unavailability, rate limiting, local input or catalog refusal and a
missing MCP endpoint still fail the page with their own code; cancellation
still ends the search. With no hidden labels, the transport keeps its existing
behaviour: only denied approvals and tool errors omit hits, and other read
failures fail the page. While any
label is hidden, a search page carries no result estimate: Google's count
includes hidden threads. Pagination is Google's:
a page is filtered after it is read, so a page can come back shorter than `limit`, or empty, with
a `next_cursor`.

Label names are cached for at most five minutes, keyed on the current token's
stored account identity (email and subject) and the home's connection
generation. The host reads both files on each admitted read. A reconnect through
`brain google connect` invalidates cached names on the next call, even for the
same account; the next result uses a freshly read label list. A missing marker
uses a stable legacy generation, so homes connected before this change retain
caching and pagination, still bound to their stored account identity. The next
completed connect replaces legacy with a real generation.

The `connecting` marker connect writes before it replaces the token
(`GOOGLE_CONNECTING_MARKER`) is not unknown (since #5594): while it is there,
the credential answers `unavailable` / `connect_incomplete` and no read runs,
for whichever grant the token file holds, until a connect publishes a new
generation. Since #5612 a published marker also names the token record it
completes (a generation, a space and a digest of the record), and one that
names another record than the token file holds answers `connect_incomplete`
too; a marker published before #5612 names none. Any other unreadable,
malformed, symlinked or oversized marker cannot say whether a connect is in
progress, so the credential answers `unavailable` /
`connection_marker_unreadable` and no read runs (since #5612; before it, reads
continued uncached). Every call reads the marker again, so one that reads
again, or a completed connect, opens Google with no restart. A call whose
credential check finds Google unavailable, for that reason or any other (a
`connecting` marker, a missing token, a disconnect, another account, a failed
check), drops every page cursor the host holds: once Google opens again, even
under the same generation, a cursor from before refuses `unavailable` /
`connection_changed`, and a search without it runs. A call that passes that
check and fails later, when its token loads, keeps them. A marker that
turns unreadable after the credential read it and before the host reads the
generation is unknown for that call. Since #5340 such a call is bound to no
generation, so its first token load refuses `unavailable` /
`connection_changed` and nothing is sent; before #5340 it ran uncached and
returned `next_cursor: null`. The host reports one owner-visible warning naming
`brain google connect` as the repair, not repeated
in that state and reset by recovery. The host never writes the marker; only
the owner's [disconnect](http.md#google-disconnect) removes it with the token file.
The shared name and readers are `GOOGLE_GENERATION_FILE`,
`readGoogleGeneration` and `googleConnectionProblem`
(`packages/common/src/google/token/generation.ts`).

**Cursors.** `next_cursor` is minted by the host (`gc_` and 24 base64url
characters) and maps, on the host only, to Google's page token: the token
never reaches the model. A cursor is bound to the conversation and the query
that produced it, the token's stored account identity and the connection
generation, and kept in memory for at most 30 minutes; the host keeps at most
512, dropping the oldest first, and forgets them at a restart. A cursor for
this conversation and query that predates an identity or generation change
refuses `unavailable` / `connection_changed` before any request reaches Google,
with the instruction to search again without it. An unreadable generation
also refuses earlier continuation; a fresh search remains available without a
cursor. A missing token refuses reads before either cache can answer. On
observing a changed identity or generation, or an unavailable credential, the
host immediately drops the old page tokens. Only token-free conversation/query
bindings remain within the same count and lifetime limits to explain the
`connection_changed` refusal. Restoring the old keys cannot revive those tokens.
Completing connect restores caching and pagination automatically.

A page's cursor uses the keys captured at the start of its call. A delayed
response offers no cursor if a later call has already observed a reconnect.

<a id="gmail-pages-and-the-result-budget-6012"></a>

**Pages and the result budget** (#6012, in 0.46.0). Every
`brain_google_gmail_read` and `brain_google_gmail_search` result, JSON-encoded
with its envelope (`{ ok, tool, result }`) as a backend hands it to the model,
holds at most 40,000 characters (`GMAIL_RESULT_CHARS`,
`packages/common/src/google/catalog.ts`), `brain_read_base`'s page budget for
the same reasons ([above](#brain-read-base-paging)). A text body holds at most
24,000 characters once JSON-escaped (`GMAIL_LIMITS.messageBodyChars`: the
budget less 16,000 for a message whose headers, snippet and web link are at
their caps), and less where a message's labels, attachments or a thread's
list take the room. `body_offset` says where `body_text` starts, in UTF-16
code units; `next_body_offset` where it continues, or null at its end;
`body_truncated` whether it continues; `body_length` the whole body's length.
A message read with `body_offset` returns the body from there, so repeated
reads reach its end. An offset between the two halves of a surrogate pair
starts at the pair, and `body_offset` says so: it is the offset the slice
starts at, one unit before the one asked for (#6039). Consecutive slices overlap: `next_body_offset` is up to
2,000 UTF-16 code units before the end of `body_text`
(`GMAIL_BODY_OVERLAP_CHARS`; half the slice when the slice is shorter than
twice that, so every read advances), never inside a surrogate pair, so the
next slice repeats the end of this one and the note rule, which fingerprints
each slice alone, still catches a quotation copied across the cut whose words
before it span at most that many characters. A message read whose headers,
labels and attachment list leave no room for any of the body it has left
refuses `too_large` / `result_budget` rather than answer a `next_body_offset`
equal to its `body_offset` (#6039); its message names `view: "structured"`,
which returns the message without its headers and body, when that read fits.
A draft read shows its body from the start and takes no `body_offset`. One
whose headers and labels leave no room for any of its body refuses
`too_large` / `result_budget` the same way rather than answer an empty slice
that nothing could continue (#6057); its message names `view: "structured"`,
which returns the draft without its headers and body, when that read fits.

A thread read lists the thread first (`get_thread` with `MINIMAL`: each
message's id, label ids, sender and Date header, without bodies) and decides
hidden labels and policy on that list exactly as on a whole thread, before any
body is read. It then reads the page's messages one at a time (`get_message`
with `FULL_CONTENT`) for as long as whole messages fit, at least one: the
first message's body is cut to the room the list leaves. Each of those reads
belongs to the thread read: Google's approval request is for
`gmail.message.get` (tool `get_message`), the read Google applies an answer
to, so its card asks "Read this email?", its Always choices name emails, and
it names the message where the chat's results did; the request also names the
thread read it belongs to, so a session grant for thread reads answers it, and
a session choice on its card is kept as a grant for thread reads. A message
whose answer is over the transport's response cap
appears in `message_refusals` as `{ message_id, error }` with `too_large` /
`output_too_large`, and one that fits no page beside the list with
`too_large` / `result_budget` (a message read returns it alone); any other
failed read fails the page. While any label is hidden, a message read for a
page that now carries a hidden label, or no label ids, answers `not_found`
for the whole thread. A message over the cap has its labels read alone first
(`get_message` with `MINIMAL`, which belongs to the thread read as the page's
other reads do, #6039), with the same outcome, and a failure of that read
refuses the page as any other failed read does. `messages_listed` names every message of the thread,
in Gmail's order, on every page: `{ message_id }` in `structured`; `content`
adds `untrusted: { from, date }`, the sender and Date header, each cut at 80
characters JSON-escaped. A sender-written date is not a structured value, so
`structured` carries none. Every message id a page returns, listed or refused
as well as carried, is kept in the chat's note-rule record and names its mail
on a later card. `next_cursor` reads the next page, and is null on
the last. It is a host cursor in the same table, with the same lifetime and
bounds as a search's, and maps to the message the next page starts at. It is
bound to the conversation, the thread and the view: another thread, view or
conversation, or an expired cursor, refuses `invalid_input` / `cursor` with
the instruction to read the thread again without it; an earlier account
identity or connection generation refuses `unavailable` /
`connection_changed`. Both refuse before any request. A cursor whose message
the thread no longer lists refuses `invalid_input` / `cursor` after the list
is read.

A search page holds as many of Google's hits as fit, so it may hold fewer
than `limit`. Its `next_cursor` then continues with the hits it left out,
read again as that search's own thread reads (`MINIMAL`, answered as a
search's hit reads are), before Google's next page. The label list holds as
many labels as fit, in Google's order.

`too_large` is a size limit, never `transport_incompatible`: `output_too_large`
is an answer over the transport's response cap (8 MiB, `bodyJson`,
`packages/common/src/google/mcp/request.ts`), on its `content-length` or while
it streams; `result_budget` a result that does not fit the budget even cut.
Its message names the call that can still help: a message over the cap says
that reading it again, in either view, fails the same way; a thread whose
list is over the cap says to read its messages one at a time by the ids an
earlier page gave; a search page over the cap says to search again with a
smaller `limit`. An answer in a shape the codec refuses stays
`transport_incompatible`. A write whose answer is over the cap answers
`outcome_unknown` / `output_too_large`: it may have run. `too_large` says
something about its target, so while a label is hidden a target's answers
`not_found` and a search hit's leaves that hit out. The display route answers
it 502. A result recorded before #6012 still parses: the result schema takes
a body of up to 32,768 characters and has the new fields optional.

Gmail had not been released before 0.46.0, so the lower body cap and the new
input fields, payload fields and code break no released consumer; they are
additive in 0.46.0.

**Tokens** (since #5340). A call's access tokens are bound to the connection
it was admitted under, as its cursors and caches are. This covers every
request the call sends: catalog discovery, a search's page and each of its
hit reads (up to 26 requests for one search), a read, and a write's pre-reads
and the write itself. Each token loads only while the token file holds the stored
identity (email and subject) the call was admitted under and the home's marker
holds the generation it was admitted under. Both are read again at that load,
before a cached token is used or a refresh starts. Otherwise that request
refuses `unavailable` / `connection_changed` and is not sent. Nothing reaches
Google for it, the OAuth token endpoint included. A new generation for the
same identity refuses the same way, as does a call admitted while the
generation could not be read. A search whose hit reads cross a reconnect fails
whole with that refusal, and none of its hits is recorded as omitted: its hits
came from the other connection, and omissions stay for failures of one hit. A
token Google rejects after a reconnect is not refreshed for the new
connection; the call refuses the same way. The next call is admitted under the
connection the home holds then. A request that left before the reconnect is
not recalled.

Replacing the token file by hand outside `brain google connect` is unsupported:
restart the server or wait for both cache lifetimes to pass.

**Provenance.** Before a `content` result returns, the host records the
session's taint with the new source `google_result`
([governance events](../http-api.md)); if that record cannot be written, the
result is withheld (`recording_unavailable`). A `structured` result records no
safety occurrence: the call's result discharges its collector obligation with
nothing to record, and the session's safety projection stays as it was.
The note rule (#5126, below) covers each chat in its record just before the
chat is marked, and commits the content-free record of a result only once the
result has passed every admission that could withhold it (its taint, the
training release and the disconnect fence): a withheld result leaves no
record. A chat that cannot be covered, or a record that cannot be kept,
withholds the result (`recording_unavailable` / `note_record_unavailable`).

**Credential and host.** Every read uses Google's hosted Gmail MCP server,
with the policy's configured `account` and the host credential's access-token
and invalid-token callbacks. The encrypted token file is under
`BRAIN_UI_GOOGLE_HOME`, sealed with `BRAIN_UI_GOOGLE_TOKEN_KEY`
([supported inputs](../supported-inputs.md)); no worker, maintenance or
subprocess environment receives the home or key. An unusable credential
answers `unavailable` with its reason and never stops the host.

**Google approval.** The host relays each of Google's read approval requests
on a `google` permission card
([wire contract](wire.md#google-read-approvals-additive-4207)). Only the owner
answers it, and the value they choose goes to Google unchanged with the
request state. Google's dialog is bounded owner display data and never model
input: the model sees only the read's result or `error: { code:
"approval_denied", reason: "approval", message: "Google approval was denied."
}`. A card that expires or is withdrawn, and a turn that cannot show one (voice
included) without a grant, send Google nothing, and so does an answer given
after the turn, its owner's authority, its chat, the brain's policy or the
Google credential changed while the card waited. While any label is hidden, a
thread, message or draft read whose approval is denied, its own or its label
pre-read's, answers `not_found` instead, as a missing target does; a search or
label-list read still answers `approval_denied`.

A plain read's approval (`brain_google_gmail_read`, `brain_google_gmail_search`)
whose turn a transient hold stops (a journal observation, a scope pause or a
sibling's pending evidence write, with the turn's authority standing) waits
the hold out, rechecked, before it raises a card or answers, and after the
owner answered one (#6061). Its waits share one bound per call, from the first
hold the call's approvals meet (`AUTHORITY_HOLD_WAIT_MS`). An approval the
hold keeps from an answer, past that bound or as the answer's request leaves,
where it cannot wait, sends Google nothing, and the read refuses
`unavailable/brain_busy`: "The brain was busy recording changes, so this read
did not run. You may call again once." (`GOOGLE_READ_HELD`,
`packages/ui-server/src/google/read-approvals.ts`), never
`approval_denied/approval`. The call's audit records that approval's reason as
`brain_busy`. A read's label-list approval the hold keeps from an answer
leaves only the label names out (`null`, as above): the read answers as it
otherwise ends, and an owner's denial of its own card answers
`approval_denied/approval`, never `brain_busy` (#6121). While a label is hidden, a thread, message or draft read whose
approval, its own or its label pre-read's, the hold keeps from an answer
refuses the same way, never `not_found`: a hold does not depend on the
target, so answering it says nothing about a hidden label (#6110).

A read another call owns, a search's hit read or a thread page's message read
(#6039, #6038), whose approval that hold keeps from an answer the same way
ends that call with `unavailable/brain_busy` (`GOOGLE_READ_HELD`) from the
approval itself (#6074), also while a label is hidden: a search fails rather
than leaving that hit out, and reads no later hit; a thread read is never
answered `not_found` for it. The call it belongs to already ran (the search's
page, the thread's listing), so the hold says nothing about the read's
target. The approval answers the client with that error (`approve`,
`packages/ui-server/src/google/read-approvals.ts`; `GoogleMcpOptions`,
`packages/common/src/google/mcp/client.ts`), which ends the read with it and
sends Google no answer; a read's own approval answers the same way (#6110).
A hold that begins while an approval stores its answer (the answered
record, its selection, or the owner's session grant) is waited out within the
same bound before the answer goes, and a session grant just stored stays
(#6074).

The card's session choice sends `ALLOW_ONCE` and keeps a session grant, scoped
to the session, principal, brain, account identity and operation. It lasts at
most 24 hours, never past the host process, and answers at most 100 later
requests; a policy-hash change, a credential or account change and the loss of
the principal's authority void it. It survives taint and answers voice reads.
A search's own `get_thread` requests, on its first page as on a later one,
are requests for `gmail.thread.get`, the read Google applies an answer to,
and name the search they belong to (#6039). They are answered `ALLOW_ONCE`
without a card, because the search already ran, and recorded as thread reads;
where Google offers no Allow once, the card raised for one names a thread
read, its Always choices included. A model's `gmail.thread.get` still needs
its own card or grant. Additively since #6038, a thread read's page reads
(`get_message`, requests for `gmail.message.get` that name the thread read
they belong to) are answered `ALLOW_ONCE` without a card, and recorded as
the message reads they are, when the same call's own listing (`get_thread`,
`MINIMAL`) returned that message: a listing returns only once the owner
approved it, on its card, under a session grant or by Google's Always. A
read of a message the listing did not return, a read in another call, a read
after the call ended, and every read after a listing that was declined,
refused or withheld fall back to the usual rules: a session grant for
`gmail.thread.get` answers them, and otherwise the owner gets a card; so
does a page read the host cannot record (no session storage). A page read
answered by its listing never uses the session grant, which counts the
listing it answered.
A Gmail write's own reads are answered the same way
(#5517): its first preparation's reads need the owner's card or a grant, and
afterwards the host answers `ALLOW_ONCE` for the write, in its re-preparation
after the card, and since #6043 in a first preparation that a transient hold
stopped and the write runs again, to a read that repeats one the first
preparation had answered `ALLOW_ONCE` (the same operation, tool and
arguments, under the same credential), and after its dispatch, to the read-back of the draft its own
request created or updated, under the credential the draft was written with.
Any other read, one from another call, one under a credential reconnected
since, and one after the call ended still go to the owner. Each answer passes the live checks
a search's does. Each request answered without a card records and emits one
session-only `google_read_answered` item, which names the call that caused
the read (`sourceToolUseId`, #5343) when the runtime named one. The
display-only message-body route raises no card: only the chat's session grant
for reading emails answers Google for it (#5278), and while any label is
hidden the read of its thread for labels needs the chat's grant for reading
threads too. Without a grant that can answer it sends Google no answer and
refuses `approval_denied` (`no_session_grant`), or `not_found` while any label
is hidden, as a missing message does; when the chat's grants cannot be read it
refuses `approval_denied` (`approval`) instead, or `not_found` while any label
is hidden, since it cannot tell whether one would answer (#5542). A grant ended after it is reserved
applies to the next read ([the route](../http-api.md)). A thread or message read's card names its mail
from the subject, sender display name and date that the session's own
successful search and read results returned, which the host records with the
chat's state as it returns them, whichever view the model got; nothing is
fetched to name it, and nothing of it enters a result
([wire](wire.md#google-read-approvals-additive-4207)).

**Audit.** Every call the host decides, returned or refused, records one governance event
`google_call` ([governance events](../http-api.md)) with the call's own opaque
`callId`, the tool, the operation, the view of a returned result, the outcome
and a refusal's code and reason. A returned result withheld after its line was
written, because the turn's model recipient changed while it was being written
(#5573), records that line's correction: a second line with the same `callId`,
outcome `withheld`, `view` null, and the withholding's code and reason.
Additively since #5604, an answer chosen for one of the call's reads that is
withheld after the call's line was written (a pre-read its write factory did
not await, refused at its request once the call moved on, `admission_closed`)
records that line's correction too: a further line with the same `callId`,
`tool`, `operation`, `view`, `outcome`, `code` and `reason`, `corrects`
`approvals`, and the call's `approvals` as they ended. Each line keeps its
`approvals` as they stood when it was written. A reader that presents a
call's final state folds its lines by `callId` and keeps each line as written:
a `withheld` line replaces the call's outcome, `view`, code and reason, and a
`corrects` `approvals` line replaces only its `approvals`, so one written after
a `withheld` line never restores the outcome it repeats. The governance events
route returns every line as written. Lines of
different calls never share a `callId`, so one withheld call is never read as
two calls; a Gmail write's line carries the `callId` its decision receipt names
(#4211). A call the disconnect fence takes while one of its lines is being
written answers `disconnected`, never Google's answer nor a training refusal,
and writes no further line (#5573), a correction of its `approvals` included;
a Gmail write one of whose requests may
have reached Google answers `outcome_unknown/cancelled` instead, and records
its one cancellation line after it unless the disconnect's purge counted it
(#5756, below). Optional `cause` says why a refusal's reason
holds where the reason alone does not: `credential_unclassified` on a
`training_recipient_unknown` refusal whose turn's relay credential has no
billing class (#5573); it stays out of the tool result, whose reason is
unchanged. A model request refused because its chat holds Google results its
recipient may not receive (#5547, step 4) records a `google_call` line too,
though no Google call was made: `tool` `google_retained_history`, `operation`
and `view` null, outcome `refused`, the refusal's code and reason, and `cause`
`retained_google_data`. Optional `approvals` entries carry only `tool`, `answeredBy` (`card`,
`grant`, `search`, `thread`, `write`, `undo` or `none`; `thread`, additively since #6038,
is a thread read's page read its call's own listing answered; `undo`, additively since #4217, is
a precondition read of the owner's undo's own target, or, since #5599, a draft
update's undo's read-back of its own draft, approved by the Undo click
and recorded as sent only once that answer was sent), `choice` (the value sent or null), a
host-owned `reason` (or null) and, additively since #5604 item 67, for a
`card` answer withheld once its card was told, `toolUseId`: the card's own
host id, never a Google id, which `session_resume` replays the card's withheld
mark from ([wire](wire.md#tool-resolution-receipts-additive-957)). A declined approval, for which nothing was
chosen, keeps `none` with why. One rule covers an allowing answer that was
chosen and never left (its request refused at its last check, or failed
before it), whoever chose it, for an approval and for a write's confirmation
alike: additively since #5576 for a turn's approval answers, since #5599 for
an owner's undo's and for a confirmation's Allow once
(`confirmations`, below), its entry carries `withheld: true`, keeps the
`answeredBy` that chose it (`card` for the call's own card, `undo` for the
Undo click), and has `choice` null and `reason` saying why. Additively since
#5604 item 55, that includes a card answer the host accepted and then refused
before its request was built (the turn, its policy, chat or credential moved
while the card waited, a write's own check refused the read, its session
grant could not be written, or the host could not check it): `card` with
`withheld: true` and the refusal's reason, where a line recorded before kept
`none` with that reason. A line recorded
before #5599 keeps such an answer of an undo or of a confirmation as `none`
with that reason; the event's schema
reads both shapes, and no client reads an undo's approvals or any
confirmation. A turn's card-less withheld
answer's `google_read_answered` item
([wire](wire.md#google-read-approvals-additive-4207)) is marked withheld too;
an undo's answers have none. The mark is held in the
host's memory, which replays carry, and written to the item's row; a row
write that fails is reported once and written again (#5604), at each later
replay of the chat that draws the item and on a timer that backs off from one
second to a minute, until it lands. A host restart before then loses the
memory, and the item replays as answered: that residual stays. Once the
disconnect fence took the read's call (#5604), its withheld answer is
recorded so in the call's audit and its item is still marked withheld, but
not sent again: a chat the owner keeps replays it withheld, and the mark
finds no row of a chat the purge emptied or deleted, so it recreates none.
Since #5612, a turn's
allowing answer (`card`, `grant`, `search`, `thread` or `write`) is recorded as it is
sent: its request's last check, after the wait for its token, first checks
again what the answer was decided under (the turn still current and its
owner's, its policy and chat unchanged, a grant still unexpired, and the
Google connection unchanged: the generation the home's connection marker
names, which a reconnect during the wait moves, #5612 item 45), and an
answer that no longer holds, or whose connection cannot be read, is not sent
and is withheld with `reason` `stale_authority`. A denial is sent
unchecked and is never marked. Additively since #6043, a Gmail write's
preparation read declined, or its chosen answer withheld, only because a
transient hold stops the write's turn has `reason` `held`; the write waits
the hold out and asks again, and its engine's own reason for a hold never
appears. Optional `confirmations` entries (#4213), at most
51 (26 before #6003), record Google's confirmations of the call's writes, metadata only: `tool`,
the `choices` Google offered, `answeredBy` (`card` once Allow once was sent
for the call's own card, `undo`, additively since #4217, once it was sent
for the owner's undo's own request, either also for one chosen and withheld as
below, otherwise `none`), `choice` (`ALLOW_ONCE` or
null) and a host-owned
`reason` (or null): why it was declined, the failure that kept an
allowed answer from being sent (`cancelled`, or the credential's reason), or
the transport's own `confirmation_unreadable` (no choices kept) or
`confirmation_repeated`. An Allow once chosen and never sent follows the rule
above for an answer that never left: `card` or `undo` with `withheld: true`
since #5599, `none` with that reason in a line recorded before. A successful search that omits unreadable hits
while labels are hidden also records optional `omitted: { count, causes }`:
one `{ code, reason }` per omitted hit, at most 25, with `count` equal to the
number of causes. Codes and nullable reasons use the event's existing
64-character bounds. This owner-only diagnostic stays outside the tool result
and provider history; it is absent when no labels are hidden or no read failed.
These read diagnostics (`approvals`, `confirmations`, `omitted`) are
content-free: no Google message, question, label or target id enters them. A
Gmail write's line also carries its write metadata as its decision receipt
records it (`record`, `packages/ui-server/src/google/write-engine.ts`, #4211):
`effect`, `decision`, `admission`, `decisionEventId` and `target`, which is
the draft's id for a prepared draft update or send, null for a prepared draft
create or reply, and the operation otherwise (#5604). An owner's undo's line
has the undone write's `callId` as its `target` (#4217). No other Google id,
and no message, question or label, enters this event. It holds no
mail content, is never safety evidence, and a
failure to record it changes no answer. A call the backend runtime or the
toolkit handler refuses for its input never reaches the host and records
none. Neither does a Gmail write the host refuses at availability
(`transport_incompatible/writes_unavailable`: a host without Google write
state, before any state, card or request).

**Activity** (#5125). Activity keeps no Google tool's input or output. The call's `tool_input`
event holds `{ withheld: "google", operation, bytes }`: the catalog operation
its input names, as the `google_call` audit line records it (null when the
input names none), and the serialized input's size in UTF-8 bytes. Its
`tool_output` event, a failed call's included, holds `{ withheld: "google",
bytes }`, the output's size. A failed call's span keeps the fixed reason "The
Google tool returned an error. Activity keeps no Google output." (or the
host's stop, when the host stopped the turn), and a run's rollup, which
outlives span detail, never takes its failure reason from a Google tool span.
The hourly Activity prune deletes a Google tool span and its events once the
span started more than 30 days ago, whatever the detail retention and the
digest floor, up to 1,000 spans a pass (a larger backlog drains over the next
passes); the rest of its run keeps the usual retention. A call counts as a
Google tool call when the name either of its frames carries, in either
backend's form, is in the catalog's `GOOGLE_TOOL_NAMES`
(`isGoogleActivityTool`, `packages/ui-server/src/activity/google-spans.ts`).

In a chat that holds Google data, Activity keeps no free model text either
(#5537). A chat holds Google data once it is marked (#5124's mark, read once
per turn, when the turn's chat is known; a mark that cannot be read counts as
one, and its cause is recorded as the governance event
`google_mark_unreadable` with `read` `activity_turn`), from the moment the host
marks it during a turn (before the mark is written, whether or not a Google
tool frame names the call, as a subagent's own call may not), and from a
turn's own first Google tool call on. Then a subagent's
`transcript_assistant` and `transcript_user` events, its span's
`subagent.description` and `subagent.summary` attributes, and a subagent
call's (Claude's `Agent`, pi's `subagent`) `tool_input` and `tool_output`
events hold `{ withheld: "google", bytes }`, the text's size in UTF-8 bytes;
on the wire those two attributes stay in the span's `attrs` and are absent
from its typed `subagent` field. A failed subagent call's span keeps the fixed
reason "The subagent returned an error. Activity keeps no model text in a chat
that holds Google data." (or the host's stop), so that is all a run's rollup
can take from it. A run whose runtime reported a failure on its terminal
result keeps the fixed reason "The runtime reported an error. Activity keeps
no runtime error text in a chat that holds Google data." on its root span and
in its rollup instead of the runtime's text, and its `auth_failure` event
keeps only its `errorClass`; a reason the host gives itself (a host stop, a
time limit, a budget or a recording failure) is kept as it is. The same holds
where the host keeps the runtime's text outside the run's spans (#5612): a
turn whose backend's start rejects keeps that fixed reason as its lifecycle's
`reason` instead of the rejection's text; a handoff's summary run reads its
source chat's mark as a turn does and keeps that fixed reason in place of the
backend's failure text, which its client is still told; and the last auth
failure `/api/status` reports keeps its `errorClass` without the runtime's
`message`. Whether the chat holds Google data is decided when the text would
be kept, from its state then: its mark, a handoff destination's inherited
marks (its source's on its first turn, and what it inherited while no write
records its link), the host marking it, or a Google call of the turn's own.
An auth failure recorded before the chat held any Google data keeps its
`message`: it cannot quote what the chat did not hold.
Text a turn recorded before its chat's first Google call,
other tools' input and output, and every chat with no Google data are
recorded as before. A roadblock (#1671) never takes text from a
Google tool call's output: a failed Google call is a `tool_error` with the
detail `error`, naming no area and no code its output held. Nor does it take
text from a subagent call whose output Activity withholds: such a failure
still counts, as a `tool_error` with the detail `error`.

Both backends' fixed system brief, the append each interactive session retains
once, gains one line: Gmail goes through these tools, under the backend's
visible names; `curl`, WebFetch and shell commands cannot act as the user on
Google; the `structured` view keeps a session untainted, and `content` is for
reading what was written; a read may wait for the owner's approval; notes take
facts, a summary and short quotes from mail, and a whole mail only when the
owner asks for it and approves its card; a note names its mail with one
closing source line, `GOOGLE_NOTE_SOURCE_LINE`, the only place Gmail ids go
(#5126); and when the tools answer
`unavailable`, `policy_denied` or `approval_denied`, the model reports it and
stops, except a `policy_denied` for `items_per_call`, which asks for a smaller
call, and `brain_busy` alone may be called again, once (#6085). A session retained before a change to this line keeps its earlier
append and roster byte for byte. The nine-tool brief explicitly applies the
note rule to Calendar text as well as mail.

The line states the note rule before the first write (additive, #6034), in
the words its refusals use, so the two cannot drift apart: the guidance every
refusal ends with (`GOOGLE_NOTE_GUIDANCE`, including that a Gmail web link
holds the thread id and so goes only in the source line, and that the source
line's display name, subject and link hold no address); that copying
`GOOGLE_NOTE_RUN_WORDS` (40) words or more needs the owner's note card, which
only a file write tool can raise; that raw message headers and Gmail metadata
(`GOOGLE_NOTE_METADATA`) never enter a note; the rule's reach over the shell
(`GOOGLE_NOTE_SHELL_GUIDANCE`, #6028), which says that a `tail` with `-f`,
`-F` or `--follow` is not read-only (#6077); and that a refusal that says
`GOOGLE_NOTE_NOTHING_WRITTEN` and repeats these rules is final for that input,
so the model changes the input instead of repeating the call. The line is
still fixed text for a session's fixed roster, and a brief without the Gmail
tools holds none of it.

### The note rule (additive, #5126)

Ruling 7 (Nov 30 Q12 and Q15). A note holds the owner's content: facts, a
summary, short quotes and an optional source line. Notes are committed and
pushed, so a long quotation from Gmail or Calendar needs approval for that write
on a card. The rule is the host's (`createGoogleNoteGuard`,
`packages/ui-server/src/google/note-guard.ts`); both backends ask it through
the bridge's `googleNoteRule` before a write they run themselves, and again on
the input that will run whenever a permission answer or a rewrite hook
replaced it; the server application route asks it before anything else.

**What is kept.** Each Gmail result of either view keeps, for its chat, in
`ui.db` (`google_note_prints`): the hash of every thread, message and draft id
it returned, and, for a `content` result, a content mark and, per message
body, the 8-byte hash of every run of `GOOGLE_NOTE_RUN_WORDS` (40)
consecutive normalised words. Calendar content results (#4222) use the
same mark and hashes. Each result contributes at most one body. The host
normalises each string in the delivered `untrusted` fields separately, then
joins the words in result order. A quote can span a title and description.
Structured Calendar results, handles, and details saved only to name a card
contribute no fingerprints. The note record keeps no text.

The host starts coverage before it marks a chat as holding Google data.
It stages the prints before the final audit and release checks. Concurrent
note writes and chat handoffs cannot see a new print until the host releases
the result. If several reads share a print, the first delivery makes it
visible. Each withheld read releases its own share. The print disappears
if all were withheld. A late rollback leaves inherited prints and replacements
after a purge intact.

The host stages pending claims in the database shared by overlapping hosts.
At release the local reader can use the prints immediately. Its worker
confirms delivery for other hosts. A reader that cannot establish delivery
(for example during a restart or while another host settles a result) treats
coverage as incomplete (`delivery_unknown`). It never uses the uncertain
hashes to assert a copy. A handoff at that point inherits a gap in place
of those hashes. The source gap clears when the claims settle.

The record survives a restart. Deleting the chat deletes its record, and
disconnect purges the records of all chats except those the owner keeps.

**A bounded record** (additive, #5612). A chat's record holds at most
1,000 ids and 1,000 bodies across both services (`GOOGLE_NOTE_RECORD_LIMITS`), as many as
the chat's read-item record names Gmail items (`GOOGLE_READ_ITEM_LIMITS`).
A full record evicts nothing: a later result's prints it has no room for are
not kept, and the chat is marked full (`record_full`) in the same
transaction. Each result whose prints found no room holds its own mark
(#5612): when that result is withheld after its commit, its take-back removes
exactly its mark with its rows, so the chat stays full while any result that
found no room is delivered, and is not full once every such result was
withheld. Each print can hold 32 pending claims (`GOOGLE_NOTE_FULL_HOLDERS`).
A read that cannot add another claim follows the same full-record rule.
At most 32 results hold a full mark each. A later one marks the chat full
for good.

**Unknown coverage.** A chat marked as holding Google data whose record is
missing, a record with a damaged row (no, empty or ragged windows, a key of
the wrong shape), a chat that held Google results before the record began
(marked by migration 110), and a chat whose record was full when a result
came (#5612) have unknown coverage, as does a chat with unresolved delivery.
The host logs each cause once and records it for the life of the chat,
except for a pending delivery that settles or a full mark whose overflowing
results were all withheld. There every write that adds
40 or more words raises the card (`check: "unverified"`, with `record:
"full"` whenever the record is full, beside any other cause, else
`"incomplete"`), what the record holds is still checked, and voice, a turn no
owner can see and a shell command refuse as for a copy. Other chats are
unaffected.

**What is checked.** Only in a chat with a content mark or unknown coverage;
any other chat writes exactly as before after one statement of primary-key
lookups. The text checked is every text the write would put into the brain:
the path it names, Claude's `Write` content, `Edit` and `MultiEdit` new text
and `NotebookEdit` source; pi's `write_file` content and `edit_file` new text;
every field a brain write persists, in-worker or on the application route
(`write`, `edit`'s new text, `staged` files, `add`'s title, type, tags and
content, `update`'s summary, status, relevance, tags, deadline, next review
and appended text, and any other field it carries); every string in the input
of a tool a module contributes to the brain's MCP server (additive, #5612),
each under its path in the input, its values as one write and each object key
on its own text (a key neither joins the values beside it nor parts them; the
card shows a key of 40 words or more), whatever the tool declares about
itself, since a module's annotations are hints and never what a guard decides
by ([module tools](../decisions/module-mcp-tools.md)); and either backend's
shell command. A module tool is one Claude names
`mcp__brain__<module>_<tool>`, always, or one the brain's own registry lists
(`brain module list --json`, its `tools`), under whatever prefix a runtime
gives it: bare, or after an MCP client's `mcp__<server>__` (#5612). The
registry only adds names: a runtime keeps serving the tools its MCP server
started with, so a listing that no longer names a module removed since never
makes its tool an ordinary one. The host reads that registry at most once a
turn, only for a call in a chat the rule checks by a tool not yet recognised,
and keeps every name a read listed; a read that has not answered in 5 seconds
is ended, its CLI process stopped, and the call is judged on the names already
recognised. A copy is looked for
across one write's texts in order
(paths, then frontmatter with the title and summary last, then the body), so
a mail split over its fields still counts. Bodies and writes are normalised
alike: JSON escapes and braced unicode escapes (`\u{40}`), every HTML
character reference (named, decimal and hex, closed or not, an unclosed
numeric one before a letter as an HTML reader ends it, doubly encoded) and
tags and percent-encoding are decoded, compatibility forms folded (NFKC),
invisible characters dropped, list syntax (numbered, lettered and roman
markers, nested or bracketed, task boxes) dropped, letters lower-cased, and
everything but letters, marks and digits splits words. A body is kept under
the window version its words were normalised by (`brain-note-window-v2` since
#5612, which added the braced escape and the unclosed numeric reference
before a letter); a chat's body kept under the first version is still read,
and a write is compared with it both as the first version read it and as the
current one does, each word it copies counted once whichever reading matched
it.

1. **Never in a note.** Raw message headers (two or more distinct transport
   or MIME header lines), Gmail's metadata fields (`labelIds`, `historyId`,
   `internalDate`, `attachmentId(s)` and their snake-case spellings) where
   they appear as a field (a `key: value` or `key = value` line, a JSON or
   YAML key; prose that names one is the owner's), a user label id
   (`Label_12`), a Gmail id from the chat's results anywhere but a source
   line, and a line that starts `Source: Gmail` but is not a valid source
   line or is not at the end. The write is refused with the guidance; no card
   is raised and none can allow it.
2. **Copied Google text.** A write that repeats at least 40 consecutive normalised
   words of one result's body raises the note card
   ([wire contract](wire.md#google-note-card-additive-5126)), which shows the
   write, on an interactive turn of the owner's while one of the owner's
   clients is connected; a card whose owner's last client left before it was
   first shown is withdrawn then and refuses as a turn no owner can see does
   (#5612). Write it once lets that exact call run with the
   input the card showed; a later write asks again. Don't write, a card that
   closes unanswered, voice, a turn no owner can see and a shell command
   refuse with the guidance.

**Only writes into the brain** (additive, #6028, maintainer ruling O1; #6062,
maintainer ruling O2; #6055; #6064). The
rule checks copied Google text, so it reaches only a write that may land in the
brain. A shell command of either backend is not checked when a narrow
recognizer reads it as read-only (`readOnlyShell`,
`packages/ui-server/src/google/note-rule.ts`): one or more commands of
`GOOGLE_NOTE_READ_ONLY_COMMANDS` (`grep`, `rg`, `cat`, `head`, `tail`, `ls`,
`wc`, `find`), or the forms the host's RTK rewrite gives them (`rtk grep`,
`rtk rg`, `rtk read`, `rtk ls`, `rtk wc`, `rtk find`), joined only by pipes,
`;`, `&&`, `||` or line breaks, with no `find` action that runs a program or
writes a file, no `rg` preprocessor, no `tail` follow mode, which never ends
(`-f`, `-F` or `--follow`, in any spelling GNU `tail` takes: a prefix of
`--follow` down to `--f`, either letter in a word of bundled single-dash
options, and the old `-5f` and `+5f` forms; #6055), no option of `rtk read`
beyond those its help lists, and no unquoted glob after `find`, `rg` or `tail`
(`rtk grep` is screened as `rg`). It refuses whatever it cannot model, as may
write: a redirection, a variable or `$`-quote, a command substitution, a subshell, group, background
job or comment, any other command or `rtk` subcommand, and a backslash before
a line break anywhere. Any other shell command is checked as before. Claude's
`Write`, `Edit`, `MultiEdit` and `NotebookEdit` are not checked in two cases
(`nativeWriteOutsideBrain`, `packages/ui-backend-claude/src/note-rule-reach.ts`).
Under the turn's sandbox plan, a target in the worker's own `/tmp`, a private
tmpfs the host cannot see into, is decided from its name and the plan: it is
not checked when the name is absolute, below `/tmp`, holds no `..`, and is
neither at, under nor above the brain root, a fixed place the launcher
mounts something other than turn temp at in `/tmp` (`WORKER_TMP_MOUNT_ROOTS`,
`packages/host-runtime/src/server/worker-sandbox.ts`: the runtime's state
directory, whose memory notes the host keeps past the turn and loads into
later chats, a strict worker's writable areas, its data tree, its managed
worktrees and its reference views), nor a runtime path the plan restores
(`readPaths`), which the launcher binds read-only at its own name and at its
real path in the host's view, either of which may sit in `/tmp`, nor a place
below `/tmp` where the live worker's launch mounts something of the host's
(`workerTmpMounts`, `packages/host-runtime/src/server/worker-launcher.ts`,
#6064). That list is read from the launch's own bubblewrap command, so it
holds each runtime path the launcher derives from the worker's command at
both names it binds. With no live worker, or one whose command cannot be read
to its end, every name in `/tmp` is checked. A name outside `/tmp` is
checked: there the worker sees the host's root read-only, nothing is its own,
and a name such as `/proc/self/cwd/…` leads into the brain. A target named
under a directory the host names as shared with the worker is decided by the
host's own view, with a plan or without: it is not checked when it lands
exactly there and outside the brain, with no `..` in its name. The backend
names no shared directory for the workers it launches, and a turn with no
plan has only that case. What is free stays in turn temp: a file the answer
links there is copied into the brain (`.brain/scratch/turns/<turnId>/`) once
the worker exits only after the rule, asked about it as a `Write` of its
bytes to that destination, lets it, with a card where a native write would
raise one (`promotionNoteGate`, `note-rule-reach.ts`). The rule is shown a
file whole, up to 1 MiB (`PROMOTION_NOTE_GATE_MAX_BYTES`), never a part of it
(#6064). A larger file is copied only where the rule refuses no write at
all: a chat with no Google data, or one whose record covers it and holds no
content result, and only as it was before the gate asked: its bytes are
digested first, never shown, and a file whose bytes differ at the copy stays
in turn temp (#6077). A file the turn's promotion read bound leaves no room to
digest is not asked about and stays in turn temp, refused as
`google_note_rule`, whatever the chat holds.
The gate asks this with a fixed write of two raw header lines to the file's
destination, which the rule refuses wherever it checks a write, before any
card; it raises no card and is recorded nowhere as a write. A file the rule
refuses, or one it cannot check, stays in turn temp and is recorded as a
`promotion_refused` governance event with reason `google_note_rule`; the
turn's other files are copied. Two risks are accepted
([decision](../decisions/gmail-note-native-reach.md)): a link the worker makes
in its own `/tmp` that leads into the brain, and a later shell `cp` or `mv` of
such a file into the brain, which the shell check sees only as command text.
Every other native write is checked, including a relative name, one starting
`~` and one that holds NUL or is empty, as are the MCP `edit_file` route,
pi's file tools, brain writes and module tools.

A refusal is the call's denial on a backend's own write, and on the
application route a result `{ ok: false, code: "google_note_rule", message,
changes: [] }`; nothing is written. Its message ends with the guidance
(`GOOGLE_NOTE_GUIDANCE`, from `@schlessera/brain-ui-sdk/tool-contracts`, the
words the system brief states): facts, a summary and quotes under 40 words,
the source line, and that Gmail ids and web links go only there. A shell
command's refusal also carries the rule's reach over the shell
(`GOOGLE_NOTE_SHELL_GUIDANCE`, #6028) before `Nothing was written.`. A record
that cannot be read refuses that write alone.

On Claude's native path the model reads the note rule's own refusal (#6028).
The runtime runs a call's PreToolUse hooks in parallel and keeps the reason of
the last deny it receives, and the backend's first deny of a call marks it
refused at the safety collector, which takes that call's admission view out of
recording. A later stale-admission deny that the backend's fenced PreToolUse
hooks give the same call carries the first such deny's reason
(`createPermissionWiring`, `packages/ui-backend-claude/src/permission-hooks.ts`),
so a sibling hook that finishes after the note rule's refusal no longer
replaces it with the stale-admission text. That first deny is kept per
admission of the call, and only until the last of that admission's PreToolUse
hooks returns (#6055), or the runtime abandons the ones that have not: the SDK
raises a still-running hook's own signal when the runtime cancels it and when
the turn's query ends (#6077). A later call under a reused tool-use id answers
with its own reason, and nothing is kept for a call whose hooks have returned
or been abandoned. Any other deny keeps its own reason, so which reason the
runtime keeps never depends on which hook finished first. Every such deny stays a deny. A `canUseTool` deny is not covered.

**The source line** (`GOOGLE_NOTE_SOURCE_LINE`), on its own line at the end
of the note, one or more:

```text
Source: Gmail, <sender's display name>, <YYYY-MM-DD>, "<subject>", thread <threadId>, message <message id>
```

The thread is required; the display name, the date, the subject and the
message are optional, in this order, and Gmail's web link
(`https://mail.google.com/…`) may follow: a read result's message carries it
as `view_url` when it holds no address (#5612). The display name holds no
address and no double quote, the subject holds no address (#5612), and a web
link that holds an address is left out. An address is judged by the check
that decides `view_url` (`holdsAddress`), in every encoding it reads, and the
web link is held to all of `view_url`'s check (`isGmailWebLink`: Gmail's
origin, URL characters only, so no quote or angle bracket, and well-formed
escapes, #5612), so a link a result carries passes and one it would leave out
is refused.
The rule does not compare a source line's ids with the chat's results.

## Host-owned web tools (additive, 0.45.0, #3685)

The pi backend's ordinary governed and strict interactive sessions list four
host-executed bridge tools: `web_search`, `fetch_content`,
`get_search_content` and `source_check`. Their names and parameters follow the
pinned upstream pi-web-access tools, narrowed to what the host admits. They
are in every interactive session's fixed roster, whether or not the host can
run them. On a host without a web executor, the gate refuses each call before
it runs, with no card. No autonomous roster lists them, restricted or not. The
Claude backend is unchanged and keeps its own `WebSearch` and `WebFetch`.
They are auto-allowed like Claude's: the host binds and bounds every call.

Inputs are strict objects (`WEB_SEARCH_INPUT_SCHEMA`,
`FETCH_CONTENT_INPUT_SCHEMA`, `GET_SEARCH_CONTENT_INPUT_SCHEMA`,
`SOURCE_CHECK_INPUT_SCHEMA`):

| Tool | Fields |
| --- | --- |
| `web_search` | exactly one of `query` or `queries` (at most 4), plus optional `numResults` (1–20), `includeContent`, `recencyFilter` (`day`, `week`, `month`, `year`), `domainFilter` (at most 10), `category` and `provider` |
| `fetch_content` | exactly one of `url` or `urls` (at most 5 absolute `http(s)` URLs), plus optional `mode` (`readable` or `raw`) |
| `get_search_content` | `responseId`, plus optional `query`, `queryIndex`, `url`, `urlIndex`, `offset`, `limit` (at most 30,000 characters), `findText` (one string or at most 10) and `findMode` (`exact`, `case-insensitive`, `fuzzy`) |
| `source_check` | `claim`, plus optional `queries`, `numResults`, `fetchContent`, `recencyFilter`, `domainFilter` and `provider` |

Each text field holds at most 500 characters and each URL at most 2,048, and a
serialized input is at most 16,384 bytes (`WEB_TOOL_LIMITS`). `provider` names
one id from the curated catalog (`WEB_TOOL_PROVIDERS`, the same ten ids as
`WEB_SEARCH_PROVIDERS`) or a list of at most 3, or `auto`. The host
additionally refuses any provider it does not admit, and always refuses `all`.
No field selects an endpoint, proxy, command, local path, credential or
browser profile: `proxy`, `forceClone` and `redirects`, like any other unknown
field, are `invalid_input`. Upstream parameters for deferred workflows and
excluded credential modes are recognised and answered `unsupported` with the
`feature` they name: `workflow` other than `none` on `web_search`, and `mode:
"answer"`, `prompt`, `answerModel`, `timestamp`, `frames`, `model` and `auth`
on `fetch_content`.

The result is one JSON envelope (`WebToolEnvelope`) as the tool output:
`{ ok: true, tool, text, responseId? }`, or `{ ok: false, tool, error: { code,
message, feature? } }` as a tool error. `text` is external content. The codes
(`WEB_TOOL_ERROR_CODES`) are `invalid_input`, `unsupported`,
`provider_not_admitted`, `unavailable`, `unknown_handle`, `replayed_call`,
`busy`, `request_too_large`, `response_too_large`, `cancelled`, `deadline`,
`executor_died`, `failed`, and, since #3687, `policy_denied` and
`budget_exceeded`.

Since #3687 every external recipient a call reaches is admitted for the
calling turn: a provider the call names before anything is dispatched, and
each request the executor sends to a provider's API host while the call runs,
whether a search, an extraction fallback or a nested model call. A
conversation that has shown a provider folder to its model sends no recipient
the provider policy keeps that folder from (`policy_denied`; an exposure the
host cannot judge is refused too), and a blocked budget scope refuses the
request (`budget_exceeded`). Each admitted provider request counts toward the
turn, conversation and day as unknown spend in the budget receipt's
`unknownRuns`, never as zero. Pages the call fetches are checked by the egress
route, not the provider policy.

Since #3688 a Pi turn whose inference the host relays lends that admitted
model to its web calls. OpenAI search then works on the turn's ChatGPT/Codex
login (`openaiSearchProviders`) or on the current model
(`searchRouting.useCurrentModel`), and uses that model and no other: a
request that names another, such as an `openaiSearchModel` override, is
refused before anything is sent. The host resolves and refreshes the
credential on every request; the executor holds only a placeholder. A missing
login, or one the host cannot refresh, fails the call with nothing sent.
These requests go to `openai` as their recipient and are admitted and counted
like any other provider request. A turn without the relay has no Pi login to
search with, as before.

A `responseId` is an opaque handle the host issues. It is scoped to the
calling principal and session and to the executor session that stored the
content, and it ends when that executor ends. An executor's own result id
never reaches the model. A guessed, foreign or expired handle is
`unknown_handle`, with nothing saying which. Principal, session, turn,
tool-call id, worker profile, policy revision and cancellation come from the
authenticated turn and are never inputs. A tool-call id runs once per turn.
Each call taints the session (`web_search` or `web_fetch`) before it runs, and
its result is recorded before the model receives it. A call appends an
ordinary tool result; no earlier message, tool or system text changes.

Since #3686 the host runs these tools on the pinned upstream extension in a
trusted Pi session. One child process serves each principal's session, and
its stored results live and end with it. The brief of a session that lists
the tools names what they do not offer. Those features come from one list,
`WEB_TOOL_UNAVAILABLE_FEATURES`: curator review and automatic summaries,
answer mode, image, video and YouTube analysis, GitHub repository cloning,
the extension's commands and shortcuts, and the excluded browser-cookie and
credential-command modes. `GET /api/web-search` reports the same list as
`unavailable`.

## Hosted policy proposal (additive, #1662)

`propose_policy_change` (Claude: `mcp__brain-ui__propose_policy_change`)
accepts exactly `{ content, rationale }`: complete governance.md, bounded to
1 MiB of UTF-8, and a trimmed nonempty one-line rationale of at most 500
characters. It is available only through an interactive hosted bridge,
including ordinary interactive dictation. It is absent from genuine voice
and autonomous rosters and excluded from bridge auto-allow lists.

The server validates the governance schema before raising a per-use approval
card. Invalid input returns errors and creates no card. The native permission
checkpoint delegates to this validation/write route; the eventual tool handler
reconciles the same tool-use identity rather than executing a second write.
A remembered tool grant cannot authorize a policy change. Speech never grants.

**Breaking input narrowing for 0.45.0 (#3666, maintainer-approved pre-1.0
break):** proposed frontmatter must have closed, standalone `---` delimiter
lines, with optional trailing spaces/tabs. Unclosed blocks, annotated/suffixed
openings such as `---yaml` or `---x`, and parser-recognized closing prefixes
such as `---x`, `---yaml` or `----` are refused before approval or any pending
actionable card. Refusal publishes no file bytes, journal edit or policy-change
event. Migration: submit standalone, closed `---` fences. BOM, LF/CRLF and an
EOF closing fence remain supported; accepted content is published byte for
byte without normalization. The same validation runs again at publication.
This rule applies only to proposed bytes: a valid replacement can repair an
old ambiguous policy, whose review retains the shared parser's boundaries.

A valid card names the exact base hash (null for no file), frontmatter diff,
changed section names, body-change indicator/body diff and quoted agent
rationale. Decline writes nothing. Approve and write revalidates under
`BRAIN_LOCK_KEY` and checks current turn/principal authority, exact bytes and
anchored target topology again at publication. This is a server-owned write;
native and application policy-path restrictions remain unchanged. The
journal records actor `user`, class `policy`, and the server records a
`policy_change` governance event. The next admitted turn reads the new policy;
a running turn keeps its frozen policy.

The result is the same `PolicyChangeReview` the authenticated read-only receipt
route returns. Stale/invalid/refused consumes approval and needs a new proposal.
Unknown completion is reconciled with Check again on the original request;
it never resubmits a write. Duplicate identical requests return that request's
receipt; a changed input cannot borrow its identity or approval.


### Reversible Gmail writes (#4213)

`brain_google_gmail_modify`, and `brain_google_gmail_draft` with `action`
`create`, `reply` or `update`, run over Google's Gmail MCP write tools inside
the #4211 write engine: the account's write lock, the decision, a card where
one is needed, the decision and inverse recorded before Google is called, and
a final admission immediately before each call. Before each pre-read of the
first preparation and of a card's re-preparation, and before each approval
answer that completes one, the host refuses what no pre-read can change
(#5519): a lost turn, owner or policy, posture, a `deny` mode or override
that applies at every class the input still allows (a modify adding `SPAM`
is irreversible before anything is read), a send under an empty `send_to` or
a `max_recipients` of 0, ids already above `items_per_call`, and routing. The
first of these refusals sends Google nothing; one that only becomes true
during a preparation stops its remaining reads. The admission is checked again
at each request, after the transport's own waits, and a draft is bound to the
credential its write request went under (#5563). A write that reads its target
first (a modify, a trash, a send, an update, a reply or a forward) is refused
`recipient_restricted` or `recipient_unproven` whether or not it needs a card,
since its pre-read would send Google that target's id, with a message that
says it stopped before its next request to Google rather than that Google was
sent nothing; a plain draft create reads nothing first, so its card still
gates it. The targets' hidden labels, a send's recipients and a thread's
message count are decided after the pre-reads. Names and inputs are
unchanged on Claude and pi. The write tools' live shapes are NOT-CHECKED until
a disposable account exists; inputs and results follow Google's public
reference.

Since #5756 a write passes the training gate as a read does (step 4 of
**Deciding a call**), for the turn's recipient and the policy's account, once
the checks above that no pre-read can change admit it and before its first
Google request, its pre-reads included: an interactive turn gets the training
warning, and a turn that cannot show it refuses `training_unconfirmed`. The
warning never waits under the account's write lock. The admission is checked
again before each request the write makes, its own included, so a recipient
that changes after a pre-read stops the write before it leaves
(`training_recipient_unknown`, saying its next request to Gmail was not sent),
and after each await on the way to the model, before its line is written and
after: a result it withholds becomes the training refusal, and a refusal that
carries Gmail ids (a stopped modify's or trash's `partial`, an unverified
draft's `draft_id`) keeps its own error and drops them. Since #5604 a refusal
that says what may have happened at Google keeps its own error too:
`outcome_unknown` (a send's says the mail may have gone), and
`recording_unavailable` saying the write may have been made, because its chat
could not be marked or recorded (below), the recipient changing meanwhile
included; it carries nothing to withhold, and the model still needs its
warning. A write whose request may have
reached Google, or whose pre-read returned mail, covers its chat in the note
rule's record and marks it with the policy's account before it answers,
whatever its outcome, refusal included, so disconnect lists the chat; one that
cannot be marked or recorded withholds the Gmail ids it would return
(`recording_unavailable`, saying it may have been made). The Gmail ids a
write's answer returns (its messages, a draft, a sent message and its thread)
enter the note rule's record as a read result's do. A disconnect cancels a
running write as it does a read: its signal ends and a card it waits on is
withdrawn; one cancelled once a request of it may have reached Google answers
`outcome_unknown/cancelled`, never `disconnected`, and is accounted for once,
whichever step the fence takes it at (its requests, its note record or one of
its lines): one content-free `google_call` line, or, once the disconnect's
purge began, the disconnect answer's `unrecordedWrites`, never both
([disconnect](http.md#google-disconnect)). That count is an upper bound
(#5604): a write it counts may later prove that its request never left. Once
the fence takes a write, whatever ended its turn first, the engine adds or
changes nothing more of it in the Google stores the disconnect empties
(#5604): no decision receipt, a refusal included, and no inverse narrowing,
mark or confirmation, a cleanup retry's included. Withdrawing the write's own
prepared inverse, which nothing can need once no request left or Google
refused the write outright, only deletes, so it still runs: a row whose
admission commit lands after the purge is removed all the same. Any other
inverse recorded before the fence stays as it was, for the purge.

- **Allow-list.** The transport calls `update_message_labels`, `create_draft`
  and `update_draft` with strict inputs: plain addresses only, no `htmlBody`,
  no `attachments`, `includeSignature: false` on every `create_draft`, and
  never an empty field on `update_draft`. Every subject and body meets the
  tool input's own text rules whoever composed it (a one-line subject without
  control, bidirectional-control or unpaired surrogate characters; a plain
  body): a reply's subject and a forward's quote come from Google's text, and
  one that breaks them refuses `draft_not_displayable` before any write. A
  live schema the input cannot meet makes only that tool unavailable
  (`transport_incompatible/catalog_mismatch`). A write is never retried.
- **Modify.** The message ids (a thread resolved to its messages, at most 25)
  have their labels pre-read, and one `update_message_labels` call goes per
  message the change applies to. Only INBOX, UNREAD, STARRED and user label
  ids can change (`policy_denied/unsupported_label`); a hidden or missing
  label id, or a target in a thread that carries a hidden label, reads as
  `not_found`. The result's `message_ids` are the messages that changed, and
  the inverse is the opposite delta on exactly those. A message that already
  holds the change gets no call; a modify where none changes makes no request
  and still passes the live checks once. Under `limits.reversible_per_turn`,
  each card-less call charges its one message when it is dispatched: a
  message that needs no call charges nothing, and a modify's own earlier
  calls never count against its later ones, which re-check every live guard.
  A failed call stops the rest: the tool error adds `partial: { changed_message_ids,
  unchanged_message_ids, unknown_message_ids }`, where `unknown_message_ids`
  holds the failed call's message when that call may have run (the error is
  then `outcome_unknown`; otherwise it is the failed call's own, and that
  message is unchanged), and the inverse keeps only the changed messages:
  confirmed, or `unknown` when that message is in `unknown_message_ids`
  (#5577). When that narrowing cannot be stored, the inverse is kept
  `unknown` with exactly those changed messages and that `unknown_message_ids`
  (#5604): a message never sent is never listed unknown, and the undo of
  every message Google confirmed stays on record.
  Each message a call changed is recorded before the next call goes (#5520).
  If the host dies during a modify, its next start, before writes are ready
  and before expired inverses are pruned, makes that inverse `unknown`,
  limited to the messages recorded as changed, with every other message it
  was to change in `unknown_message_ids`, even when none was recorded (its
  first call may have run), and runs nothing again; the host log gets one
  line with the number it settled. If the record itself
  fails, the modify stops before its next call with
  `unavailable/state_unavailable` and the same `partial`. Once a message has
  changed, a refusal says no further changes were made (#5563).
- **The per-call limit, stated and named (#6029).** A modify or a trash
  covers at most 25 messages (`GMAIL_LIMITS.idsPerCall`), a thread counting
  every message in it, and at most the policy's `limits.items_per_call`. Both
  tools' descriptions say so before any call, built from the catalog's
  constant, with the way through for a thread over the limit by itself, which
  cannot be split as a thread (#6085): `At most 25 messages per call; a thread
  counts as all its messages (message_count in search results). A longer
  thread: its message ids from a read, only those the change applies
  to.` Their refusal line, unlike the draft's and the send's, splits on this
  refusal instead of stopping: `On an unavailable or policy_denied error, tell
  the user and stop, except items_per_call: split the call; only brain_busy may
  be called again, once.` More than 25 `message_ids`
  or `thread_ids` are refused earlier by the input schema, as
  `invalid_input/schema`. Past that, either limit refuses
  `policy_denied/items_per_call`, and the error adds `count`, the messages
  counted, and `limit`, the limit met, both whole numbers
  (`gmailItemsPerCallError`, `packages/common/src/google/decision.ts`). The
  catalog's limit, met by two threads of 13 messages, says `This modify covers
  26 messages in its threads; at most 25 per call. Split it. Nothing was
  changed.`; the policy's says `This trash covers 3 messages; the policy's
  google.limits.items_per_call allows at most 2 per call. Split it. Nothing
  was changed.`, or `allows none.` with no split under a limit of 0. When the
  thread target the count stopped at is over the limit by itself, the message
  names its message ids instead of a split, with the same `count`, `limit`
  and reason, whether or not the count is a floor (#6085): one thread of 26
  messages says `This modify covers 26 messages in its threads; at most 25 per
  call. One thread holds 26 messages; act on its messages by id from
  a read, only those the change applies to. Nothing was changed.` A call
  over the limit only because of several targets, none over it alone, keeps
  `Split it.` A thread target is counted as it is read: the
  lower of the two limits refuses at the first thread that passes it, before
  the rest or any message are read, and names that limit, in the policy's
  words when the policy's is the lower (#6053, `prepareGmailModify` and
  `prepareGmailTrash`, `packages/common/src/google/mcp/writes.ts`). Under an
  `items_per_call` of 10, threads of 12 and 18 messages first refuse as `This
  modify covers at least 12 messages in its threads; the policy's
  google.limits.items_per_call allows at most 10 per call. One thread holds 12
  messages; act on its messages by id from a read, only those the change
  applies to. Nothing was changed.`, never naming 25. Before the pre-reads the
  policy's limit counts each thread as one message. Such a count is the fewest
  messages the call covers, which the message gives as `at least 12 messages`.
  The host's refusal envelope keeps an error's `count` and `limit` when they
  are whole numbers (`refusal`, `packages/ui-server/src/google/host.ts`).
- **Inverse lifetime and settlement (#5577).** No write is stored as
  resolved while its outcome is not. Host start, before writes are ready and
  before it prunes, settles as `unknown` every write a stopped host left: a
  modify as above, a draft save keeping the identity, provenance and snapshot
  it recorded, never a draft id Google's lost answer may have held. A write
  whose record is unreadable is settled `unknown` with its record kept
  exactly as stored, and the host log names its id once; it stops no other
  write's settlement and never keeps writes from becoming ready (#5592). No
  settlement or unknown marking replaces or edits a record that does not read
  one way (it is not a JSON object, or names a key twice), the inverse a
  stopped modify earned included: its confirmation or narrowing fails, and an
  unknown marking changes only its state, its record kept exactly as stored
  (#5599). A
  write Google confirmed whose inverse the host could not confirm reads the
  inverse back: one already confirmed with this write's own result (the
  confirmation committed, its reply was lost) answers the write's success
  (#5592). A draft's record matches only with this write's draft id and
  fingerprint, and a modify's only with no draft result; a confirmed record
  that keeps another reads as unknown, never as this write's (#5604).
  Otherwise it answers `unavailable/recording_unavailable` (Gmail made the
  change, its undo record could not be kept), not `outcome_unknown`, with a
  draft's `draft_id`. A record still prepared is kept `unknown` with every
  message Google confirmed the modify changed, the last one included when
  its own record failed too (#5592), or the draft's id as
  `result: { id, verified: false }`, and so is a draft's record confirmed
  with another result, so its undo is never offered under a fingerprint this
  write did not leave (#5604). When the read-back itself fails after a
  confirmation that did commit, a modify's record is marked `unknown` and
  keeps the undo it was confirmed with, and a draft's stays confirmed with
  its fingerprint, since that mark keeps a draft record confirmed with this
  write's own result (#5604). An inverse
  expires seven days after its write, and host start and, since #5128, every
  hour of a running host prune expired ones, each with its snapshot,
  except an `unknown` one (a modify whose outcome is unknown or that stopped
  at a call that may have run, an unverified or unrecorded draft, a write a
  stopped host left): it is kept as the record of what may have changed,
  until its chat is deleted or disconnect purges the account's Google data
  (#5124, #5128). The hourly prune also keeps, with its snapshot, the row of
  a write or an undo still in flight (`prepared`, `undoing`) until that write
  or undo settles it. Past its expiry no inverse executes, whatever its state;
  undo refuses it (#4217).
- **Create and reply.** Both call `create_draft`, and the card's `message`
  is exactly what the host composes and sends. A reply sends
  `replyToMessageId`, with To, Cc and the `Re:` subject composed from the
  message (the account left out; `reply_all` adds its To and Cc), and Google
  appends a quote of the original to the stored draft in a format of its own,
  which brain-kit does not predict. Its card adds, apart from `message`,
  `quoted_original: { appended_by: "google", message_id, body_text }`: the
  original's text as read, line breaks as `\n`, labelled as what Google quotes.
  A create with `quote_message_id` quotes the original in the body the host
  sends (a blank line, then each line after `> `). The body the host composes,
  a forward's quote included, counts at most 32,768 Unicode code points
  (`draft_not_displayable/composed_body_too_large`); Google's quote of a
  reply's original is not host-composed and does not count. A blank body
  refuses (`invalid_input/draft_body_blank`); a reply with no recipient once
  the account is left out refuses `invalid_input/reply_no_recipient`. A
  create or reply stays reversible though the inverse it records, deleting
  that draft (`prepareCreate`, `packages/common/src/google/mcp/writes.ts`),
  cannot run until Google's server has a draft-delete tool (undo refuses and
  says why, #4217): it calls `create_draft` and sends no mail, and the draft
  can be deleted in Gmail. Without a card it runs only on standing admission
  (`decideGoogleCall`, `packages/common/src/google/decision.ts`): in a session
  that has read no untrusted content, policy `allow` (`modes.reversible` or
  the `gmail.draft.save` override) or a remembered approval for `drafts`; in
  one that has, only a session allowance for `drafts` granted on an earlier
  card.
- **Update.** `update_draft` takes only the fields given. It keeps a field it
  is sent empty and drops attachments it is not sent, so an update refuses
  before any card or write when it would clear a non-empty To, Cc, Bcc,
  subject or body (`invalid_input/update_would_clear`), changes nothing
  (`invalid_input/update_no_change`), or targets a draft with an HTML part
  (`draft_not_displayable/update_draft_has_html`) or attachments
  (`draft_not_displayable/update_draft_has_attachments`). It escalates to
  irreversible unless this chat's records show brain-kit created the draft
  and its fingerprint equals the last post-write fingerprint recorded, and it
  keeps the draft it overwrites as the undo snapshot. Undo restores through
  `update_draft` too, so an update cannot be undone when it fills a field the
  draft holds empty (To, Cc, Bcc, the subject or the body), which
  `update_draft` cannot empty again (`undo_would_clear`), or when the draft
  holds a field `update_draft`'s input would refuse, so the snapshot could not
  be sent back (`snapshot_not_restorable`: text outside the input's rules, a
  body over 32,768 code points such as a long reply with Google's quote, or
  more recipients than a field takes). Every field the snapshot holds is
  checked, not only those the update changes, and the first reason names its
  fields when both apply. Such an update escalates to irreversible whatever its
  provenance, its card payload and result add `undo_unavailable: { reason,
  fields }`, and its inverse keeps that marker with no snapshot, so it never
  executes.
- **After a draft write** the host reads back the draft Google answered with.
  A reply's stored body must start with the composed body; any other draft
  must hold it exactly (line breaks compared as `\n`; a whole body ignores
  trailing ones), with the
  card's recipients and subject. The result's `fingerprint` covers whatever
  Google stored, its quote included. A read-back that fails or differs
  answers `outcome_unknown/write_unconfirmed` and adds `draft_id`, the draft
  Google answered with: its inverse is kept `unknown` with that id as an
  unverified target (`result: { id, verified: false }`), never executable, and
  a later update of the draft escalates. A `create_draft` or `update_draft`
  Google refuses outright cannot have run (#5604): a 403
  (`forbidden/http_403`) or a 401 (`unavailable`, with the credential's
  reason, as the transport classes them) answers that refusal and withdraws
  the write's inverse, so a refused update leaves the draft's last confirmed
  fingerprint standing and the same update, tried again, is classed as it
  was before. Every other failure after the request left (a timeout, a lost
  connection, a 5xx, a cancellation, anything else) keeps the inverse
  `unknown`.
- **Google's confirmation** (#4211 scope 6). When Google answers a write with
  an `approval_choice` form, the host answers `ALLOW_ONCE` only for a call
  whose own card the owner approved unedited, re-checked immediately before
  the answer goes. It declines every other call, a card-less admission
  included, with nothing more sent, and the call answers
  `approval_denied/confirmation_not_shown`. A form the host cannot read
  answers `approval_denied/confirmation_unreadable`; one asked again after
  Allow once is never answered, and the call answers
  `outcome_unknown/confirmation_repeated`. Google executes nothing until it
  is answered, so when the allowed answer fails before it is sent (the turn is
  cancelled, or the credential fails while the answer waits for its token)
  the write did not run: a single-call write answers that failure (a
  cancellation as below) and withdraws its inverse, and a modify stops there
  with that message unchanged, keeping only the inverses already earned. A failure after the
  answer left is `outcome_unknown` when the write may have run (a timeout, a
  lost connection, a 408 or 5xx status, a cancellation); a definite refusal
  from Google, such as `forbidden/http_403`, keeps its own code, and a modify
  lists that message unchanged. Google's dialog text never reaches the
  model; the call's `google_call` audit keeps each request and its answer as
  metadata (`confirmations`), recording Allow once as sent only once it was
  sent, and one chosen and never sent as withheld.
- **A turn that ends before a request leaves** (#5521). When the turn ends
  while a write request waits to leave (for the catalog, the account's write
  slot or its token, a confirmation's answer included), the transport's own
  cancellation is not Google's failure: the call answers the host's
  `policy_denied/cancelled` (the turn ended before dispatch), as when its own
  live check stops a request (`unsentCancellation`,
  `packages/ui-server/src/google/write-engine.ts`). Nothing reached Google: a
  single-call write withdraws its inverse, and a modify or trash whose
  earlier call changed a message lists that message changed, and the message
  whose request was cancelled, with every one after it, unchanged, and says
  no further changes were made. A cancellation once a request may have left
  stays `outcome_unknown/cancelled`.
- **A hold is not the turn's end** (#6027). A journal observation, a scope
  pause or a sibling's evidence write still pending stops a turn's host
  effects for a while without ending the turn. From a write's first check
  until its decision commits, the engine waits such a hold out as other host
  effects do (`retryHeld`, `packages/ui-server/src/brain/authority-hold.ts`):
  one bound from the first hold it meets (`AUTHORITY_HOLD_WAIT_MS`), rechecked,
  and never under the account's write lock, which it takes again before it
  runs everything since that lock again, its preparation's reads included.
  The card's own safety still decides: a change to it while waiting refuses
  `policy_denied/safety_changed`, so a sibling's evidence write that commits
  meanwhile needs a fresh card. Only a turn that really ended answers
  `policy_denied/cancelled`. A turn whose principal lost its sign-in or
  authority answers `policy_denied/authority_lost`, saying not to call again
  until the owner signs in again (`authorityLost`,
  `packages/ui-server/src/google/write-engine.ts`). A hold that outlasts the
  bound, or that is met where the call cannot wait (once the decision
  committed, outside a request's last check), answers
  `unavailable/brain_busy`, saying the call may be made again once
  (`brainBusy`, `packages/ui-server/src/google/write-engine.ts`); a modify or
  trash it stops after a changed message lists that message and says no
  further changes were made. The four write tools' descriptions say that only
  `brain_busy` may be called again, once. The same holds where Google asks to
  approve one of the preparation's reads: a read the approval declines because
  the turn is not current stops its preparation for the engine's reading of
  why (`liveness`, `packages/ui-server/src/google/read-approvals.ts`), so a
  hold is waited out and the read asked again, and an ended turn or lost
  authority answers `policy_denied/cancelled` or `policy_denied/authority_lost`,
  never the read's denial.
- **A hold met later, and what the refusals say** (#6043). After a wait the
  call takes the account's write lock again only within what remains of the
  bound: another call that holds the lock never keeps it waiting past the
  bound, past the bound it answers `unavailable/brain_busy` without taking
  the lock, and a lock granted only once the bound passed is let go at once,
  so it never lets the write run (`relockBy`,
  `packages/ui-server/src/google/write-engine.ts`). Its turn is then read
  again, so authority lost while it waited answers
  `policy_denied/authority_lost` and a turn that ended
  `policy_denied/cancelled`, never `brain_busy`. A hold met at a request's
  last synchronous check (each per-message call of a modify or trash, and a
  draft save's or send's one request) is waited out there, under the
  account's write lock, since the recorded inverse stands for what the
  lock-held reads saw, and within the same bound; the request is then checked
  and made again, and nothing is sent while held (`held`,
  `packages/ui-server/src/google/write-engine.ts`). The training gate reads
  the turn as the write does (`GoogleTrainingLive`,
  `packages/ui-server/src/google/training.ts`) wherever it asks whether the
  owner still holds the turn, after a warning that closed unanswered or was
  withdrawn included: an ended turn or lost authority answers the write's own
  refusal, and `training_unconfirmed` is never given for a hold, nor for a
  warning that closed or was withdrawn because the turn ended or lost its
  authority. A hold met before the
  owner answered (before the warning, or one that closed or was withdrawn
  while held) is waited out with the account's write lock released and the
  warning asked again; those waits share one bound, from the first of them.
  A hold met as the gate admits after the owner's consent, or as the owner's
  answer to the write's own card arrives, starts the bound before the
  account's write lock is taken again, so a wait for that lock counts against
  it too: the call answers `unavailable/brain_busy` at the bound, never
  later. Every cause the engine
  refuses for that a read approval meets in a preparation (an ended turn,
  lost authority, input recording unavailable, a policy change, a principal
  that is not the owner) refuses the write with the engine's own code and
  reason, such as `unavailable/recording_unavailable`, never Google's
  `approval_denied/approval`. A first preparation a hold stopped runs again
  without asking the owner again: a read the owner already answered Allow
  once within the call is answered by the write (`write`). A write card the
  host withdrew because the chat's safety changed before the owner answered
  refuses `policy_denied/withdrawn`: "This chat's safety changed before the
  owner answered this change's card, so the card was withdrawn; nothing was
  changed." (`withdrawn`, `packages/ui-server/src/google/write-engine.ts`),
  never `approval_declined/declined`; one withdrawn because the turn ended or
  lost its authority answers `cancelled` or `authority_lost`. A modify or
  trash that any refusal stops after a changed message says no further
  changes were made, with `partial` as above: a turn that ends at a later
  call's final admission answers `policy_denied/cancelled`, "The turn ended
  before dispatch; no further changes were made. Call again in a current
  turn."
- **Holds waited out under the account's write lock** (#6061). A modify
  whose messages already hold the change makes no request; a hold met at its
  one live check is waited out there, under the account's write lock and
  within the same bound, and the check runs again once it clears (`held`,
  `packages/ui-server/src/google/write-engine.ts`). Within that bound, a
  call's waits under the account's write lock, at a request's last check or
  at that one check, end 20 seconds after its first such wait
  (`GOOGLE_HELD_UNDER_LOCK_MS`), below the 30 seconds the owner's Undo waits
  for that lock (`GOOGLE_UNDO_LOCK_WAIT_MS`). This bounds the call's hold
  waits only, not how long the call holds the lock: an Undo that queued while
  the write was already working, or behind other writes, can still answer
  `unavailable/account_busy`. Past either bound
  the call answers `unavailable/brain_busy`. A wait for the account's write
  lock that meets no hold has no bound of its own: the turn's signal ends it,
  answering `policy_denied/cancelled`, and the host's hard turn timeout
  aborts that signal (`armTurnTimeout`,
  `packages/ui-server/src/ws/session-run/admission.ts`). A bounded wait for
  that lock, a write's after a hold or an Undo's, is never granted once its
  bound passed, even when its timer has not run yet (`createKeyedLock`,
  `packages/ui-sdk/src/server/keyed-lock.ts`).
- **A hold met at Google's confirmation** (#6074). Where Google asks to
  confirm a write request that left, a hold met as Google asks, or at the
  allowed answer's last check, is waited out there, under the account's write
  lock and within the same bounds as at a request's last check (`held`): the
  Allow once stays decided, and the same answer, with Google's same request
  state, is checked again and sent once the hold clears (`McpWriteHooks`,
  `packages/common/src/google/mcp/client.ts`). The write's own request is
  never sent again, a send's digest stays reserved through the wait, and
  nothing is sent while held. The bounds start where the hold is first met, as
  Google asks or at the answer's last check, and the answer leaves only before
  they end, its token wait included: one whose last check runs past them is
  never sent, even when the hold cleared meanwhile, and the wait gets no fresh
  budget (#6110). Past either bound the answer is never sent: the
  call answers `unavailable/brain_busy` (a modify or trash after a changed
  message says no further changes were made), a send releases its
  reservation, since Google ran nothing, and the call's audit records that
  confirmation `answeredBy: "card"`, `choice: null`, `reason: "brain_busy"`,
  `withheld: true`.
- **One request per admitted write** (#4657). Each write request the engine
  admits leaves once (a modify or trash makes one per message); when Google
  asks to confirm it, one answer follows. The transport never sends a write
  request again, whatever follows it: a timeout, a lost connection or
  response, a body that ends without a result, or any status. A 401 or 403
  ends the call: a rejected token goes to the credential once, and nothing is
  sent again.
- **Sequencing guards.** Host reasons refuse a misused write admission, with
  nothing sent: `policy_denied/already_dispatched` (an admission asked for
  more often than the call's decision allows: a send once, a modify or trash
  once per message it changes;
  `already_dispatched`, `packages/ui-server/src/google/write-engine.ts`),
  `policy_denied/missing_admission` (a prepared write that ended without
  passing its final admission, or a confirmation of a call that sent nothing;
  `missing_admission`, `packages/ui-server/src/google/write-engine.ts`),
  `policy_denied/check_not_admitted` (the live checks of a write
  that needs no call, asked for by a write prepared with calls, asked twice,
  or after the call ended), `policy_denied/missing_confirmation` (an answer to
  Google's confirmation, with no confirmation this call allowed waiting for
  it) and `policy_denied/admission_closed` (an admission asked for after the
  call ended; `brain google` answers a misused admission or live check with
  it, and declines every confirmation with
  `approval_denied/confirmation_not_shown`). A correct call never reaches any
  of them. A prepared change the card
  schema cannot represent refuses `draft_not_displayable/card_schema` before
  any card, and a host built without a Google transport for writes refuses
  `unavailable/transport_unavailable`.

### Irreversible Gmail writes (#4214)

`brain_google_gmail_send` and `brain_google_gmail_trash` run over Google's
Gmail MCP write tools `send_message` and `trash_message` inside the #4211
write engine. A send is irreversible: it always needs the owner's exact,
unedited card. A trash is reversible when its undo can restore every label its
messages held, and irreversible otherwise (#6003, below). Neither card offers a
standing choice, and `brain google` refuses both at the decision
(`policy_denied/standalone_irreversible`) before any credential, ledger or
request. Names and inputs are unchanged on Claude and
pi. The live shapes of both tools are NOT-CHECKED until a disposable account
exists; inputs and results follow Google's public reference.

- **Send binds explicit fields.** The host reads the draft
  (`gmail.draft.get`), its message (for the attachments the draft read does
  not name) and, when it has one, its thread. From the draft's fields it
  derives the `send_message` input: `to`, `cc`, `bcc`, `subject`, `body` (line
  breaks as `\n`) and, when the draft's thread holds any message but the
  draft's own, that thread as `replyThreadId`. It always sends
  `includeSignature: false`, and never a `draftId` (which sends whatever the
  draft holds at send time) or a `replyToMessageId`. The card shows exactly
  that input, From as the connected account, and its `digest` is the SHA-256
  of that input as sorted-key JSON (`bytes` is its UTF-8 size). Whether Google
  honours the signature flag is NOT-CHECKED.
- **Refused before any card** (`draft_not_displayable`, with a reason each):
  an HTML part (`send_draft_has_html`), attachments
  (`send_draft_has_attachments`), a body over 32,768 Unicode code points
  (`send_body_too_large`), a body the input cannot carry as shown
  (`send_body_not_plain`), a header that cannot be read or sent as read (a
  recipient that does not parse, a subject that is not one plain line, no
  sender: `send_header_unreadable`), an address that is not plain, a display
  name included (`send_address_not_plain`), a draft with no To
  (`send_draft_no_to`), a sender other than the connected account
  (`send_from_not_account`), and a draft whose message cannot be read
  (`send_draft_unreadable`). A draft's Reply-To cannot be refused: no MCP read
  returns it (NOT-CHECKED), and `send_message` has no Reply-To field, so none
  is ever sent. Every recipient, as read from the draft's fields, goes to the
  decision, which checks it against `gmail.send_to` and `max_recipients`
  (`policy_denied/recipient_not_allowed`, `too_many_recipients`); a display
  name grants nothing. A hidden-label draft or thread reads as `not_found`.
- **The digest ledger.** Before any card, a digest already recorded refuses
  `already_sent/digest_recorded`, and one whose send may have gone refuses
  `outcome_unknown/digest_pending`; a missing or unreadable ledger refuses
  `unavailable/digest_store_unavailable`. The send reserves its digest
  synchronously at its final admission, immediately before the request that
  may send it; a reservation another send holds refuses there, with nothing
  sent. An approved card makes one `send_message` request, and when Google
  asks to confirm it, one answer to it; a failure before the reservation (a
  token refresh that fails, the turn ending) reserves nothing. Once Google
  answers that it sent, the digest is recorded as sent
  (`outcome_unknown/digest_confirmation_failed` when it cannot be, which still
  never sends it again; a record that committed before the ledger failed to
  close stands, and the failure goes to the host log, #5604). When the
  transport proves Google ran nothing (the request never left, or Google
  asked to confirm and the host declined or its answer never left), the
  reservation is released with the cause
  `mcp/not_dispatched`, the only cause that releases one, and the call
  answers that failure (a cancellation as `policy_denied/cancelled`); if the
  release cannot be recorded, the call answers
  `outcome_unknown/digest_failure_recording_failed`: the draft was not sent, but
  the digest stays pending, so that input is never sent. Anything else may have
  reached Google: the digest stays pending with the cause
  `outcome_unknown/<reason>`, the call answers `outcome_unknown` with that
  reason, saying the send may have gone, and it is never retried (#4657). This holds
  for a definite refusal from Google too, such as `forbidden/http_403`: unlike
  a reversible write, which keeps that code, a send answers
  `outcome_unknown`, because only the transport's proof releases a digest.
- **The draft stays.** Google's server has no draft-delete tool, so a sent
  draft stays in Drafts; the recorded digest refuses to send it again
  unchanged, from it or from any draft with the same fields. The result is
  `{ draft_id, message_id, thread_id }` and claims no cleanup.
- **The send lock** is held from the send card until the send settles (Google
  answers, the request times out, or it is refused), not only while the card is open (#5604). A send whose own lock
  expired or was taken by another host's start before its request leaves
  refuses `unavailable/card_lock_expired`, even when another card has taken
  the draft since: the send reads its own lock, not any lock on the draft. A draft save of that
  draft refuses `draft_locked/draft_locked`, whether it starts while the card
  is open, its own card is answered after the lock was taken, or a send card
  on this host or another host on the same UI database takes the lock before
  the save's request leaves: the lock is read again immediately before each
  request (#5604). The save's last read reserves the draft in the same
  transaction until its request settles, so a send card on any host sharing
  the UI database that would take the lock meanwhile refuses
  `draft_locked/draft_locked` instead; a reservation that cannot be written
  refuses the save `unavailable/state_unavailable` before anything is sent
  (#5604). A second send of it refuses the same way, and so does the
  owner's undo of a draft update
  ([the HTTP contract](http.md#gmail-undo-additive-4217)). `brain google`
  cannot see the lock or a reservation and is not held off by either. After the card, the host reads the draft
  again under the account's write lock; any change to what the card showed
  or to the facts its decision used (the input, the recipients, the labels)
  refuses `policy_denied/prepared_changed`, and a draft that became
  unsendable refuses as before any card. A change that alters neither, such
  as a draft alone in its thread moving to another thread of its own, sends
  exactly what was shown.
- **Trash** takes the message ids (a thread resolved to its messages, at most
  25 and at most `limits.items_per_call`, refused over either as a modify is,
  [#6029](#reversible-gmail-writes-4213)), pre-reads each like a modify, with
  the same hidden-label and hidden-thread refusals, and makes one
  `trash_message` call per message. A target that is a draft's message, by
  id or in a thread, refuses `policy_denied/draft_message` before any call,
  after the hidden-label checks: whether trashing it deletes the draft is
  unproven, and draft deletion left the catalog. A failed call stops the rest: the refusal
  adds `partial: { changed_message_ids, unchanged_message_ids,
  unknown_message_ids }`, with the failed call's message unknown and the error
  `outcome_unknown` when that call may have run; once a message has moved, a refusal says no further changes were made.
- **A trash's class** (#6003, `trashEscalation`,
  `packages/common/src/google/classify.ts`) comes from that pre-read. It is
  `reversible` when every target was read and every label it held is one
  `update_message_labels` can add back or `SENT`, which an untrash keeps, at
  most as many as one call adds. A message in Spam, an unrecognised system
  label or a missing read makes the whole call `irreversible`, with its card
  and no inverse. So does a trash by `thread_ids` where a message's own read
  names no thread or one not asked for, or a thread no message names. The same
  class decides the card, the inverse and whether each move is recorded
  (`prepareGmailTrash`): an approved irreversible trash still moves every
  message. Being reversible makes undo possible and authorizes nothing:
  `modes.irreversible` governs a trash of either class (`mode_class`,
  `packages/common/src/google/catalog.ts`), never `modes.reversible`, and an
  `ask` or `deny` override replaces it for either, so every policy accepted
  before #6003 asks or denies as it did. `operations["gmail.trash"]: allow`,
  accepted since #6003, is the only way to skip the card: it holds for a
  reversible trash, in a session that has read no untrusted content and within
  `limits`; an irreversible one uses `modes.irreversible`, its card or its
  denial. A trash is never
  remembered or allowed for a session. A reversible one records each message's labels as its
  inverse before the first `trash_message`, and each moved message before the
  next call, under the modify inverse's expiry and unknown-outcome rules. The
  owner's undo is in [the HTTP component](http.md#gmail-undo-additive-4217).
- **The tool description** says the host's policy decides each call. A session
  opened before #6003 keeps the description it opened with, that the owner
  approves each call, though the policy decides for it too.
- **Google's confirmation** of a send or a trash is answered as for the
  reversible writes ([#4213](#reversible-gmail-writes-4213)): Allow once only
  for the call's own approved, unedited card, after the final live check.

See [the wire behavior and refusal reasons](wire.md#irreversible-gmail-writes-4214).
