---
"@schlessera/brain-ui-server": minor
---

The journal scrub now also reads its quarantine directory, so files that a restored older ledger does not know are charged again. A refused move or directory sync stays with its own file while the others are handled, a charge whose file is gone in both places is released, a place that cannot be read never causes a second charge, and a charge given up after a failed write is released by idle maintenance instead of at the next start.
