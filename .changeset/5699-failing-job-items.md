---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
---

A scheduled job that keeps failing now has one Activity inbox item, updated in place on every failing run and cleared by its next success (#5699). The item counts every failure since the job's last success from its run history, so a weeks-long outage no longer reads as a week, and the inbox and the Activity page show the latest error tail, redacted and bounded to 500 characters. `ActivityIntent` gains the optional `firstFailedAt`, `failures` and `lastError` fields, served only to the host's owner.

Pushes for such a job follow an escalating cadence instead of a daily repeat: the first failure, the third, a changed error (titled "is failing differently", at most once a day), then a weekly reminder. Acknowledging the item holds back pushes until the error changes or the weekly reminder. Push payloads still carry no error text. Sessions, compute jobs and one-off runs keep the 12-hour repeat.
