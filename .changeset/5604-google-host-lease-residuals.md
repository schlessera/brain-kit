---
"@schlessera/brain-ui-server": minor
---

A running host leaves the Google state of another running host alone in three more places (#5604). A read answer still waiting to be chosen now names the host that asked for it, and a host start deletes only the waiting answers of a host whose lease ran out or that names none (an answer recorded before this release); the start removes them, and stopped hosts' read grants, only once it holds its own lease. A running host's own check of its session allowances and read grants, run before each grant and reservation, drops another host's only once that host's lease ran out. A send card's lock holds its draft against every running host: another host's send card answers `draft_locked`, and a save or delete of the draft on another host refuses `draft_locked` as on the lock's own host, while a lock whose host's lease ran out is replaced as before. `createGoogleReadGrants` takes an optional `hostEpoch` (additive): the host whose answers it records.
