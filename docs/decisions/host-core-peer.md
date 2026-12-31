# A host checks the optional core peer per operation

[The maintainer selected A on #2488](https://github.com/schlessera/brain-kit/issues/2488#issuecomment-6329653843)
on 2026-10-22. This amends [the query-only package decision](index-query-api.md#package-access--lazy-optional-core-peer-2026-10-03).
The optional edge goes from the UI server to core. Their product groups
stay separate under the [public export boundary](public-export-boundary.md).

## Why a range per feature

The original graph and vocabulary check could admit a release that lacks
storage operations or ignores a scratch protection option. Eight runtime
loads of the internal barrel and a separate site-permission load had no
compatibility check at all. The releases have different boundaries.

| Feature                 | Evidence for the lower bound                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Graph and voice         | [0.39.0](https://github.com/schlessera/brain-kit/blob/daacdf89bb6bd65612536182c85802f74af0bbb7/packages/core/package.json) has no query entry. [0.40.0](https://github.com/schlessera/brain-kit/blob/1d1fcc72a7e06352e8b5ee020b3910864babc5db/packages/core/src/queries/index.ts) has all six reads. Through [0.43.1](https://github.com/schlessera/brain-kit/blob/f691c5b62a0ffcca67bedfee0be6557631d0930d/packages/core/src/queries/snapshot.ts) they open `<brainPath>/brain.db`. [0.44.0](https://github.com/schlessera/brain-kit/blob/a84d9bfbcb4e608b504aa0a9feb1144ad9a0b77e/packages/core/src/queries/snapshot.ts) opens `.brain-index/brain.db`. |
| Mask and markup cleanup | The module entry arrived in [0.41.0](https://github.com/schlessera/brain-kit/blob/378974da5a15c378459659cadc72cf91846b7e49/packages/core/src/lib/scratch.ts). [0.42.0](https://github.com/schlessera/brain-kit/blob/7bb7e0ccb0fd660bbdd6019773951ad54d205b38/packages/core/src/lib/scratch.ts) honors both `pinnedPaths` and `protectedPaths`. Checking only that `pruneScratch` exists would miss this difference.                                                                                                                                                                                                                                       |
| Storage                 | [0.43.1](https://github.com/schlessera/brain-kit/blob/f691c5b62a0ffcca67bedfee0be6557631d0930d/packages/core/package.json) lacks the entry. [0.44.0 storage](https://github.com/schlessera/brain-kit/blob/a84d9bfbcb4e608b504aa0a9feb1144ad9a0b77e/packages/core/src/storage.ts) includes inventory, attachment operations and facts. Its [query entry](https://github.com/schlessera/brain-kit/blob/a84d9bfbcb4e608b504aa0a9feb1144ad9a0b77e/packages/core/src/queries/index.ts) adds reference evidence.                                                                                                                                                |
| Other host operations   | [Published 0.46.0](https://github.com/schlessera/brain-kit/blob/1a8615f41f782280889034b5f56a61afe092767d/packages/core/package.json) has no `./host`. The first source and tarball builds of the new entry carry that same pre-versioning manifest. Require at least that baseline **and** the actual entry with all requested functions. The first release containing it must be a minor addition.                                                                                                                                                                                                                                                       |

Every range excludes 1.x pending qualification. One resolver (`resolveCore`,
`packages/ui-server/src/core-peer.ts`) checks the identity, version and
ownership of the actual resolved entry. It checks each requested function
before use. Storage readers additionally exclude installations inside
content, and isolated readers retain their process boundary.

## Readers older than the index move

The range accepted since #697 starts at 0.40.0, and 0.44.0 moved the index.
Handing an older reader the brain root made it miss the current index or
serve a stale root-level copy. Those releases are published and use
`brainPath` only to open `brain.db`, so the server passes them the index
directory instead (`atIndexLocation`, `packages/ui-server/src/core-queries.ts`).
The accepted range is unchanged.

This fixes where they read, not what they can read. They accept layouts up to
15 and report a newer one as `incompatible_index`, like 0.44.0 does. Raising
the minimum to 0.44.0 would drop the adapter but narrow a published range,
which needs its own ruling.

## Alternatives

An exact lockstep requirement would disable working older graph and voice
installs. Allowing an exception for private imports would tie the host to
unversioned implementation details across product groups. Publishing the
barrel would expose native handles, the job store and CLI recovery controls
to ordinary consumers. Instead the [host entry](../integration-contract/package-api.md#host-operations)
provides the concrete missing operations. Core opens and closes its own
database. The host still owns credentials, worker isolation and authorizing
writes. This amendment leaves the separate SQL migration decision intact.
