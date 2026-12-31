# Integration contract — Frontmatter, files and index reads

Authoritative component of the [integration contract](../integration-contract.md).
Its [shared scope and versioning policy](../integration-contract.md) apply to every section below.

<a id="travel-ownership-and-canonical-content"></a>

## Travel ownership and canonical content

**Approved pre-1.0 breaking ownership change (#566):**
`@schlessera/brain-module-speaking` contributes `talk` and `conference`;
`@schlessera/brain-module-travel` owns the existing `travel` type and
`plan-travel` skill, and adds `trip` and `place`. The
[maintainer ruling](https://github.com/schlessera/brain-kit/issues/60#issuecomment-5869107262)
requires existing content paths, type values, links and travel-party settings
to survive. Both modules retain the shared `status.md`, `itinerary.md` and
`outline.md` directory anchors; travel alone has no speaking deck exclusions.

Install and enable travel before indexing an upgraded speaking-only brain.
Run `brain travel migrate --dry-run --json`, then apply without `--dry-run`,
restart the process and sync skills. The explicit source migration moves the
complete literal `travelParty` field between the canonical package-keyed
config blocks; JSON and directly exported TS literals are supported.
Existing equal values are deduplicated, conflicting or dynamic values are
refused without writes. Content is never rewritten. Speaking temporarily
accepts deprecated `travelParty` and warns when it is nonempty. Existing
`settings/speaking.json` or `settings/travel.json` also causes refusal: #528
owns future JSON precedence and its shared writer. See the
[upgrade instructions](../../packages/module-travel/README.md#upgrade-from-speaking).

Additive travel frontmatter: a `trip` has `trip_status` (`proposed`, `done`,
`dismissed`), optional routes and repeated visits; a done trip has at least
one visit. Visit identity is the owning document's root-relative `.md` path
plus its unique lowercase-slug `id`, independent of date or party. A nonempty
route list has unique labels and exactly one primary; visits name those
labels. `cover`, route GPX and visit tracks/photos resolve relative to their
document within the brain root. Places have `place_kind` (`country`, `city`,
`town`, `spot`), optional parent and coordinates, and references to canonical
visits. Country → city/town → spot ancestry must resolve without cycles.
An existing journey needs no new fields. The full
[field formats](../../packages/module-travel/README.md#canonical-formats) apply.

Visit dates and coordinates stay omitted or null when unknown; `(0, 0)` is
valid. Place counts deduplicate canonical document/visit pairs, including
references from both places and journeys/trips. Stored `visit_count`,
`first_visit`, `last_visit` are display caches and never authority. Bounds
are null if any included date is unknown, and counts still include those
visits. Domain validation uses `brain travel validate`; ordinary
`brain validate` retains its common metadata and wiki-link checks. No schema
version, MCP tool, existing core envelope or database authority changes.
The [decision](../decisions/travel-module.md) explains the boundary.

<a id="travel-photo-copies"></a>

## Travel photo copies

**Additive CLI contract (#567):** `brain travel photo <files> --to <dir> --json`
returns `{photo: {files, errors}}`. Each file has `source: string`,
`output: string`, `width: number`, `height: number`, `bytes: number`,
`captured_at: string | null`, `location: {lat: number, lon: number} | null`, and
`date_source: "exif" | "flag" | "none"`.
`source` is the unchanged input argument; `output` is a root-relative path with
forward slashes. Dimensions and byte length describe the completed JPEG.
Each error has `{source: string, message: string}`; messages are prose.
Both arrays preserve their inputs' relative order.

Capture values come from the original EXIF before stripping. `captured_at`
contains a real calendar date/time in ISO form, with written fractional seconds
and offset retained. Without a written offset it remains local ISO text; no
timezone is inferred. Missing/invalid dates are `null`. A location requires a
finite latitude/longitude pair in −90…90 and −180…180; valid zero values survive,
and unknown/invalid pairs are `null`. No sidecar or content record is written.

Sources resolve from the brain root, or from an explicit absolute path. Their
bytes are unchanged. Outputs stay inside the brain; symlinked output directories
and destination entries are refused. Copies apply EXIF orientation to pixels,
preserve aspect ratio, cap the long edge at 1600 without upscaling, flatten
transparency on white and encode sRGB JPEG with mozjpeg quality 80. Input EXIF,
GPS, XMP, ICC, IPTC and comments are removed. Unsupported raster codecs,
vector documents and animated/multi-page images produce input errors.

Names use the source basename with `.jpg`, then `-2.jpg`, `-3.jpg`, etc.
With `--name <descriptor>`, use `<date>-<slug>.jpg`: the validated EXIF
camera calendar date wins over `--date YYYY-MM-DD`, then a valid flag supplies
the date, otherwise use `undated`. Photo-only `--force-date` makes a valid
`--date` win. Original `captured_at` remains unchanged. `date_source` describes
only the date applied to the requested name: `exif`, `flag`, or `none` for
`undated`; without `--name`, it is always `none` and valid date flags do not
rename anything. Never shift the camera date through UTC or the host timezone.

Photo and route descriptor slugs normalize the complete descriptor to NFKD,
remove Unicode combining marks, lowercase, replace runs outside ASCII
`[a-z0-9_-]` with `-`, and trim edge hyphens. This folds accents without full
transliteration or stripping extensions: `Café in Ithaca` → `cafe-in-ithaca`,
`Straße` → `stra-e`, and `Plan.v2` → `plan-v2`; Greek-only and punctuation-only
descriptors are refused if the result is empty. All supplied date flags must
be real `YYYY-MM-DD` calendar dates (years 0001–9999). Invalid dates, empty
slugs and photo `--force-date` without a valid `--date` refuse before creating
outputs, even without `--name`.

Exclusive publication of completed bytes preserves every existing destination,
including a source already in the output directory. Hard-link support is
required. Temporary cleanup failure after publication does not misreport a
completed copy as failed; a hidden sibling can remain.

Exit `0` means all inputs succeeded. Exit `2` means input failures, with the
same envelope containing any successful copies. Exit `1` means usage or
output-directory refusal before processing, with stderr and no success envelope.
`--human` displays paths/dimensions and stderr errors. `--` terminates options.
The [photo guide](../../packages/module-travel/README.md#photo-copies) documents runtime
requirements. No schema version, MCP tool or existing envelope changes.

<a id="travel-registries"></a>

## Travel registries

**Additive CLI contract (#569):** `brain travel sync [--check] --json` returns
`{sync: {check: boolean, files: string[]}}`. It regenerates the
`travel-trips` region of `<trip dir>/_index.md` and the `travel-places` region
of `<place dir>/_index.md`, creating a missing index with core `type: index`
frontmatter. `files` lists the root-relative registries written, or with
`--check` those that would be written; `--check` writes nothing and exits `1`
when any is listed. A current brain writes nothing and reports `[]`.

Bytes outside the regions are preserved, and `updated` changes only in a file
whose region changed. Counts and bounds derive from canonical visits with the
place deduplication rules above; a country's rollup also counts the visits of
places within it, once per document/visit pair. Unknown dates and coordinates
render as `unknown`. Any `brain travel validate` error, malformed region
markers, a symlinked registry, trip and place types sharing a directory, or a
registry changed after it was read (checked before the first write) exits `1`
with stderr and no success envelope, and neither registry is written. Table layout is prose for
people, not a parsed contract. No schema version, MCP tool or existing envelope
changes.

<a id="braindb-direct-sql-reads"></a>

## brain.db and supported index reads

The index lives at `<brain>/.brain-index/brain.db` alongside its SQLite
sidecars. A root-level `brain.db` from before 0.44.0 is a stale copy.
Markdown is authoritative. `brain index --force` regenerates all indexed
content. Never write the database from outside core.

[Mechanical-edit acknowledgements](cli.md#mechanical-edit-checkpoints)
are the only exception to the disposable-index rule. Erasing the index
directory can lose accepts, revocations and causal metadata recorded since
the last committed sync checkpoint. Both `brain index` on a fresh clone
and `brain index --force` restore operations from the checkpoint committed
at `HEAD`.

Use the CLI, MCP or [supported queries](../content-index-queries.md).
The [query contract](package-api.md#content-index-query-api) covers the
options, results, errors, reachable types and snapshot behavior. The
[SQL retirement](../decisions/index-sql-retirement.md) ends compatibility
guarantees for direct SQL, including tables, columns, indexes and metadata
keys. [Migrate a direct reader](../content-index-queries.md#migrate-a-direct-reader)
before upgrading.

`SCHEMA_VERSION` from `@schlessera/brain` reports the writer's
`schema_version` (currently **18**). It remains a supported diagnostic,
as do the observed `schemaVersion` fields on query snapshots and graph
results. Core checks compatibility for each operation. A version number
alone cannot establish that the requested data is readable.

On upgrade to schema 18, existing mtime-only baselines stay local. The
migration never infers an accepted hash from a date. Markdown files with
invalid UTF-8 bytes are indexed again once.

An unchanged index run can reuse a previously computed graph. Check
`readGraphMeta` for availability, provenance and staleness. `brain graph compute`
and `brain index --force` rebuild it. Existing CLI, MCP and HTTP results,
including index publication diagnostics, keep their contracts.

<a id="file-layer-contracts"></a>

## File-layer contracts

- Markdown files: YAML frontmatter per `CONTRACT.md` (shipped in the package);
  `deadline` / `next_review` are ISO dates queried by briefing features.
  Data-only correction (#1830): first-party readers accept unlabelled YAML and
  case-insensitive `yaml`/`yml` declarations; other delimiter-selected languages
  are refused before engine dispatch. This restores the existing YAML guarantee
  for governance, skills, schedules, core and canonical module content without
  changing supported YAML semantics or CLI/MCP/wire envelopes. Jobs' legacy
  scoring reader/migration also retain their explicitly supported JSON source
  blocks through a data-only YAML/JSON mode. The internal
  general parser's intentional custom-engine mode remains available; travel's
  custom YAML date parser remains in use.
- Optional `generated_from` (additive in 0.38.0): a non-empty string, either a
  repo-relative path to the document's source or a free-form tool name. It
  marks the document as produced by a tool or an agent pass, not written by
  hand. `brain validate` reports any other value as an error. `brain audit`
  reports a `propagation` issue when it names a markdown document updated
  after this one. The heuristic reranker weights a generated document ×0.85.
- Optional `verification` (additive in 0.40.0): `verification: unverified`
  declares the whole document unverified. `brain audit` then reports exactly
  one `verify` issue (`info`) for it, however many inline `[VERIFY: …]`
  markers it has. It is a declaration, not a state machine: there is no
  `verified` value, and a document without the field is not thereby verified.
  `brain validate` warns on any other value.
- Optional `supersedes` (additive in 0.38.0): on a newer document, the
  document or documents it replaces, as a wiki-link target (`"[[plan]]"` or
  `plan`) or an inline list of them, resolved like a body wiki-link, aliases
  included. Search multiplies a superseded document's score by 0.85 after
  fusion and reranking, in every mode and with `rerank: none`, and marks the
  result with `supersededBy`; the document stays in the results. `brain
  validate` reports as errors a value that is not one complete target or a
  non-empty list of them (an empty, blank or null entry, an unclosed `[[`, an
  empty `[[]]`), an unresolved target, and every document on a cycle (a
  document superseding itself through a chain), naming the others. A
  filter-only search (no query) marks `supersededBy` too, without reordering.
- `brain archive` / `brain_archive` set `status: archived` and bump `updated`.
  Since 0.38.0 they also set `relevance: historical` when relevance is
  `primary` or missing, and leave an explicit `secondary` or `historical`
  alone (additive). `brain validate` warns on `status: archived` with
  `relevance: primary`.
- The configured inbox dir (default `notes/`) with `status: active` =
  unprocessed inbox (capture targets this).
- `.brain-cache/mtime-acknowledgements.json` is the
  [mechanical-edit checkpoint](cli.md#mechanical-edit-checkpoints), not a
  cache. Only sync writes it.
- Committed sidecars `.brain-cache/contexts.jsonl` /
  `.brain-cache/assets.jsonl` (breaking in 0.44.0, #2725; before it, the
  root-level `.context-cache.jsonl` / `.asset-cache.jsonl`):
  content-hash-keyed `{k,v}` JSONL, appended from the db after embeddings
  runs — a committed value is never overwritten, a duplicated key resolves to
  its first line in sorted order, and a run with nothing new does not write
  the file. Machine-managed, union-merge on conflict, never hand-edit.
  Templates ship them empty, with `merge=union` lines for the new paths in
  `.gitattributes`. Readers union a root-level legacy file with the new one;
  the first writing index run, or `brain doctor --fix` (check
  `legacy-caches`), moves every distinct line of it into the new file, sorted,
  and deletes it. The move is idempotent. `brain sync` treats both the new and
  the legacy paths as derived caches, so a merge with a clone that still
  writes the legacy names keeps both sides' lines.
- Committed `.stats-history.jsonl` (additive in 0.40.0): one `brain stats`
  snapshot per day, written by `brain maintain` and `brain stats --record`
  (see "Stats history"). Machine-managed; a brain gains it on its first
  recording, so templates need not ship it. `brain sync` commits it with the
  `config` group. It is union-merged like the sidecars: the template's
  `.gitattributes` carries `.stats-history.jsonl merge=union`, and `brain
  doctor --fix` appends the line to a brain without it. After a union merge,
  two lines for one day resolve to the later recording.
- Generated regions (additive in 0.38.0): content a command derives and keeps
  inside a hand-written markdown file sits between
  `<!-- brain:generated:{name} -->` and `<!-- /brain:generated:{name} -->`.
  Everything outside the markers is the author's and is never rewritten, byte
  for byte, trailing whitespace and line endings included; a region is
  rewritten, and the file's `updated:` bumped, only when its content changed. A
  marker counts only on a line of its own and outside code, so one quoted
  inside a line or in a fenced example is text.
  A file with a stray, doubled or out-of-order marker line is not rewritten;
  the command reports it instead, as it does a file whose frontmatter never
  closes. Generated values, the registry's cells and module-finance's alike,
  render a line break as a space, `|` as `\|` and `<!--` as `&lt;!--`
  (`inertGeneratedText`). `brain registry` owns the `registry` region of an
  `_index.md`, and module-finance the `finance` region of its ledgers and dashboard (which
  replaced its older `BEGIN GENERATED` / `END GENERATED` markers; those are
  still read and are rewritten to the region on the next `brain finance sync`).
- An `_index.md` opts in to a generated registry table with a `registry:`
  frontmatter block (additive in 0.38.0): `columns` (frontmatter keys, plus
  `title`, `path` relative to the index, and `link` as a `[[wiki-link]]`),
  optional `where: { key: [values] }`, optional `sort` (a column key, `-` for
  descending) and optional `split`: a key (one table per value), or
  `{ key, tables: { Label: [values] } }` (one table per label, in the listed
  order, left out when empty, then one per value no label took; a label that
  is a whole number, such as `"2"`, is rejected, since it would not keep its
  listed order; additive in 0.38.0). Its children
  are every markdown file under the index's directory, at any depth, other than
  an `_index.md`.
- module-jobs' opportunity `status.md` records the pipeline in frontmatter
  (additive in 0.38.0): `stage` (`researching`, `applied`, `screening`,
  `interviewing`, `offer`, `closed`), `fit` (`strong`, `medium`, `weak`),
  `applied` (a date), `next_step` (a string, whose date is the core `deadline`)
  and `closed_reason` (a string). A closed opportunity also carries
  `relevance: historical`. `brain jobs pipeline` generates the opportunities'
  `_index.md` from these fields; its audit checks report category `jobs-stage`.
- Module data files (e.g. module-jobs' `jobs.db`) are documented by the module
  that owns them.
- The scratch area `.brain/scratch/` (additive in 0.38.0) holds transient
  output and is never canonical: excluded from the index, stats and OKF
  export, and pruned to 7 days and 1 GB. Four writers are held to its rules
  and prune after writing: `brain render` (`--scratch`, stdin without `--out`,
  or `--out` into it), `brain image` (`--scratch` or `--out` into it),
  `brain okf export --out` into it, and the chat UI's `request_image_mask`
  beside a draft there. A writer's own prune never removes the output it
  reports; later passes apply the usual policy to it. Each refuses to write
  until git excludes the
  directory itself (`brain doctor --fix` adds the line; a rule on the files
  alone does not count) and refuses a `.brain` or `.brain/scratch` that is a
  symlink. Other commands that write where a caller points them (`add`,
  `import`, pi's `write_file`, module data files) are canonical-content
  writers and are not held to scratch rules. The periodic pass is `brain
  maintain` (the hosting container runs it daily), `brain scratch prune`, and
  the chat server hourly. A file there may vanish at any time; a consumer that
  wants to keep one moves it out.

<a id="propagation-freshness-additive-0450-3452"></a>

## Propagation freshness (additive, 0.45.0, #3452)

- Optional `propagation_scope`: a nonempty string declaring the derivative's
  purpose and required coverage. It overrides a matching propagation rule's
  optional `scope`. Automatic review requires an explicit scope of at most
  4000 characters; absent or ambiguous scope retains human review.
- Optional `propagation_reference`: a full lowercase 40- or 64-hex Git commit
  ID identifying a known reference source snapshot. A supplied invalid value
  is a validation error. Without it, automatic review requires the exact
  current derivative bytes to be recorded in Git and uses that recorded content
  commit. It never selects a source version from a frontmatter date. Historical
  sources must be regular UTF-8 blobs, not links or trees.
- `context/hygiene/propagation-reviews.md` is machine-owned Markdown, with
  ordinary frontmatter, heading `Propagation freshness reviews` and one JSON
  fenced array. It records at most one current judgment per derivative path,
  including judgments left for the owner. Each record holds `path`,
  `fingerprint`, `reviewedAt`, `observationDay`, `reference`, `referenceKind`,
  `model`, `questionVersion`, the request-time `policy` (`minConfidence`,
  `crossChecks`), `derivativeSha256`, `scope`, `sources` (path, current `sha256`,
  `beforeSha256`) and typed `answers`. Existing entries may be replaced by a
  fresh judgment; this is a current-evidence cache, not an append-only journal.
  The whole receipt file is authoritative Markdown; `brain.db` remains disposable.

The context fingerprint binds complete derivative/source bytes, paths, scope,
UTC observation day and the pinned model/question version. Audit rechecks these
and the current configured decision policy before suppressing a finding. The
request-time policy remains evidence, not authority to bypass stricter current
settings. Existing typed answers can be reused after a threshold change; all
requested cross-checks must be present before accepting them. New observation
days require fresh review for time-dependent statements. Unseen and oldest
judgments are considered first by bounded passes.

Writing a receipt never edits source/derivative Markdown, `created`, `updated`,
or other frontmatter. All consulted current bytes and canonical config are
checked after judgment and immediately before receipt publication. The log is
also compared before its atomic replacement. Malformed, oversized, symlinked or
concurrently changed logs are not overwritten. Reads are limited to one MiB
and 1000 records; hitting a limit retains review. These checks are not a
cross-file transaction or a lock on concurrent editors.

This extends propagation detection only after persistent owner opt-in. It does
not redefine content-edit dates, dismiss unrelated findings, infer truth from
warning clearance, or authorize arbitrary model-generated edits.
