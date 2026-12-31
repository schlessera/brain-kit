# Module authoring stabilizes as one API

The maintainer chose A on [#343 question 4](https://github.com/schlessera/brain-kit/issues/343)
on 2026-09-28 and selected the [module helper entry](https://github.com/schlessera/brain-kit/issues/537)
on 2026-10-09. The [authoring contract](../integration-contract/package-api.md#module-authoring)
is experimental until 1.0, then stable under [contract versioning](contract-versioning.md).
This sets no release date.

A module author relies on more than the identity function. A schema can turn
a user's input into a different type, setup can derive a taxonomy from that
value, and commands and hygiene checks depend on receiving the same parsed
configuration. Changing validation order can break a module even when every
TypeScript signature still compiles. The promise therefore covers load-time
registration and all types reached through supported entries, following the
[public export boundary](public-export-boundary.md).

Keeping modules indefinitely experimental would leave external authors
without the guarantees that first-party callers exercise together in this
repository. Splitting manifests, callbacks and helpers into stability tiers
would offer little protection. A command that can still register but can no
longer write its document safely is still broken. The supported helper entry
lets authors use core's file operations without depending on its internal
barrel. [Bound query results](index-query-api.md) do the same for hygiene
checks without exposing the database.

[JSON settings](supported-inputs.md) feed the existing validator before setup.
[Module MCP tools](module-mcp-tools.md) add optional contributions whose
handlers receive the validated configuration. Neither requires a second
configuration path or runtime unloading. Compatible optional contributions
can follow in minors. A module's published tools and user inputs keep their
existing compatibility rules independently of the authoring API's status.
