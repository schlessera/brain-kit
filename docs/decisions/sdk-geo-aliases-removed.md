# Geo aliases leave the SDK

**Decided 2026-10-09 by the maintainer**
([geo A on #1374](https://github.com/schlessera/brain-kit/issues/1374#issuecomment-6088284694)),
implemented in #2770. Supersedes the compatibility-export part of
[shared geo ownership](geo-operations.md).

## The decision

`@schlessera/brain-ui-sdk/server` re-exported 12 functions and constants, 8
types and the geo configuration schema from `@schlessera/brain-geo`. They are
removed without deprecated aliases. Consumers import them from the geo package.
Before 1.0 this breaking change ships in a minor.

Two public homes for one name meant two places to document and version it, and
the SDK's API report changed whenever geo's did.

## What the SDK keeps

| Use                                                                                   | Why it is not an alias                                   |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Track types in the wire protocol (`TrackFileView`, `packages/ui-sdk/src/protocol.ts`) | The SDK defines its own shapes from them                 |
| `reverseGeocode` (`packages/ui-sdk/src/server/reverse-geocode.ts`)                    | It adapts the geo client to the location bridge's result |

So the SDK still depends on geo. A test refuses any value the server entry
shares with geo ("the server entry repeats no geo export",
`packages/ui-sdk/tests/geo-aliases.test.ts`).

## Consequences

- The [migration table](../integration-contract/package-api.md#geo-names-left-the-sdk-server-entry-2770)
  lists every removed import and its replacement.
- UI server and UI kit import geo directly. Geometry, requests and results are
  unchanged.
