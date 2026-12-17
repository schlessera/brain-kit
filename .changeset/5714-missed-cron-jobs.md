---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
---

A scheduled job that silently stops running is now reported (#5714). `brain-ui-cron crontab` records the jobs it emitted with their schedules and time zone, and authenticated `GET /api/status` reports each one's `schedule` on its `cronJobs` entry: `missed` once two of its due times, at least an hour old, have passed since the later of its last start and the container start with no run started, with the first missed due time and the count; `unchecked` for a schedule it cannot evaluate; `on_schedule` otherwise. The new `cronScheduleCheck` says whether checking is available: until the crontab has been emitted with this release, no job is reported missed. `CronJobStatus` gains the optional `schedule` (`CronJobSchedule`) and `SystemStatus` the optional `cronScheduleCheck`.

A missed job raises one Activity inbox item, pushed when it is raised, at the third missed due time and then weekly, like a failing job's item, and cleared as soon as the job starts again. Its push carries no error text.
