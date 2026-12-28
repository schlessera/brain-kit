---
"@schlessera/brain-ui-react": patch
---

A scheduled job that missed its time no longer looks like a failed run in Activity (#6408). Its inbox card reads "Missed", with an amber dot and a clock icon, and shows no error text. Opening the card or its push notification now opens the job's latest scheduled run, also when that run is older than the ones Activity has loaded. If there is no run to show, the page says so and names the job. If the run could not be looked up, it says that instead, and opening the item again tries once more.
