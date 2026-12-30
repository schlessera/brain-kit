# Pi owns its web-search configuration

**Decided 2026-10-09 by the maintainer**
([web-search family A](https://github.com/schlessera/brain-kit/issues/1374#issuecomment-6088232828)),
implemented in #1374. Amends [the backend-authoring toolkit](backend-authoring-toolkit.md)
and [the public export boundary](public-export-boundary.md), whose shared
`/internal` list included the web-search helpers.

## The decision

The provider catalog, config path, routing, override, credential and brief
logic for `web-search.json` lives in `@schlessera/brain-backend-pi`. A host
reaches it through one public adapter, `webSearchSettings`
(`packages/ui-backend-pi/src/web-search-settings.ts`), `@experimental` until
1.0. The adapter works on parsed config; the host keeps the HTTP contract, the
file reads and the writes.

The SDK keeps two things, because its prompt composition uses them and no
backend is involved: the public `WebSearchBrief` type and the internal list of
features the host web tools do not offer (`WEB_TOOL_UNAVAILABLE_FEATURES`).

## Why

Only pi has this file. Keeping its meaning in the SDK made pi import the SDK's
`/internal` entry, which an extension must not do, and made every SDK consumer
carry a catalog that one optional backend uses.

## Consequences

- **The host loads the adapter lazily**, through the same path as the backend.
  A host without pi starts and runs as before. Pi configured with a missing or
  older package gets an explicit 503 on the two settings routes, not a guess
  about the file.
- **There is no cache to invalidate.** Each conversation's web tools start a
  new executor process, which reads the host's file at that moment
  (`prepareWebExecutorState`, `packages/ui-backend-pi/src/web-executor.ts`).
  The host's call to an `invalidateExtensionCache` export that pi no longer had
  did nothing, and is deleted with the unused module behind it.
- The host must find the file before any backend is loaded, to protect its
  secrets. `hostWebConfigPath` (`packages/ui-server/src/config/env.ts`)
  resolves the location alone, and a test holds it to the adapter's
  `configPath`.
- Search behavior, provider order, precedence, paths and the file format did
  not change.
