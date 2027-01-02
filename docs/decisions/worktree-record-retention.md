# Decision — how long a removed worktree's record is kept

**Status:** ruled by the maintainer on 2026-11-30 (item 5 of
[#5072](https://github.com/schlessera/brain-kit/issues/5072#issuecomment-7269826984)),
implemented by [#6887](https://github.com/schlessera/brain-kit/issues/6887).
It adds the end of a record's life to the
[managed worktree lifecycle](managed-worktrees.md), which kept every record.

## Ruling

A terminal worktree row (`released` or `expired`) and its cleanup row are
deleted only when every durable reference to them is settled and 30 days have
passed since the worktree became terminal. A row needed for recovery or
ownership is never deleted early.

## What settled means

Each condition names a reader that still needs the row
(`settledWorktrees`, `packages/ui-server/src/brain/reference-worktree-writes.ts`):

- **No generation holds it.** The holder decides who may still write there.
- **Its removal is `reclaimed`.** Until then the row protects the source root it
  was snapshotted from
  (`referenceWorktreeDependents`, `packages/ui-server/src/brain/reference-worktrees.ts`).
  Retained work therefore keeps its record however old it is.
- **It names no baseline and no checkpoint of it is in the ledger.** Recovery
  releases those pool roots by the row.
- **No hygiene finding about it is unresolved.** A dismissed or snoozed finding
  can still return.
- **No receipt of its checkout is `recording` and no restoration is
  `applying`.** Startup recovery settles both. A receipt that cannot be read
  counts as unsettled.

## When the 30 days start

At `released_at` for a released worktree. An expired row stores no time of
expiry, and its last access is not one: a worktree can be found idle long after.
Its removal always finishes at or after its expiry, so the cleanup's
`finished_at` stands in. That can keep a row longer than 30 days, never shorter.

## How it runs

At the end of each reconciliation, at most 100 records at a time, each behind
its worktree's own queue. The deleting transaction reads every condition again.
A failed deletion leaves both rows for the next reconciliation.

Findings, generations and journal receipts are not deleted by this rule, and no
worktree or pool root ever is. A deleted record reads as an unknown worktree.

## Rejected

- **Delete by age alone.** It could free a source root that a worktree whose
  removal failed still shares, or lose the owner of unfinished work.
- **Store a time of expiry.** It needs a migration to save a few days for rows
  whose removal was delayed.
