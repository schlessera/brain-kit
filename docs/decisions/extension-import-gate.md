# Extensions import public entries only, and lint enforces it

**Decided 2026-10-09, 2026-10-24 and 2026-12-30 by the maintainer**
([#1345](https://github.com/schlessera/brain-kit/issues/1345),
[#1400](https://github.com/schlessera/brain-kit/issues/1400)), implemented in
#1400. Amends [the public export boundary](public-export-boundary.md).

## The decision

`packages/module-*` and `packages/ui-backend-*` are extension packages. Their
source uses every other package through its public entries. A first-party
extension then proves that a third party can build the same thing, instead of
bypassing the seam.

Private `/internal` entries are for packages that are one product split for
packaging: core with geo and render-template; and ui-react, ui-sdk, ui-kit and
ui-server.

**One exception.** `@schlessera/brain-common` is internal shared infrastructure.
Every package may import the `./internal/*` entries its manifest exports. That
makes no compatibility promise and creates no supported extension seam: the
frontmatter parser, for example, is there because the repository requires one
cache-free parser ([frontmatter parsing](frontmatter-parsing.md)). A path the
manifest does not export is refused too.

## How it is enforced

`bun run lint` runs `scripts/checks/check-extension-imports.ts`. In extension
source it refuses any string literal that names `@schlessera/<package>/internal`
or a path below it. Checking literals rather than import statements covers
static, type-only and dynamic imports, re-exports, import types and `require`
in one rule. The gate fails if either family has no files to check.

A package's tests may use its own internals, so the gate reads `src/` only.

## When the gate refuses an import

- If something else uses the helper too, export it from its owning package as
  `@experimental`, with the contract entry and a minor changeset.
- If nothing else uses it, move it into the extension.

[The last private helpers extensions imported](extension-public-imports.md)
classifies the 41 names this rule was first applied to.

## What was rejected

- An exception for the host runtime. It would leave a third-party backend
  without the entries the shipped backends rely on.
- A list of permitted private imports to shrink over time. The migration removed
  them all, so nothing needs to be listed.
