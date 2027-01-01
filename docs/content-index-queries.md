# Content-index query results

`@schlessera/brain/queries` provides eleven synchronous operations over a brain's
existing disposable `brain.db`. Bun resolves TypeScript source; ordinary `types`
and `default` conditions resolve the same build's declarations and JavaScript.
The entry does not initialize config, modules, providers, vectors, agents or the
CLI. It is a concrete core implementation, with no SQL/handle/provider escape.
See the [integration contract](integration-contract/package-api.md#content-index-query-api)
and [SQL retirement decision](decisions/index-sql-retirement.md).

```ts
import { readGraphNeighborhood } from "@schlessera/brain/queries";
const result = readGraphNeighborhood({
  brainPath: "/path/to/odysseus-brain", center: "notes/ithaca.md",
});
if (result.ok) console.log(result.value.nodes);
else console.log(result.error.code);
```

A caller supplies its trusted brain root explicitly, absolute or relative to its
own working directory. HTTP/tool adapters still own authentication and root
selection. Document keys are root-relative slash paths: `./notes/ithaca.md` is
normalized; empty, absolute, drive-prefixed, backslash, empty-segment, control
character and `..` paths are invalid. The API reads indexed keys, not source files;
a missing indexed path is `not_found` except Storage reference inspection, which returns an empty observed link list. IDs identify nodes in this index/result,
not across rebuilding; retain document paths as durable keys.

A module hygiene check receives the existing nine non-Storage operations already bound to its
brain as `ctx.queries` (type `ContentIndexQueries`, exported from this entry),
taking these options without `brainPath`. See
[modules.md](modules.md#hygiene-checks-read-the-index-through-ctxqueries).

## Operations

| Operation | Options beyond required `brainPath` | Result and defaults |
| --- | --- | --- |
| `readGraphMeta` | None | `GraphMeta`; available, uncomputed or pre-graph schema state, counts, provenance, communities and root. |
| `readGraphClusters` | `community?: number`, `includeIsolates?: boolean` | `Subgraph`; all communities, isolates excluded by default. |
| `readGraphNeighborhood` | Required `center: string`; `depth?: number`, `direction?: Direction` | `Subgraph`; depth 1, both directions; depth clamped 1..3, at most 1,500 nodes. Raw links work before graph computation. |
| `readGraphDiscovery` | `root?: string`, `direction?: "out" \| "both"`, `maxDepth?: number` | `Subgraph`; default precomputed root, out direction, depth 8 clamped 1..8. |
| `readGraphMaintenance` | `staleDays?: number`, `now?: string` | `Maintenance`; stale age 180 days clamped 1..3650; optional real UTC ISO instant (`YYYY-MM-DDTHH:mm:ss[.sss]Z`) makes the date-prefix cutoff deterministic, otherwise current time. |
| `readLinkWalk` | Required `path: string`; `depth?: number`, `direction?: "outgoing" \| "incoming" \| "both"` | `LinkWalk`; depth 1, both directions; depth clamped 1..4. Unresolved raw link text, cycle/deduplication and touched-node behavior match `brain_graph`. |
| `readStorageReferences` | Required `path: string` | Up to 200 distinct incoming resolved-link sources, ordered by path, with each source’s `indexedAt`; `truncated` reports more. No source bytes are read. The index file is opened read-only with SQLite NOFOLLOW. An empty list does not prove no references; current source changes, unresolved/unindexed links and external consumers remain unchecked. |
| `readVoiceVocabulary` | Required positive integer `limit: number` | `VoiceVocabulary`; at most that many ranked terms; extractor version 2, matching current tag/title/path/link/content scoring and stoplists. No pronunciation file or cache access. |
| `listIndexDocuments` | `type?: string`, `tag?: string`, `status?: string`, `relevance?: string`, `limit?: number` | `ListedDocument[]`; limit 20 clamped 1..100, updated descending, current listing filter/tag behavior; archived only when `status: "archived"`. Null status is excluded by the default non-archived predicate. |
| `findIndexDocuments` | `type?: string`, `excludeStatus?: string`, `pathSuffix?: string` | `DocumentCandidate[]`; complete path-ordered metadata selection, no cap. Literal suffix including `%`, `_` and an optional leading slash, never a LIKE pattern. Supplied exclusion also excludes null status. |
| `pageIndexDocuments` | `type?`, `tag?`, `status?`, `relevance?`, `pathPrefix?`, `cursor?` (strings), `overview?: boolean`, `limit?: number` | `DocumentPage`; one bounded page of the [paged inventory](#paged-inventory-and-the-overview-projection) (additive in 0.45.0, #3643). Limit 20 clamped 1..100, the listing's filters and archived rule, order `updated` descending then `path` ascending, at most 30,000 UTF-8 bytes of compact JSON. Requires layout 4 or later. |

All numbers must be safe integers before clamping. Enum/boolean inputs are
validated, and supplied filter/suffix strings must be nonempty without control
characters. Suffixes cannot contain backslashes or `..` path segments. An empty
successful array describes a valid index with no matching rows; failures always
have the error envelope. Results and arrays are detached and may be changed by
the caller without affecting the index or future queries.

Drawn graph nodes are markdown only. Edges are distinct resolved document pairs,
without self-links or non-markdown endpoints. General scenes cap at 5,000 nodes
and 20,000 edges, retaining highest PageRank and the existing reader's tie order;
virtual root ID 0 survives caps. Cluster order is PageRank descending then ID.
Maintenance retains current per-list 5,000-row caps and ordering. Neighborhood
BFS retains traversal order and reports truncation at its own cap. Uncomputed
layouts may provide analytics where already present; old pre-graph layouts omit
them. Derived cluster/discovery/maintenance results require graph computation.

Discovery reach counts cover the whole graph, independent of scene depth/caps,
and exclude the virtual root. Counts are absent if no default root resolved.
An explicit root uses its requested direction; default-root distances are the
precomputed walk and ignore direction. Core CLI graph defaults/envelopes stay
independent. Vocabulary does not retune taxonomy or store overrides/cache state;
UI consumers retain those responsibilities during their separate migration.

## Types

Every operation returns `QueryResult<T>` for its documented result. The following
signature-reachable types are exported from the same entry:

```ts
type Direction = "in" | "out" | "both";
type QueryCode = "missing_index" | "incompatible_index" | "corrupt_index"
  | "busy_index" | "unavailable_index" | "not_computed" | "not_found" | "invalid_input";
interface Snapshot {
  schemaVersion: number; // observed diagnostic, never a caller's SQL floor
  newestIndexedAt: string | null;
}
type QueryResult<T> =
  | { ok: true; value: T; snapshot: Snapshot }
  | { ok: false; error: { code: QueryCode; retryable: boolean } };
interface Root { brainPath: string }
interface Node {
  id: number; path: string; title: string; type: string;
  inDegree: number; outDegree: number;
  community?: number; pagerank?: number; x?: number; y?: number;
  distance?: number; virtual?: boolean;
}
interface Edge { source: number; target: number }
interface Community { community: number; size: number; label: string | null; topTerms: string[] }
interface GraphMeta {
  available: boolean; reason?: "schema" | "not_computed";
  schemaVersion: number; computedAt: string | null; stale: boolean;
  nodeCount: number; edgeCount: number; communities: Community[];
  defaultRoot: { path: string; virtual: boolean } | null; layoutSkipped?: boolean;
}
interface Subgraph {
  nodes: Node[]; edges: Edge[]; truncated: boolean;
  reachableCount?: number; unreachableCount?: number;
}
interface Maintenance {
  orphans: Node[]; unreachable: Node[];
  brokenLinks: { sourcePath: string; target: string }[];
  stale: (Node & { updated: string })[]; staleDays: number;
}
interface LinkWalk {
  edges: { source: string; target: string; resolved: boolean }[];
  nodes: { path: string; title: string; type: string;
    summary: string | null; updated: string | null }[];
}
interface ListedDocument {
  path: string; title: string; type: string; relevance: string | null;
  status: string | null; tags: string | null;
}
interface DocumentCandidate { path: string; updated: string | null }
interface PagedDocument {
  path: string; title: string; type: string; relevance: string | null;
  status: string | null; tags: string | null;
  // only with overview: true
  summary?: string | null; updated?: string; deadline?: string | null;
  indexed_at?: string; indexed_body_bytes?: number | null;
  clipped?: string[];
}
interface DocumentPage {
  documents: PagedDocument[]; next_cursor: string | null; total: number;
  truncated?: true; warnings: string[];
}


interface VoiceVocabulary { terms: string[]; extractorVersion: number }
```

The supported signatures are:

```ts
function readGraphMeta(opts: Root): QueryResult<GraphMeta>;
function readGraphClusters(opts: Root & {
  community?: number; includeIsolates?: boolean;
}): QueryResult<Subgraph>;
function readGraphNeighborhood(opts: Root & {
  center: string; depth?: number; direction?: Direction;
}): QueryResult<Subgraph>;
function readGraphDiscovery(opts: Root & {
  root?: string; direction?: "out" | "both"; maxDepth?: number;
}): QueryResult<Subgraph>;
function readGraphMaintenance(opts: Root & {
  staleDays?: number; now?: string;
}): QueryResult<Maintenance>;
function readLinkWalk(opts: Root & {
  path: string; depth?: number; direction?: "outgoing" | "incoming" | "both";
}): QueryResult<LinkWalk>;
function readVoiceVocabulary(opts: Root & {
  limit: number;
}): QueryResult<VoiceVocabulary>;
function listIndexDocuments(opts: Root & {
  type?: string; tag?: string; status?: string; relevance?: string; limit?: number;
}): QueryResult<ListedDocument[]>;
function findIndexDocuments(opts: Root & {
  type?: string; excludeStatus?: string; pathSuffix?: string;
}): QueryResult<DocumentCandidate[]>;
function pageIndexDocuments(opts: Root & {
  type?: string; tag?: string; status?: string; relevance?: string;
  pathPrefix?: string; cursor?: string; overview?: boolean; limit?: number;
}): QueryResult<DocumentPage>;
```

Unknown extra options do not
select new SQL or behavior. These functions and reachable types are supported
under the same contract-versioning policy as other named machine surfaces.

## Paged inventory and the overview projection

`pageIndexDocuments`, `brain list` with `--path-prefix`, `--overview` or
`--cursor` ([CLI](integration-contract/cli.md#stable---json-shapes)) and
`brain_list` with `path_prefix`, `overview` or `cursor`
([MCP](integration-contract/mcp.md#brain_list-paged-inventory-additive-0450-3643), and pi's tool of the same
name) run one shared core operation, (`selectDocumentPage`,
`packages/core/src/lib/document-page.ts`) then (`finishDocumentPage`,
`packages/core/src/lib/document-page.ts`), so the same
request on the same index returns the same page and cursor on every surface.
A request with none of those inputs keeps its legacy listing and envelope.
Additive in 0.45.0 (#3643).

**Scope.** The listing's filters (`type`, `tag`, `status`, `relevance`, the
CLI's `--include-archived`) and archived rule apply. `pathPrefix` is a
root-relative key: slash separated, no empty, `.` or `..` segment, not
absolute or drive-prefixed, no backslash or control character; one trailing
slash is dropped. It matches that key itself and everything below it on whole
segments, so `projects/active/raft` lists `projects/active/raft/plan.md` but
neither `projects/active/raft.md` nor `projects/active/raft-old/notes.md`, and
`%` or `_` are literal. The prefix only narrows the listing: it reads index
keys, never resolves a filesystem path, and the index a masked turn reads
never held a masked document ([supported inputs](supported-inputs.md)).

**Order and cursor.** Rows come newest `updated` first, then by `path` in
ascending byte order, a total order. `next_cursor` is an opaque string that
resumes after the last row the page returned; it is `null` when the page
reached the end, and pages never return zero rows while rows remain. While
the index is unchanged, following it lists every matching document exactly
once. A cursor is bound to its filters and prefix; `limit` and `overview`
may change between pages. A cursor that is not one the operation issued is
refused, and one used with other filters or another prefix is refused too
(`invalid_input` here; a tool error naming the input on MCP and pi; a usage
error with exit `1` on the CLI). A cursor issued before the scope's rows
changed (its count or newest `indexed_at` differ) is still followed from its
position, with the warning `the index changed since this cursor was issued;
documents changed in between may be skipped or repeated, so restart without
cursor for a complete enumeration`, and the page's own `next_cursor` is
current again. `total` counts the scope's matching documents in this snapshot.

**Output bound.** The whole envelope (rows, `next_cursor`, `total`,
`truncated`, `warnings`) is at most 30,000 UTF-8 bytes of compact JSON. Rows
are kept whole, in order, while they fit; when the bound ends a page before
`limit` rows, `truncated: true` is set and `next_cursor` continues at the
first row left out. Warnings take at most a quarter of the bound, and any
past it are replaced by `<n> more warning(s) omitted`. A first row too large
on its own keeps its path and has its `summary`, then `title`, then `tags`
shortened at a code point with a trailing `…`, named in `clipped`, so the
JSON stays valid and the page advances. The CLI prints the same object
indented.

**Overview fields** (with `overview: true`, after the six listing fields):

| Field | Source | Null / absent | Unit |
| --- | --- | --- | --- |
| `summary` | frontmatter `summary`, as indexed | `null` when the frontmatter has none | text |
| `updated` | frontmatter `updated`, as indexed; when the frontmatter has none the indexer stores its run date | never null | the frontmatter's date string |
| `deadline` | frontmatter `deadline`, as indexed | `null` when unset | the frontmatter's date string |
| `indexed_at` | when the index last wrote this row | never null | ISO 8601 instant |
| `indexed_body_bytes` | UTF-8 byte length of the body the index stored at `indexed_at`, frontmatter excluded | `null` for a non-markdown asset, whose indexed text is a description | bytes |
| `clipped` | the bound shortened these text fields | absent unless a field was shortened | field names |

`updated` is what the document says about itself. It is not the file's
modification time and not evidence of current activity in a project.
`indexed_body_bytes` is an estimate of the source's size for choosing a read
budget, never the exact size of the whole file: the frontmatter is excluded,
and an edit after `indexed_at` is not reflected. With `overview`, the source
of every markdown row on the page is stat-ed (never read) after the
selection: a file modified after its row's `indexed_at` adds `source changed
after indexing for <n> listed document(s) (<up to three paths>[ and <m>
more]); their overview fields describe the indexed copy; run `brain index` or
read the file`, and a missing or unreadable one adds `source missing or
unreadable for <n> listed document(s) (…); they are listed from the index
only`. The CLI and MCP also add their usual whole-index staleness warning.
A missing index keeps each surface's existing error (`missing_index` here).

The selection, total and fingerprint come from one read transaction, so a
concurrent index commit cannot mix them within a page; separate pages are
separate snapshots, which the stale-cursor warning reports.

## Compatibility, snapshots and failures

Core checks indexes from version 3 through the writer version reported by
[`SCHEMA_VERSION`](integration-contract/frontmatter.md#braindb-direct-sql-reads).
It verifies the structures needed by each feature inside its read transaction.
A pre-8 index may provide raw graph meta, neighborhood and link walks.
Derived graph modes require layout 8 or later. Claimed graph layouts must
actually contain all graph projections, including layout/root/community columns.
Other features need only their own metadata/document/link/tag projections. A
version number cannot authorize an absent required structure. No compatibility
verdict, result or native connection is cached across calls.

Each operation validates before opening, opens read-only, sets a 100ms native
busy timeout, pins one transaction for compatibility/provenance/result reads,
materializes results, ends the transaction and finalizes statements/closes the
connection on success or failure. It never migrates, creates tables, loads a
vector extension or recomputes a graph. `newestIndexedAt` is the newest indexed
document timestamp, or null for a valid empty index. Graph meta marks derived
results stale when their computation predates that timestamp; reading does not
repair them. A transaction pins one committed snapshot, without promising the
indexer's multi-stage work is published atomically.

A concurrent WAL commit cannot mix compatibility, timestamps and result rows
within one call. A valid checkpointed file replacement may leave an in-flight
call on the old complete snapshot; the next call opens the replacement. Calls
are independent snapshots. Unsafe external replacement of live DB/WAL files is
outside this read API.

| Error code | Meaning | Retryable |
| --- | --- | --- |
| `missing_index` | `brain.db` does not exist. No file is created. | false |
| `incompatible_index` | Missing/malformed version, unsupported old/new version, or requested derived feature predates graph support. | false |
| `corrupt_index` | Non-SQLite/corrupt file, required structure absent, structural SQL failure, or an [invalid stored value](#invalid-stored-values) in a column the operation checks. | false |
| `busy_index` | Native busy/locked wait exhausted. No automatic retry. | true |
| `unavailable_index` | Other I/O/open/connection failure, including a directory at the index path. | false |
| `not_computed` | Compatible derived graph feature has no computation provenance. | false |
| `not_found` | Required center/root/link path is absent from the index. | false |
| `invalid_input` | Invalid root, path or operation option. | false |

Errors contain only code/retryability, with no native message, SQL, absolute
input path or document content. Meta success may describe `available: false`
with `reason: "schema"` or `"not_computed"` and genuine counts; a missing,
incompatible or corrupt index uses the error envelope. Core CLI/MCP and HTTP
adapters keep their own degradation/error mapping. Pi's graph and listing use
these results without executable config/provider initialization. They preserve
the pi tool envelopes and map an absent graph path to an empty walk; typed
failures become sanitized thrown tool errors, with rebuild/retry instructions
where applicable. Its search, document parts and context briefing go through
the `brain` CLI and `brain mcp`, and its writes through the server's
application route; none of them opens a native handle.

### Invalid stored values

An operation checks the storage type of the columns it takes from the rows its
queries return. It fails with `corrupt_index` when one holds a blob instead of
text or a number, text instead of a number, or NULL in a column that must have
a value. A failed operation returns no partial result.

This is not a check of the whole index. It does not cover a column the
operation does not read, a value used only to filter, join or sort, a value SQL
computes from others (such as a count or the joined `tags`), or a wrong value
of the right type. An operation can therefore succeed on an index where another
fails. `brain index --force` rebuilds the index.

NULL is not damage in a column that may be empty. For example, a listed
document's `status` and `relevance` are returned as `null`.

The version is checked before the other metadata. A missing or malformed
`schema_version`, including one stored as a blob, is `incompatible_index`.

## Migrate a direct reader

Install `@schlessera/brain` in the calling application and import the public
`@schlessera/brain/queries` entry. Use a release that exports the operations you
need. A CLI elsewhere on the machine cannot supply a missing package entry.
Pass the brain **root**. Use 0.44.0 or newer, at least as new as the CLI that
writes the index. Earlier releases open a root-level `brain.db` and miss the
current index in `.brain-index/`. Rebuild a root-level legacy index with the
installed CLI (`brain index --force`) before querying it.

The [breaking change](decisions/index-sql-retirement.md) removes four
exports from `@schlessera/brain-ui-server`. Migrate each caller as follows.

| Removed export | Replacement |
| --- | --- |
| `openBrainDb` | Choose a query below. Pass `brainPath` and the operation options. Read `result.value` on success. There is no handle to close. |
| `withBrainDb` | Move the callback's processing to the detached result. One call owns one snapshot. Separate calls cannot share a transaction. |
| `BrainDbUnavailableError` | Branch on `!result.ok` and `result.error.code`. The old `missing` case maps to `missing_index`. Handle `incompatible_index` separately from `corrupt_index`, `unavailable_index` and `busy_index`. |
| `MIN_BRAIN_SCHEMA_VERSION` | Drop caller-side floors, including `minSchemaVersion`. Let the query check compatibility. For diagnostics use `result.snapshot.schemaVersion` on success and the error code on failure. |

For example, replace a project query and a join on link IDs with paths.
Here `brainPath` is the application's trusted root. Each call returns a
detached value or a typed failure.

```ts
import {
  findIndexDocuments, listIndexDocuments, readGraphMeta, readGraphNeighborhood,
  readLinkWalk, readVoiceVocabulary, type QueryResult,
} from "@schlessera/brain/queries";

function value<T>(result: QueryResult<T>): T {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
}

function projectLinks(brainPath: string) {
  const projects = value(findIndexDocuments({
    brainPath, type: "project", excludeStatus: "archived", pathSuffix: "/status.md",
  }));
  return projects.map(({ path }) => ({
    path, links: value(readLinkWalk({ brainPath, path, direction: "outgoing" })).edges,
  }));
}
```

The suffix is literal and case-sensitive. `excludeStatus` also excludes
null status. Use `findIndexDocuments` for complete candidate selection,
`listIndexDocuments` for a bounded list like pi's, or `pageIndexDocuments`
for a paged inventory. For example, a pi-style listing and link walk use
`value(listIndexDocuments({ brainPath, type: "project", limit: 20 }))` and
`value(readLinkWalk({ brainPath, path, depth: 2 }))`. Keep the tool's own
handling of `not_found` separate from failures to read the index.

For graph and voice readers, use the same imports and error handling:

```ts
function neighborhood(brainPath: string, center: string) {
  const meta = value(readGraphMeta({ brainPath }));
  if (!meta.available) return { unavailable: meta.reason };
  if (meta.stale) return { stale: true };
  return value(readGraphNeighborhood({ brainPath, center, depth: 1 }));
}

function vocabulary(brainPath: string) {
  return value(readVoiceVocabulary({ brainPath, limit: 200 })).terms;
}
```

A stale graph can still be readable. Show its age or request a rebuild.
The metadata check and neighborhood can observe different commits, so handle
failures from **both**. A keyterm client can keep pronunciation overrides
when the index cannot supply terms. Never cache that fallback as a successful
extraction. A module hygiene callback already has a root-bound reader.
Use `ctx.queries.findIndexDocuments({ type: "project" })` and propagate
failures as in the [module example](modules.md#hygiene-checks-read-the-index-through-ctxqueries).

Let core check support for each feature. Treat `schemaVersion` as diagnostic.
An unknown newer layout requires a compatible reader. For an absent or old
index, rebuild from Markdown with compatible tooling. Report corrupt or
unavailable storage separately from an empty successful selection. Only
`busy_index` advertises a retry. Each call closes its own snapshot and the
next sees a checkpointed replacement. Never carry numeric node IDs across
calls or assume a transaction spans several operations.

Arbitrary SQL, table layouts, column names and metadata keys have no
compatibility guarantee. For information beyond the supported results,
read the authoritative Markdown or use the documented CLI or MCP output.
