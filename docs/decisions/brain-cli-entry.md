# One entry that resolves core's CLI

**Decided 2026-12-30 by the maintainer** on
[#1398](https://github.com/schlessera/brain-kit/issues/1398): the experimental
entry is allowed, for launching a subprocess only. Applies
[the last private helpers extensions imported](extension-public-imports.md) and
the contract rule that an additive change ships in a minor.

## The problem

Pi's brain reads run core's `brain` command and `brain mcp` as children. The
backend found the program through the `bin` in core's manifest, which names
`dist/cli/brain.js`. Under Bun, every other core import resolves to `src/`.

- A source checkout that was never built has no such file. Every search,
  document part and context call failed.
- A checkout with an old build ran that build beside current source.

A published package has both, so an installation was not affected.

## The decision

`@schlessera/brain/cli` is an entry with the same conditions as every other:
`bun` is the source, `default` the build. A process that starts the CLI resolves
it (`brainCliEntry`, `packages/ui-backend-pi/src/brain-process.ts`).

- It exports no names. It is the program behind `bin`, not an operations API:
  the supported behaviour is the CLI and MCP contracts, unchanged. #1398 rules
  out a new in-process operations API, and this is not one.
- It is for launching a subprocess only: resolve it and run `brain` or
  `brain mcp` as a child. Importing it runs the CLI and can exit the calling
  process.
- `bin` keeps naming the build, so an installed `brain` starts as before.

## Not chosen

- **Fall back to `src/cli/brain.ts` when the build is missing.** An extension
  would depend on core's file layout, and an old build would still win.
- **Point `bin` at the source, or at a launcher that picks one.** That changes
  how every installed command starts, and the source starts more slowly.
- **Build core before the tests.** It hides the fault, which a person running
  the host from source would still meet.
