# SQLite rows are checked by a small column mapper at the read

Decided in [#1367](https://github.com/schlessera/brain-kit/issues/1367) from the
measurements below, for the migrations in
[#1368](https://github.com/schlessera/brain-kit/issues/1368) and
[#1369](https://github.com/schlessera/brain-kit/issues/1369). It applies
[proportionate containment](proportionate-containment.md); it changes no
schema, query result or contract.

## The problem

`db.query(sql).all() as T[]` tells the compiler something nobody checks. SQLite
already refuses a statement that names a column the table does not have. It does
not refuse a NULL or a number where the reader expects text, or a renamed
column behind `SELECT *`. Those flow on as wrong values.

## The decision

A read names its columns in a **row shape** and passes the statement's rows
through it. Row shapes are typed mappers of about a hundred lines, not zod.
**No hot path is exempt.**

```ts
interface DeadlineRow {
  path: string;
  deadline: string | null;
}
const deadlineRow = rowShape<DeadlineRow>("deadline", { path: text, deadline: nullable(text) });

return deadlineRow.all(db.prepare(sql).all(from, to));
```

A shape checks the named columns, returns the same row and ignores columns it
does not name. A mismatch throws `RowShapeError`: the row, the column, what was
expected and the storage type found, never the stored value. The compiler
refuses a shape that disagrees with the row type.

## What was measured

Method: index `packages/core/fixtures/corpus` with `brain index --force`, open
the result read-only, and run four statements shaped like the index and search
reads. Each trial runs a statement four ways, in rotating order: cast only, zod
`object.parse` per row, zod `array(object).parse`, and the mapper. The table
gives the median time each check added per row, over at least 140 trials. The
second size is the same corpus copied 200 times (3,806 documents).
Bun 1.4.2, zod 4.6.5, one Linux host with other work running.

| Read | Rows | Cast, ms | zod per row, ns | zod array, ns | Mapper, ns |
| --- | --- | --- | --- | --- | --- |
| Stored documents, 7 columns (indexing) | 3,806 | 3.15 | 101 | 189 | 58 |
| Links, 3 columns (indexing) | 4,813 | 1.44 | 93 | 78 | 49 |
| Chunks with text, 4 columns | 3,806 | 2.08 | 92 | 78 | 39 |
| Search page, 11 columns | 60 | 0.049 | 132 | 131 | 74 |
| Stored documents, fixture corpus | 25 | 0.023 | 150 | 171 | 149 |
| Search page, fixture corpus | 25 | 0.020 | 164 | 153 | 79 |

In context: a full-text search took 1.8 ms on the fixture corpus and 11.6 ms on
the large one, so checking a page of 60 rows (0.004 ms) is under 0.3% of either. Checking all
3,806 stored documents costs 0.22 ms of a 9.2 s index run.

Setting up is where the two differ. In a fresh process, building 100 row
schemas of six columns and reading one row with each took 28 ms with zod, on
top of 27 ms to load zod, and 1.6 ms with the mapper (median of seven). Every
`brain` command is a fresh process.

## Alternatives rejected

- **zod per row.** Its per-row cost would be acceptable. Its set-up cost is
  not, for a hundred shapes a short command mostly does not use, and hiding
  that behind lazy schemas adds a second mechanism. It also copies every row.
- **zod outside the hot paths and a cast inside them.** Two conventions and a
  list of exemptions to keep, for a saving the table shows is not needed.
- **Check only the first row.** SQLite types values, not columns, so any row
  can hold the NULL. The saving is again not needed.

zod stays the validator for everything that is not a flat row: JSON held in a
column, config, requests and pipe frames.

## The convention

1. Define the shape beside its row type, at module level, from `rowShape`,
   `text`, `number`, `blob`, `nullable` and `oneOf`
   (`export function rowShape`, `packages/common/src/sqlite-rows.ts`). Import
   them from `@schlessera/brain-common/internal/sqlite-rows`.
2. Wrap the call: `.all()` in `shape.all`, `.get()` in `shape.maybe`, a `.get()`
   that always returns a row, such as a count, in `shape.one`, and `.iterate()`
   in `shape.each`. A type argument, as in `db.query<Row, []>(sql)`, is an
   assertion like `as` and is wrapped too.
3. A column is `nullable` when the statement can return NULL for it: the table
   allows it and a writer leaves it empty, or a join or aggregate produces it.
   Correct the row type when it says otherwise. Do not loosen a column to get
   past a failure without finding out who wrote the value.
   `documents.status` and `documents.relevance` are nullable: the listing and its
   output schema answer null for them. The indexer refuses a NULL
   `documents.asset_type`, though the table allows it: an index run would take
   that row for a deleted file.
   The exported `SearchResult` type still says text for both, so internal readers use
   `IndexedResult` (`packages/core/src/lib/types.ts`). Changing the exported type is
   a contract change of its own.
4. Use `oneOf` for a closed set the code branches on. Use `text` for a set that
   users or a later version can extend, such as a document type.
5. Choose what a mismatch stops:
   - **The index** (`brain.db`) is disposable, so a mismatch fails the read.
     `brain index --force` rebuilds it, so that run alone reads past damage
     (`loadDocsForRebuild`, `packages/core/src/lib/indexer/scan.ts`). It keeps
     what no file holds: acknowledgements of silent edits, and asset
     descriptions, whose rows it writes again (`planDamaged`,
     `packages/core/src/lib/indexer/assets.ts`). Text stored as a blob is read
     as the text its bytes spell. What cannot be read is reported or made
     again, never guessed.
   - **Durable host state**: a read of one record fails for that record. A
     guard keeps its existing answer to an unreadable record; the error never
     becomes "absent" or "clean". A list of independent records uses
     `shape.readable`, which leaves out the damaged record and reports it, so
     one record cannot empty a page or stop the host from starting. A pass
     that handles records one at a time catches each record's error and hands
     it to `leaveOut` (`packages/ui-server/src/db/skipped-rows.ts`), with any
     writes for that record in their own transaction, so recovery, expiry and
     notices go on for the others.
     A check that something does not exist yet must account for every damaged
     record. Leaving one out answers "absent" and creates a duplicate. Hygiene
     review asks for a finding's card this way (`hygieneCard`,
     `packages/ui-server/src/inbox/store.ts`). A damaged item is passed over only
     when what is left of it, or the options recorded when it was admitted, shows
     it is not that card. One tied to the finding holds that finding alone. One
     tied to nothing stops the selection. The review then stays active with no
     card, and each later selection and start tries again. Work already recorded
     before the selection, such as an answer, stands (`selectAfter`,
     `packages/ui-server/src/inbox/hygiene-review.ts`).
     A limit counts only the rows the list shows (`readablePage`, same file). A
     damaged row stays where it is until it is repaired, so a limit that
     counted it would hold back the same good rows on every read. The read
     goes on in bounded pages, over one snapshot and in one complete order,
     until the page is full or the rows end.
     A list that chooses rows by whose they are reads the owners leniently
     too: a run whose principal cannot be read reaches nobody.
     Whose a record is comes before what is wrong with it. While that cannot
     be read, one run asked for by its id is answered as a run that never
     existed, to every reader, and the host log names the run and the column
     (`answeredTo`, `packages/ui-server/src/activity/audience.ts`). An error
     there would tell another account that the run exists
     ([#5933](https://github.com/schlessera/brain-kit/issues/5933)). A record
     its reader may see fails with its own error.
     A read whose reader takes it as complete uses `shape.all`: a total, a
     receipt, or a snapshot or change feed that a replica applies. Left out of
     one of those, a record is undercounted or looks deleted. So a
     damaged inbox item or thread still refuses the inbox a client is shown,
     and a damaged reservation still refuses spending, while the server starts
     and works on the rest. A total also refuses when its window holds a row
     whose principal cannot be read, since that row may be the reader's own.
   - **The Activity stream** is the exception among replicas, because its
     format can say that one run is not known. A snapshot of many runs keeps
     each run's rows and floor separately, so it sends every readable run whole
     and names the damaged one at floor 0 with no rows (`sendSnapshot`,
     `packages/ui-server/src/activity/stream.ts`). A client that holds the run
     keeps it (`applySnapshot`, `packages/ui-react/src/stores/activity-state.ts`)
     instead of dropping it as finished. The change feed steps over a damaged
     change (`changePage`, `packages/ui-server/src/activity/store.ts`): each
     delta replaces one row whole and clients accept a gap, so the run stays as
     last seen until its next readable change or snapshot. Stopping the feed
     there would stop every run for every client. A view of one run refuses
     once it is known to be the reader's.
     A floor is an aggregate over a run's changes, and an aggregate can hide a
     damaged value: SQLite sorts text and blobs after every number, so `MAX`
     returns one and `MIN` passes over it beside a readable value. A floor read
     with `MIN` reads `MAX` too (`pendingChangeFloors`,
     `packages/ui-server/src/activity/sql.ts`), and one damaged sequence makes
     that run's floor unreadable, however many others are good. A grouped read
     fails for all its runs unless its caller asks to be told which are damaged.
     Only a snapshot of many runs asks. It treats that run or turn lifecycle as
     damaged, and drops rows it had already read if the damage came after them.
6. A test feeds one mismatched row to a migrated read and expects
   `RowShapeError`, and for `readable` or `leaveOut`, the other records. A
   bulk write that follows a lenient list names the rows the list returned,
   never "all but the hidden ones", so it cannot settle a record nobody saw.
