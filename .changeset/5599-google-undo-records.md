---
"@schlessera/brain-common": patch
"@schlessera/brain-ui-server": minor
---

Gmail undo records read one way and name an undo as an undo (#5599). An approval answer an owner's Undo click chose that never left is now recorded as a turn's is: the `google_call` audit keeps `answeredBy` `undo` with `withheld: true`, no choice and why, instead of `none`; lines recorded before still read. A record that names a key twice, which `JSON.parse` and SQLite read two ways, is now refused where host start's settlement, the CLI's and the undo decide on it: the CLI's settlement of an interrupted write keeps it unknown and as stored, set aside as unreadable, as host start does, and a confirmed one is neither offered nor run as an undo, refusing `record_unreadable` with nothing sent. An interrupted undo whose record host start kept as stored is named an undo in the host log ("interrupted Gmail undo"), listed with `cause: "undo"` among the chat's changes that may have happened, and refused as an undo that may have run (`undo_outcome_unknown`). brain-common's `internal/google-ledger` adds `namesAKeyTwice`.
