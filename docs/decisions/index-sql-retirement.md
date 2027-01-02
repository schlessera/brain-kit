# The content-index contract ends at query results

[The maintainer approved the break on #701](https://github.com/schlessera/brain-kit/issues/701#issuecomment-8181830723)
on 2026-12-29 under [#343 Q7](https://github.com/schlessera/brain-kit/issues/343#issuecomment-5865990404)
and the [public export policy](public-export-boundary.md). This supersedes
the temporary direct-read guarantee in the
[query decision](index-query-api.md#conditions-for-retiring-the-sql-promise).

## Why retire the server handles too

Keeping `openBrainDb` and `withBrainDb` would still hand embedders a native
connection, leaving them to interpret the database layout and decide when
to close it. Keeping `BrainDbUnavailableError` and `MIN_BRAIN_SCHEMA_VERSION`
would suggest that a single version floor could establish compatibility.
An index may have the expected version and lack a required structure.

Remove all four exports from the public server entry in a breaking minor
before 1.0. Callers [migrate to core queries](../content-index-queries.md#migrate-a-direct-reader).
Core checks each feature against a short-lived read snapshot and returns
detached values or a typed error. `SCHEMA_VERSION` and existing observed
versions remain diagnostics. The CLI, MCP and HTTP results are unchanged.

## Evidence for retirement

The [query API](https://github.com/schlessera/brain-kit/pull/755) serves
[pi graph and listing](https://github.com/schlessera/brain-kit/pull/760),
[graph and voice](https://github.com/schlessera/brain-kit/pull/1030) and
[root-bound hygiene checks](https://github.com/schlessera/brain-kit/pull/1007).
The [consumer tests](https://github.com/schlessera/brain-kit/pull/1040)
exercise real registrations, skew, concurrent commits and replacement.
[Export curation](https://github.com/schlessera/brain-kit/pull/1052) and
[stats](https://github.com/schlessera/brain-kit/pull/1089) moved the other
native content-index helpers behind internal entries. Neither public
[content template](https://github.com/schlessera/brain-template/tree/5791a0e415703b3b24a83b5933b134bfab04deeb)
nor [hosting template](https://github.com/schlessera/brain-hosting-template/tree/1bc65341285418535a46a382712919e0f3965aea)
contained a content-index SQL reader at the audited commits.

## Publication is a separate check

A host can run the index command without installing core as a peer. It must
still detect a bad publication. The internal probe (`publishedIndexMiss`,
`packages/ui-server/src/brain/client.ts`) checks the file and waits briefly
on locks. Its read-only check (`canReadPublishedIndex`,
`packages/ui-server/src/db/brain-db.ts`) reads metadata and one document
content page when present. Reading only a covering index could miss a
damaged page. These checks do not authorize any feature to read an
unrecognized layout. Query compatibility remains with core.
