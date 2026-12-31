# Decision — failing scheduled jobs: one item, escalating pushes

The maintainer's [2026-12-09 ruling on #5699](https://github.com/schlessera/brain-kit/issues/5699#issuecomment-7549552371)
replaces, for scheduled jobs, the daily repeat that
[#3354](https://github.com/schlessera/brain-kit/issues/3354) introduced
("pages every night until it is fixed").

## Why

Two jobs on a self-hosted instance failed for weeks. The owner got roughly one
push a day and still did not act:

- the push and the inbox said only `<job> failed` and a count, never the cause;
- the count came from activity spans, pruned after seven days, so a 35-day
  outage read "9 times over 8 days";
- the same notice every day trained the reader to ignore it.

## What is chosen

**One durable item per failing job.** The live `failure:<job>` row of
`notification_intents` is updated in place on every failing run: the run it
opens, the failure count, when the streak began and the latest error tail. Its
next success resolves it, acknowledged or not. The next failure after that
starts a new item. A failing run that started before a later success of the
scheduled job (an orphan closed late) raises nothing: the job has recovered
since. A success recorded only in `cron_runs` resolves the item too, and
retention never deletes an acknowledged item whose outage is still open.

**The streak comes from `cron_runs`**, which is never pruned, so the count and
age cover the whole outage. A run uses it when it is the cron wrapper's own
(its run id is `cron-<job>-…`) and has a `cron_runs` row written a moment
before its span; a run of another kind under the same name (the UI's own sync
beside a module job named ui-sync) does not. A streak that starts after the
item's first failure is a new outage, whatever order its runs ended in. A `running` row the job has moved past died
without finishing and counts as a failure; the job's latest row, while
running, is in progress and counts as neither. Such a run changes the item
only by the failures before it that nothing raised yet, such as processes that
died one after another, each swept before the next began. A job-named failure with no `cron_runs` history (ui-sync, the journal
scrub) keeps the span streak, and its item says older failures may be
missing because activity keeps only days of detail, even for a single failure. Pruned span detail never splits
such an item or lowers its count; only a success resolves it, including one
known only from the rollup that outlived its span. Only the job's own scheduled runs
count: a compute job with the same name is neither its failure nor its
recovery.

**The cadence.** A failing job pushes:

| Push point                | Rule                                                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First failure             | The item is created.                                                                                                                                                                |
| Third consecutive failure | Not while the item is acknowledged.                                                                                                                                                 |
| Error signature changes   | Titled `<job> is failing differently`; at most one per job per 24 hours, across the job's items. Further changes inside that window update the item only.                           |
| Weekly reminder           | The first failing run at least 7 days after the run that last pushed for the job, of any kind and on any of its items (or after the item's first failure, if the job never pushed). |

Times are run start times (the `cron_runs` row's, which the span follows by a
moment), so the cadence follows the job's schedule rather than when the
notifier noticed. A daily job failing from day 0 pushes on days
0, 2 and 9 of its first two weeks; an hourly one at hours 0, 2 and 170.

**Acknowledgement** names the version of the item the owner read: an item
raised again since stays, with its newer push. It covers every run of the job
already started when it was given, so one recorded but not yet seen raises no
push. It hides the item and holds back pushes until the next
signature change or weekly reminder, which brings it back. The count and tail
keep updating meanwhile.

**A watched failure** (the owner was looking at the run live) updates the item
but is no push and does not move the weekly anchor. Whether it was watched is
asked of the run the item opens.

**The error signature** is the first line of the error, its temp paths taken
whole before credentials are redacted from the rest, with ISO
timestamps, UUIDs, hex ids (`0x…`, mixed digits and letters, or eight or more
hex letters) and digit runs of four or more (with any fraction) replaced by
placeholders, a path through `/tmp`, a turn's temp area or a checkpoint
replaced by one placeholder, and whitespace collapsed. Exit codes and other
short numbers stay, so `exit code 1` and `exit code 128` differ.

**Where the cause may appear.** The tail is passed through
`redactCredentials` (`packages/ui-server/src/activity/runtime-status.ts`) and
bounded to its last 500 characters. It is served only on the owner-only
`GET /api/activity/inbox` and shown on the Activity page. Push payloads stay
minimal (#3354): title and body name the job, an outcome word, and the
count and age, never error text.

**Delivery.** A push delivers the run, title and words of the push point that
earned it, while the inbox always shows the item's latest run and outcome. A
run still in progress links the failure before it that the item counted. A
run that started before the job's last push or dismissal (one replayed late)
raises no push. Each queued push is checked again just before it is sent, so
one resolved, acknowledged or raised again meanwhile is not sent as read. An item raised again
is queued like a new one and lists in the inbox by its latest push. A delivery still in flight when the item is raised
again settles without overwriting the newer push, and updating an item never
postpones the retry of a failed delivery.

## Scope

Sessions, compute jobs and one-off runs keep the tag's 12-hour quiet window. A
compute job named like a scheduled job shares its tag text, but neither path
touches the other's rows.

**Notices from before items.** The migration converts nothing: the notifier
before items wrote one intent per notice, and those stay plain intents. When a
job next fails, its new item is built from `cron_runs` like any other and takes
over from them. It supersedes a live notice of the job's scheduled runs (a run
known by its rollup or retained root span). If the newest such notice was
acknowledged, the outage stays dismissed for every run that started before the
dismissal: the item starts acknowledged and quiet, and its weekly reminder
counts from the dismissal. A changed error after it reopens the outage as
"failing differently", and counts toward the daily limit; a success since makes
the notice history. A success also settles the job's live notices.
The global creation rate cap is unchanged and applies when an item is created.
A job that silently stops being scheduled is #5714.

## Rejected

- **Error text in the push.** Lock screens show it outside the app's
  authentication.
- **One row per push, as before.** It cannot express "one item, updated in
  place", and every push superseded yesterday's item.
- **Keeping the daily repeat with the cause added.** The ruling chose fewer,
  more distinct pushes over the same notice every day.

Implementation: `jobFailure` and `errorSignature`
(`packages/ui-server/src/activity/notify.ts`), migration
`packages/ui-server/migrations/128_notification_failure_items.sql`.
