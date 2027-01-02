# Protocol and tool-contract names have one SDK entry

**Decided 2026-10-22 by the maintainer**
([option A on #2529](https://github.com/schlessera/brain-kit/issues/2529)),
implemented in #2529. Amends [the public export boundary](public-export-boundary.md).

## The question

The boundary ruling made the protocol public in full but did not say from how
many entries. It was reachable from four (`.`, `/protocol`, `/client`,
`/server`) and the tool contracts from three, so each new protocol name was
four public additions and first-party code imported one name by four paths.

## The decision

- Protocol names come from `@schlessera/brain-ui-sdk/protocol`, tool-contract
  names from `/tool-contracts`, and runtime schemas from `/schemas`.
- The root, `/client` and `/server` entries repeat neither module. The five
  `export *` lines are gone, with no deprecated alias. This is an approved
  breaking change before 1.0.
- Everything else those three entries export stays where it is.

## Why not keep the aliases

A type imported by either path is the same type, so the aliases cost nothing at
runtime. They cost review: 2,977 of the SDK's export rows were repeats, and a
real addition was hard to see among them. Keeping the root alias alone would
leave two answers to "where do I import this from".

## Consequences

- `/server` still exports four subscription sign-in names by name
  (`subscriptionAuthAction` and its type and texts, `packages/ui-sdk/src/server/index.ts`).
  They were never part of the repeated modules, so this ruling leaves them.
- The surface test in `tests/api-surface.test.ts` refuses a repeat of either
  module on those entries, and the packed consumers check the published build.
- Which HTTP payload types are public is a separate question (#2533).
