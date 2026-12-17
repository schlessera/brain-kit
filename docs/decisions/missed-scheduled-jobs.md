# Decision — a scheduled job that silently stops running is reported

The maintainer's [2026-12-09 ruling on #5714](https://github.com/schlessera/brain-kit/issues/5714)
adds the check this record describes. The failure notices of
[failing-job-notifications.md](failing-job-notifications.md) fire only when a
run happens and fails.

## Why

A job the container crontab does not start leaves no span, no `cron_runs` row
and no failure, so it looks the same as a job that is not configured, and
nothing reported such a gap however long it lasted. This check notices it,
whatever its cause.

## What is chosen

**Expected jobs are a record written when the crontab is emitted.**
`brain-ui-cron crontab` runs once at container start. Beside the module
discovery outcome it records every job it emitted, base and module jobs: name,
schedule, the time zone it resolves and the emit time. Each emit replaces the
set. The jobs come from the lines as they are built (`emitCrontab`,
`packages/ui-server/src/cron/emit.ts`), so the record cannot drift from the
crontab. The write fails open like the discovery outcome's (`writeCronRecord`,
`packages/ui-server/src/cron/record.ts`).

**The zone is the emitting process's own.** The crontab sets no `CRON_TZ`, so
cron evaluates it in its own local time, from `TZ` or `/etc/localtime`. The
emitter resolves the zone from the same sources
(`Intl.DateTimeFormat().resolvedOptions().timeZone`). A container that runs
`brain-ui-cron crontab` and starts the cron daemon in the same environment,
without setting `CRON_TZ`, gets one zone for both. Cron reads `TZ` through
libc, which takes POSIX rules (`UTC-3` is three hours east) and reads zone
names case-sensitively; this process would read such a rule as UTC, or a
name in another case as the zone it resembles. A `TZ` that is not an IANA
name exactly as written is recorded as given, so its jobs stay unchecked
rather than being evaluated hours off (`emitTimeZone`,
`packages/ui-server/src/cron/schedule-check.ts`).

**Missed means two due times at least an hour old, after the baseline, with no
run started.** The baseline is the later of the job's last `cron_runs` start
and the emit time: a job that never runs after a fresh start is caught, and due
times that passed while the container was down never count, as nothing catches
up a missed run. A `running` row is a start. One missed due time alone (a
restart during its minute) is not reported. Due times come from the same
numeric five-field parser the scheduled tasks use (`parseCron`,
`cronInstantsBetween`, `packages/ui-server/src/schedules/time.ts`), so
irregular schedules need no special case (`checkJobSchedule`,
`packages/ui-server/src/cron/schedule-check.ts`).

**Unknowns stay unknown.** Without a record, checking is reported unavailable
and no job is missed: never "on schedule". So with a stale one: each emit
records its module discovery outcome just before the job set, so a discovery
run newer than the record means the latest emit could not replace it. A
schedule or zone the parser rejects leaves that job unchecked, and so do two
crontab lines that run one job name on different schedules, whose runs cannot
be told apart; both are reported once when the crontab is emitted. A job with
runs that is not in the record is listed as before and never missed.

**Status, inbox and push.** `/api/status` reports each recorded job's state on
every read ([contract](../integration-contract/http.md#missed-scheduled-jobs-additive-0460-5714)).
The notifier compares schedules with runs every 15 minutes and keeps one item
per missed job, tagged `missed:<job>`, beside the job's failure item: the two
describe different things and resolve differently. It reuses the failure
item's columns and cadence: a push when it is created, at the third missed due
time unless acknowledged, then weekly, all counted in due times. An
acknowledgement covers every due time the item had counted. The push carries
the job, the count and the age, never error text (#3354). The item clears as
soon as the job starts again, checked on every notifier tick, and when the job
is no longer missed after a restart, can no longer be checked, or is no longer
in the record. Between checks the inbox and the push queue show an item only
while the current check still confirms it (`confirmedMissed`, same file), so a
start or a new emit hides it at once; while checking is unavailable none is
shown or pushed, and nothing is resolved, so the same outage returns as it
was, dismissal included, once the check confirms it again: an unknown never
ends an outage. A spell that starts at another first missed due time is
another outage and a new item, so an earlier dismissal never hides it
(`jobMissed`,
`packages/ui-server/src/activity/notify.ts`).

## Rejected

- **Sharing the failure item.** A failure item resolves on a success and
  carries an error tail; a missed job has neither, and resolves on any start.
- **Counting from the last start alone.** A job that never runs after a fresh
  deployment would never be caught, and every restart would report the due
  times it was down for.
- **One missed due time.** A restart during the due minute would page.

Out of scope, by the ruling: finding the cause of a gap, catching up a missed
run, and jobs added to a module after the container started (not in the
crontab until the next start).
