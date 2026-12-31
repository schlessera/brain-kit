# @schlessera/brain-module-jobs

A brain-kit module that runs a personal **job-search pipeline**: it scrapes
remote-job boards, deduplicates and full-text-indexes the postings in its own
SQLite database, scores each one against criteria you define, and gives you a
CLI (`brain jobs …`) to triage the results and scaffold opportunity notes into
your brain.

## Install / enable

Add it to `brain.config.ts`:

```ts
export default defineConfig({
  modules: {
    "@schlessera/brain-module-jobs": {
      criteria: "career/opportunities/search-criteria.md",
      opportunitiesDir: "career/opportunities",
      boards: ["remoteok", "weworkremotely", "workingnomads"],
      // queries: ["staff engineer", "platform engineer"],  // for query-driven boards
      // dbPath: "jobs.db",                                   // default: <root>/jobs.db
      // enrichment: { concurrency: 4, maxDetailPages: 100 }, // detail pages; 0 = off
    },
  },
});
```

## Contributed taxonomy type

| Type          | Default dir            | Index anchor |
| ------------- | ---------------------- | ------------ |
| `opportunity` | `career/opportunities` | `status.md`  |

`brain jobs scaffold <id>` creates `career/opportunities/<company-slug>/status.md`
for a job you're interested in (`stage: researching`, `tags: [job-search]`,
the `research-opportunity` skill's sections), and marks the job `interested` in
the jobs DB.

### Confirmed lifecycle events

For one confirmed booking, start with the following preview.

```sh
event='{"kind":"scheduled","id":"wake","on":"2026-07-12","opportunity":"ithaca","roundId":"lookout","round":"Lookout","contact":{"name":"Mentor","role":"Adviser"},"format":"Video, 15 minutes","startsAt":"2026-07-14T06:45:00Z","timeZone":"UTC"}'
brain jobs lifecycle --input "$event" --dry-run --json
```

Check the proposed paths and use the returned token with
`brain jobs lifecycle --input "$event" --apply --expect-preview "$token" --json`.
Keep the same event ID on a retry. Each new event needs a new ID.

When an event adds or updates a priority, the active focus file must have
exactly one top-level priority for the opportunity, for example
`- [[career/opportunities/ithaca/status]] — Waiting to hear back.`.
The text can also be the recorded next step, “Awaiting next steps” or
“Offer received, next step unknown”. If a prior cancellation already removed
the line, a subsequent closure or final cancellation leaves the focus file
unchanged; a new booking, rebooking or offer refuses with `unlinked-focus`
instead of inventing a priority — add
`- [[career/opportunities/ithaca/status]] — Awaiting next steps` and preview
again. Non-canonical links that can target the opportunity — short wiki suffixes of
its path (`[[ithaca]]`, `[[ithaca/status]]`), focus-relative `./`/`../` wiki
paths, `status.md` frontmatter `aliases`, and Markdown links resolving to the
opportunity from the focus directory or brain root — refuse as
`unsupported-focus` with recovery guidance to use full paths, and multiple
links to the opportunity refuse as `ambiguous-focus`. Unrelated paths (such
as `[[people/ithaca]]`), external/scheme URLs and fragment links are left
untouched. Known limits: a bare `[[<slug>]]` refuses conservatively even when
another note shares that basename (use full paths), bare `[[status]]` is not
detected, and plain unlinked prose cannot be detected automatically. Bookings use the scaffold's
four-column Contacts table. When a later booking supplies `contact.details` for
a unique same-role contact whose Notes cell is blank or exact lowercase
`unknown`, only that Notes cell is enriched in place while preserving
Relationship, spacing, line endings and other rows; any authored Notes text,
role mismatch or duplicate row refuses as `conflicting-contact` with recovery
guidance (omit `contact.details` to keep existing Notes, or edit the row). Preparation can contain owner prose. Its `## Related` section always links the
opportunity's `status.md` and adds `research.md` only when that file exists in
the non-excluded inventory (never creating a stub or removing an authored link;
a later booking or rebooking adds it once the file exists). Its managed
`## Upcoming calls` section holds one bullet per confirmed round, for
example `- [lookout] Lookout with Mentor, 2026-07-14T06:45:00Z (UTC); Video, 15 minutes`.
For a rebooking or cancellation use that round ID. On non-closing events, any
other tracked call dated before `on` moves to `## Previous calls` as
`- <on> passed [<roundId>] … (outcome not recorded)` without inventing an
outcome, while same-day calls remain upcoming. Offers and closures retire
deadlines on every non-archived Markdown file inside the opportunity directory
regardless of `type`, leaving archived files and notes elsewhere untouched.
Non-closing events never silently replace a live deadline on `status.md`:
`stage: offer` refuses as `offer-stage`, `stage: interviewing` (or rebooking or
cancelling with a deadline) without a tracked call refuses as `untracked-round`,
and booking onto a pre-offer stage that already has a `deadline` refuses as
`existing-deadline` with recovery steps to preserve a still-due reminder in a
sibling file under the opportunity directory, note a finished task in
`## Timeline`, or record a call under `## Upcoming calls` first.
Clarify legacy free-form calls and ambiguous focus with
the owner first.

A refusal changes nothing. Per-file refusals include the root-relative `path`
(without echoing file content); for `invalid-source`, run `brain validate` to
inspect and repair that file before previewing again. Valid custom `registry:`
specs on `<opportunitiesDir>/_index.md` are kept and regenerated from all
eligible Markdown children under `<opportunitiesDir>` with the same layout as
`brain jobs pipeline` (a custom `where` filter may hide the opportunity, and
parent-directory registries are not refreshed); an invalid spec refuses as
`unsupported-registry` and malformed region markers refuse as
`invalid-registry-region`, each pointing to `brain registry --check`. Under the
default pipeline spec, another child with an anomalous non-blank `stage` (such
as an unsupported value, list stage or non-status note with `stage`) does not
block the target opportunity: the index matches `brain jobs pipeline` while
`preview`, `applied` and `interrupted` responses report
`warnings: [{ path, reason: "review-pipeline-stage" }]` (fixing the file's
`stage` and running `brain jobs pipeline` or `brain registry` restores or
removes its generated row; absent/`null`/`""` stages and custom specs emit no
warnings, target `invalid-stage` and unparseable `invalid-source` still refuse). An interruption lists
completed paths in `applied` and the failing `path` when applicable. An `EROFS`
failure exits 2 (emitting core's `read_only_brain` envelope when nothing was
written, or the `interrupted` envelope with `reason: "read-only-path"`, `path`,
optional `warnings` and completed `applied` paths after a partial write), while
other write errors such as `EACCES` still exit 1 with `publication-failed`. Inspect
those files and preserve newer edits when reconciling, then request a fresh
preview. There is no multi-file rollback. See the
[CLI contract](../../docs/integration-contract/cli.md#jobs-lifecycle) for
all five events, response fields and the separate read-only `--map` option.

### Pipeline fields

Where an opportunity stands lives in its `status.md` frontmatter, not in prose:

| Field | Values | Meaning |
| --- | --- | --- |
| `stage` | `researching`, `applied`, `screening`, `interviewing`, `offer`, `closed` | Where it is in the pipeline. |
| `fit` | `strong`, `medium`, `weak` | The fit assessment's verdict. |
| `applied` | a date | When the application went out. |
| `next_step` | a string | What happens next. Its date goes in the core `deadline` field, which `brain briefing` lists. |
| `closed_reason` | a string | Why it ended. A closed opportunity also sets `relevance: historical`. |

`brain jobs pipeline` gives `<opportunitiesDir>/_index.md` a `registry:` spec
(creating the index if needed): an **Active** table and a **Closed** table of
the status files, by `stage`, newest first. From then on `brain registry` and
`brain maintain` keep the tables current; write the fields, never the rows.
It adds the spec only when the result reads back as the index's own
frontmatter plus the spec. An index written as a flow mapping, or ending in a
YAML `...` line, is refused and left as it is: add the `registry:` block by
hand. So is a path that leaves the brain root.

Two audit checks (category `jobs-stage`, info) flag a `status.md` without a
`stage`, and one still `researching` whose `updated` is over 60 days old.

> **Relocating the dir.** Set `opportunitiesDir` in the module's config block —
> the manifest's `setup()` derives the `opportunity` taxonomy dir from it, so
> the CLI's write target and path→type inference move together. No separate
> taxonomy override needed.

### Index-sync rule

The module contributes the dir anchor `status.md`, so a wiki-link to an
opportunity directory (`[[career/opportunities/phaeacians]]`) resolves to that dir's
`status.md`.

### Cron

Advisory schedule (consumed by container entrypoints / `brain doctor`):
`scrape` daily at 06:00 — `jobs scrape`, following the effective module settings
just like a manual scrape. Scheduling adds no boards outside that selection.
Selected browser boards get Chrome automatically; a host without a usable
browser loses those boards rather than the whole scrape. Existing user-authored
schedules are not rewritten.

## Scoring settings

Scoring is **not** hard-coded. It is driven by the YAML frontmatter of the
markdown file named by `criteria` until you explicitly move it to
`settings/jobs.json.scoring`. The criteria file retains your prose.
Copy [`docs/criteria-template.md`](./docs/criteria-template.md) to that path and
edit the legacy `scoring:` block, or preview and move it with
`brain module settings jobs --migrate --preview --json` followed by
`--migrate --revision <preview-revision> --json`. Settings → Modules → Jobs
edits the complete scoring format and sources through validated JSON saves.
Score breakdowns are keyed by **your** group names.

```yaml
scoring:
  groups:                       # each contributes up to `weight` points
    - name: distributed-systems # becomes a key in the score breakdown
      weight: 25
      match: all                # "all" (title+desc+tags+location, default) | "title"
      titleBoost: 1.2           # optional: multiply a tier's points on a title match
      tiers:                    # graded lists, strongest first; best match wins
        - points: 25
          keywords: [distributed systems, consensus]
        - points: 15
          keywords: [scalability, microservices]
    - name: seniority
      weight: 15
      match: title
      keywords: [staff, principal, lead]   # flat list => full weight on any match
  location:                     # word-boundary matched ("uk"/"eu" stay safe)
    weight: 20
    preferred: [remote, europe, worldwide] # any match => full weight
    excluded:  [us only, united states only] # any match => location scores 0
  excludeTitles: [sales, recruiter]        # title match => whole job scores 0
  compensationBenchmark: 15000000          # optional; EUR minor units (cents), annual
  compensationWeight: 10
  queueThreshold: 60            # score >= => queued for review
  dismissThreshold: 35          # score <  => auto-dismissed
```

Scoring algorithm: for each group, the best matching tier's points (clamped to
`weight`) are added; the location dimension adds its `weight` for a preferred
marker (or 0 if an excluded marker matches); the compensation dimension compares
`salary_max` (normalized to EUR cents on ingest) to the benchmark. An
`excludeTitles` hit zeroes the whole job. `total` is the sum of all dimensions.

## Config schema

| Key                | Type       | Default                                                     | Meaning                                      |
| ------------------ | ---------- | ----------------------------------------------------------- | -------------------------------------------- |
| `criteria`         | `string`   | *(required)*                                                | Path to the scoring criteria markdown file.  |
| `opportunitiesDir` | `string`   | `career/opportunities`                                      | Where `scaffold` writes opportunity dirs.    |
| `boards`           | `string[]` | `["remoteok", "weworkremotely", "workingnomads", "remotelyde"]` | Boards scraped when no source is given.      |
| `queries`          | `string[]` | `["software engineer", "backend engineer", "platform …"]`   | Search terms for query-driven boards.        |
| `dbPath`           | `string?`  | `<root>/jobs.db`                                             | Jobs database location (gitignore it).       |

When `boards` is omitted from both brain config and `settings/jobs.json`, jobs
selects the four curated boards above. Each board's declaration owns its default
on/off state and any caveat; the schema, settings choices and direct
`runScrape()` fallback derive from that policy. Browser-dependent, rate-limited
and robots-restricted boards stay off by default.

An explicit brain config selection replaces those defaults. An explicit
`boards` array in `settings/jobs.json` replaces the brain config selection;
JSON that omits `boards` preserves it. The CLI and settings API read the same
validated effective settings. An explicit empty array selects nothing:
`settings/jobs.json` containing `{"boards": []}` overrides even a nonempty
TypeScript selection. Plain manual and scheduled scrapes report “no boards
selected”, succeed and invoke no adapters or network requests; their existing
JSON report contains empty `sources` and zero totals. Existing jobs are left
alone. Use `brain module settings jobs --set 'boards=[]'` to save that choice.

Unknown or retired names are errors, even beside valid names. Settings saves
validate before writing and create no commit when rejected; hand-edited JSON
and TypeScript selections receive the same validation at load time. Diagnostics
name the offending entries and valid choices, with a specific explanation for
retired boards. Invalid loaded settings can block other module commands until
corrected. An invalid selection never partially runs or substitutes defaults.

No existing TypeScript configuration is moved
automatically. See the [board-default decision](../../docs/decisions/jobs-board-defaults.md)
for the rationale and [module settings](../../docs/modules.md#editable-module-settings)
for the shared settings workflow.

## MCP tools

Available in 0.40.0+, `jobs_review` reads the review queue through `brain mcp`.
It calls the same validated operation as `brain jobs review --json`, using
this module's configured `dbPath`. Missing databases yield `{ jobs: [] }`
without creating a file. Existing databases are opened read-only, as by
`brain jobs review`, `search`, `show`, `stats` and `open`: no journal-mode
change and no schema migration, so the tool works on a read-only file or
mount; the writing commands (`scrape`, `score`, `decide`, `gc`) migrate. A
WAL database whose `-shm` index cannot be created there is read as immutable
when no `-wal` holds unmerged content, and refused when one does. The tool
reaches no external service.

| Input | Default | Meaning |
| --- | --- | --- |
| `status` | `queued` | `pending`, `queued`, `interested`, `starred`, `dismissed`, `archived`, `applied`, or `all`. |
| `min_score` | Unset | Inclusive minimum relevance score. |
| `limit` | `20` | Positive integer; values above 50 are clamped to 50. |
| `source` | Unset | One of `remoteok`, `remotive`, `weworkremotely`, `workingnomads`, `builtin`, `nodesk`, `simplyhired`, `jobgether`, `dice`, `remotelyde`. |

The strict result is `{ jobs: JobSummary[] }`, ordered by descending relevance
then publication date, excluding duplicates. Each summary contains `id`,
`title`, `company`, `location`, `remote_type`, `salary_raw`, `salary_min`,
`salary_max`, `salary_currency`, `source`, `published_at`, `review_status`,
`relevance_score`, `tags`, and `url`. The location, remote type, salary fields,
publication date and URL may be null. Tags are a string array; absent or
invalid stored tags become `[]`. Full descriptions are omitted. Stored source
labels include historical retired boards; the source input filter accepts
only the current boards listed above.

Salary bounds are **annual EUR cents**, including annualized hourly listings.
`salary_currency` retains the source listing's currency label; it does not
change the denomination of those normalized bounds. Conversion uses the
configured rates or the documented fallback rates on ingest.

`readOnlyHint: true` and `openWorldHint: false` are client hints. Backend
permission policy remains separate. This module owns the supported name,
schemas and behavior under the shared [integration contract](../../docs/integration-contract/mcp.md#module-tools):
additions ship in a minor; breaking changes need the project's ruling and
versioning procedure.

## CLI

```
brain jobs scrape [sources...]   # configured boards (--all for every API board,
                                 #   --browser to add the Chrome boards)
brain jobs score                 # score unscored jobs + classify (--rescore for all)
brain jobs triage                # interactive one-at-a-time review (TTY)
brain jobs review                # list the review queue
brain jobs stats                 # database + adapter-health stats
brain jobs scaffold <id>         # create an opportunity dir from a job
brain jobs lifecycle             # preview and apply a confirmed event, or request advice
brain jobs pipeline              # give the opportunities' _index.md its registry
                                 #   spec and regenerate it
brain jobs show|open|decide|search|gc …
```

`brain jobs search <query> [--limit <n>]` defaults to 20 results. An explicit
limit must be a positive safe integer; a missing or invalid value is refused
with usage guidance before opening the jobs database. `--json` returns
`{ query, results }` in full-text search order.

### Boards that need a browser

`builtin`, `nodesk` and `dice` are client-rendered, so they are scraped through
headless Chrome. They are ordinary sources: the adapter declares `needsBrowser`
and the runner supplies a browser when one of the selected boards wants it.
There is no second pass and no second pipeline — these two flags just select
sources.

| Invocation                        | Runs                                        |
| --------------------------------- | ------------------------------------------- |
| `brain jobs scrape`               | the configured boards                       |
| `brain jobs scrape --all`         | every board                                 |
| `brain jobs scrape --browser`     | the configured boards **plus** the browser ones |
| `brain jobs scrape --browser-only`| only the browser ones                       |

Chrome comes from `@schlessera/brain-scrape`, which launches and owns it — the
old requirement to start Chrome yourself on port 9222 is gone. Install the
optional peer `puppeteer-core` and have a Chrome or Chromium on the host; set
`SCRAPE_CHROME_PATH` if it is somewhere unusual, or `SCRAPE_CHROME_URL`
(or the legacy `CHROME_CDP_URL`) to attach to an instance you already run. With
no usable browser, those boards report it and every other board still lands.

All ten boards implement `SiteAdapter<RawJob>` and production uses the shared
`runAdapters` runner in selection order. `JobAdapter` composes source, tier and
detail-page metadata onto that lifecycle. Enrichment and persistence stay here;
there is no separate bind/runner path. For embedding migrations, see
[the adapter guide](../scrape/README.md#pre-10-migration).

Scraping goes through the shared client, so every board obeys `robots.txt`,
honours `Crawl-delay`, and identifies itself honestly. See
[@schlessera/brain-scrape](../scrape/README.md).

`runScrape()`, exported from the package root, is the direct library fallback
for a host that runs a scrape in its own process rather than through
`brain jobs scrape` or the MCP tools. It takes the jobs database path and the
same choices the CLI resolves (`sources`, `queries`, `scoringConfig`,
`incremental`, `dryRun`, rates and enrichment bounds) and resolves to the
`ScrapeReport` described below. Omitting `sources` selects every board
enabled by default.

## What a scrape reports

A board that parsed nothing used to look exactly like a board that had nothing
to offer: both said `0 found, 0 errors`. So a run reports a **state** per board
as well as a count, in the summary and in `--json`:

| State | What it means |
| --- | --- |
| `ok` | Rows came out. Pages that drifted are still listed in `errors`, so this does not mean "no errors". |
| `empty` | **Every** page the board attempted came back readable, and said **in the board's own terms** that it holds no postings. One page that failed, or that was not recognised, denies the board this. The only zero-row state allowed to carry no errors. |
| `unparseable` | A page arrived, did not say it was empty, and yielded nothing: selector drift, a challenge page, or markup from another site. |
| `not_run` | Nothing readable arrived at all — never invoked, or every page failed before a body could be parsed (a `robots.txt` refusal, an HTTP 410, no Chrome). |

A board may only claim `empty` from a positive signal: an API answering with
its own envelope and an empty record list, a feed with a channel and no item
markup at all. The signal has to be the harder question: a body that merely
parses as JSON, or a channel element on its own, is satisfied by a maintenance
page and by a full feed whose items can no longer be read.
A board with no way to prove its own empty state — the HTML listings, and the
three browser boards, none of which has a captured no-results marker — reports a
served page it read nothing off as `unparseable` instead. That direction is
deliberate: a false alarm costs one look at a fixture, and the silence it
replaces went unnoticed for months.

A posting a feed sent without an id, title or company cannot be stored. It is
left out of `jobs_found`, and the board's `errors` name each missing field with
its count. A search card with no company is stored as `Unknown` and counted the
same way. A date that cannot be read is left off its posting and counted too.
A posting with any other field of the wrong type is left out and counted.
None of these moves the board's status.

A salary range on a card is stored as annual bounds only when the text is
dollar pay. Another currency gives no salary at all, and figures that may not
be the pay keep their text with no bounds. That includes a range followed by
words the parser does not know, such as `(signing bonus)`, and two figures for
different periods.

The same judgement is recorded in the jobs database: `ok` and `empty` are logged
as `completed`, `unparseable` and `not_run` as `failed`, so a board that could
not be read stops advancing its cursor. The exact `--json` shape is in
[the integration contract](../../docs/integration-contract.md).

## Descriptions and detail pages

Scoring reads a job's description, and five boards publish none on their
listings: `nodesk`, `simplyhired`, `dice`, `jobgether` and most `remotelyde`
cards. A featured `remotelyde` card has a short teaser, which is kept as its
description. For the other rows, a scrape follows the job to its own page on
the board and takes the description from the `JobPosting` structured data
there. It fetches only rows that have no description yet, so a feed's
description is never replaced and a row described by an earlier run is not
fetched again. `builtin` reads its descriptions off its own listing's
structured data and needs no detail page.

A description is stored as text, for search and scoring: tags are removed and
each HTML entity is decoded once. An unknown entity stays as written.

When a job is listed again, a description in the listing replaces the stored
one. A description taken from a job page stays as it was first stored.

Only the board's own page for a job is followed: its `source_url`, and only on
the hosts the adapter names for its job pages, never an apply link on another
site. Every detail request goes through the same client and `--proxy` as the
listings, so robots.txt and per-host pacing apply to it: 2 s between detail
requests to one host, more where a board asks. A retry is paced the same way,
and a redirect is followed one hop at a time, each hop checked against its own
site's robots.txt and paced for its own host. A row whose
description arrives on a later run is scored again, and an automatic
queue or dismiss decision on it is reconsidered. A decision you made is kept.
The `enrichment` config bounds it:

- `concurrency` (default 4): detail requests in flight at once, across every
  board in the run.
- `maxDetailPages` (default 100): detail pages one run fetches at most, dealt
  out across boards in turn. `0` turns enrichment off.

Nothing is dropped silently. Each board's row in the scrape report counts
`jobs_enriched`, `enrichment_failed` (a page that failed, or carried no
description) and `enrichment_truncated` (rows the cap left out). Failures and
truncation also get a line in the board's `errors`. A row whose detail page fails is still stored, without a
description. `builtin` and the four feed boards have no detail page to follow,
so a row their listing did not describe gets no request: the board's `errors`
say how many `jobs stored without a description`. A row described by an earlier
run is not counted.

## Boards & sources

Full-feed / category boards (no browser, enabled by default): `remoteok`,
`weworkremotely`, `workingnomads`, `remotelyde`.
Query-driven or JS-heavy boards (may need `--proxy` or `--browser`): `simplyhired`,
`jobgether`, `builtin`, `nodesk`, `dice`.

Not enabled by default, and not usable without the site's permission:
`remotive`. Its `robots.txt` disallows `/api/*`, which is the only path the
adapter fetches, so the scraper refuses every request. The adapter is kept for
anyone who has that permission.

Retired: `remoteineurope`. Its domain now redirects every page to We Work
Remotely, which is already scraped as `weworkremotely`. A scrape that names it
is refused with that reason and valid choices. A `boards` config that names it
fails shared validation; remove it or select `weworkremotely` explicitly.

## ⚠️ Scraping & Terms of Service

This module fetches public job listings for **personal research**. Scraping may
violate a site's Terms of Service, and sites can rate-limit or block requests.
Before scraping a board:

- Review its **Terms of Service** and **`robots.txt`** and respect them.
- Keep request volume low; the built-in per-domain rate limiter is a courtesy,
  not a substitute for reading the ToS.
- Prefer official APIs/feeds where a board offers them.

**You are responsible for how you use these scrapers.** They are provided as-is,
with no warranty, for individual use.

## Environment

Every variable this package reads, and what happens when it is unset. This
table is generated from the package's env chokepoint — the single file allowed
to touch `process.env`.

<!-- env:begin -->

| Variable | What it controls | Unset |
| --- | --- | --- |
| `CHROME_CDP_URL` | Legacy alias for SCRAPE_CHROME_URL: the DevTools endpoint of an already-running Chrome used for browser-only boards. Kept so an existing deployment keeps working; SCRAPE_CHROME_URL wins when both are set. Unreachable or absent Chrome downgrades the browser boards and leaves the rest of the scrape alone. | — |

Generated from `packages/module-jobs/src/config/env.ts` by `bun run env-docs`. Edit the descriptor, not this table.
<!-- env:end -->
