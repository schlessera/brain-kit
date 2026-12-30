# The shared worker toolkit lives on the host runtime

> **2026-12-30:** the names one extension shares with a home package or the
> host are public too ([the ruling](extension-public-imports.md)).

**Decided 2026-10-22 by the maintainer**
([option A on #2489](https://github.com/schlessera/brain-kit/issues/2489#issuecomment-6329774920)),
implemented in #2489. Amends [the backend-authoring toolkit](backend-authoring-toolkit.md)
and [the public export boundary](public-export-boundary.md). The package and
its name follow [the package split](daemon-rule-package-split.md).

## The decision

A helper both shipped backends import is public, wherever it lives. For
running an agent in the host's Linux worker that home is
`@schlessera/brain-host-runtime`, `@experimental` until 1.0:

- the ordinary entry has what host-side backend code needs: the sandbox, the
  launch, output staging, turn temp, limits, the inference relay, the
  outward-action gate and native-history removal;
- the lean entry, `@schlessera/brain-host-runtime/worker`, has what code inside
  the worker needs. It loads no launcher, relay or sandbox module, because a
  worker loads it on every boot.

Every type a public signature reaches is exported by name from the same package,
or from the public entry of the SDK where that declares it. None is left on
`/internal` alone. A helper takes any backend's id, not only the shipped ones.

There is no first-party exception. A shared helper found on an `/internal`
entry of the SDK or the host runtime fails
`packages/ui-sdk/tests/backend-toolkit.test.ts`, whichever entry each backend
uses. So does one backend's internal import of a name that has a public home. The SDK does not depend on the host runtime and has no alias for these
names.

## What the inventory held

The October 2026 review found 43 shared names on the SDK's `/internal`. Two,
`handleTurnTemp` and `TurnTempAccess`, were already public; the ruling lists
the other 41. The package split and #5311 made nine of them public: four on
the SDK's `/server` and five on the host runtime. This change adds the
remaining 32, and the names both backends had come to share since then, such as
`launchAgentWorkerAsync`, `createSessionRetirement` and `turnTempLeftovers`.

## Consequences

- The host server keeps importing these names from `/internal`. It is not an
  extension, and the rule is about what a backend author can reach.
- A host-runtime helper that only one backend imports stays on `/internal`.
  The single-backend rule covers the SDK's entries; where these belong is not
  decided here.
- No helper changed its behaviour.
