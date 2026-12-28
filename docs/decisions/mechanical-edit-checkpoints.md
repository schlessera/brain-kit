# Mechanical-edit acknowledgements recover through the last committed sync checkpoint

The maintainer chose database writes with sync checkpoints, union by exact
identity and explicit revoke-wins tombstones on 2026-10-10
([#1392](https://github.com/schlessera/brain-kit/issues/1392)).

A mechanical edit can legitimately leave a document's `updated` unchanged.
Acknowledging it suppresses a silent-edit finding. It grants no permission
and records no completed content review. Repeating the warning after a clone
or rebuild costs attention. A date on one machine cannot identify the bytes
another machine checked out, and two different edits can share a date.

Keep accepts and revocations in `brain.db` during normal use. Sync takes a
consistent snapshot and commits the operations in
[`.brain-cache/mtime-acknowledgements.json`](../integration-contract/cli.md#mechanical-edit-checkpoints).
Writing the file on every acknowledgement would dirty the content tree on
each local action. Backing up the whole index would couple recovery to a
particular schema and copy data already recoverable from the documents.

The checkpoint names paths and content hashes, which can be private. Two rules
keep it within boundaries that already exist. It is in `.brain-cache/`,
because a hosted turn that may not see every folder already reads that
directory as empty. A loose file at the root would need a mask of its own,
which an atomic replacement of the file detaches. And sync publishes an
operation only for content `HEAD` already tracks, or to follow an operation
already published. The index also covers gitignored Markdown, and committing
its path or hash would disclose what the owner kept out of Git. Those
acknowledgements stay local and are lost with the database.

**This is the only exception to the disposable-index rule.** Erasing the
database can lose accepts, revocations and causal information recorded after
the last committed checkpoint. A warning can return, or a previous acceptance
can apply again if its revocation was lost. A local commit protects this
clone. Another clone can recover only what reached its remote. All other
indexed state stays fully regenerable. Markdown remains authoritative.

Union the operations for each exact repository-relative path and content
hash. A missing entry conveys no information. Treating deletion as revocation
would allow a stale replica to resurrect an acceptance. Instead, keep each
revocation's unique ID indefinitely. An acceptance must identify every
revocation it observed. An unobserved revoke wins, including against a
concurrent accept, and an intentional acceptance after observing all revokes
can restore acceptance. Clocks play no role. A different hash simply does
not match. Neither housekeeping nor age removes tombstones, and the protocol
needs no registry of replicas for compaction.
