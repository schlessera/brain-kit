# HTTP payload types have one home

**Decided 2026-10-22 by the maintainer**
(option A twice on [#2533](https://github.com/schlessera/brain-kit/issues/2533)),
implemented in #2533. Amends [the public export boundary](public-export-boundary.md)
and [contract versioning](contract-versioning.md).

## The question

The search and statistics payloads were declared in the SDK, the server and the
React client, and the copies disagreed: the SDK's `BrainStats` lacked half the
fields the route sends. Nothing compared them. The protocol module, a machine
contract, also held payloads of routes the HTTP guide calls internal.

## The decision

1. **Supported payloads** live in `@schlessera/brain-ui-sdk/http`. The server
   and the client import them from there.
2. **Payloads only internal routes use** live in
   `packages/ui-sdk/src/internal-http.ts` and are exported from `/internal`
   (server) and `/internal/client` (browser), as types.
3. **A type a public signature reaches stays public**, whatever its route is.

## How the names were sorted

Every graph, activity and file-manager type was checked against the public
signatures in `api-report/`.

| Group | Reached by | Result |
| --- | --- | --- |
| seven graph types; file tree, entry, resolve and wikilink types | no public signature | internal |
| file content types and size limits; activity runs, rollups, statistics | supported routes | stay on `/protocol` |
| activity digest, action digest and intent types | `BrainApi` | stay on `/protocol` |
| pricing, pi sign-in, skill and web-search types | `BrainApi` | public by reach before; now named on `/http` |

The last group had no SDK declaration. An internal home would have hidden part
of `BrainApi`'s supported result types from the API report.

## Consequences

- The SDK does not depend on the optional CLI package. `BrainStats` restates its
  shape, and `packages/ui-react/tests/http-types.test-d.ts` fails to compile
  when the CLI, the SDK, the server and the client disagree.
- The pi package keeps its own public sign-in types, because an extension cannot
  import private entries. The same type test compares them.
- `BrainStatsHistory` types the fields a consumer draws; the route passes the
  rest through.
- Other supported payloads already on `/protocol` stay there. This ruling does
  not move them.
- No response body and no route classification changes.
