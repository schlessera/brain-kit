---
"@schlessera/brain-ui-server": patch
---

A damaged row in the Activity or inbox tables no longer reaches a page, a notice or a budget as a wrong value. Lists of runs, changes, notices and push subscriptions leave the damaged row out and log a "damaged stored row left out" warning that names the row and column, so the others keep working. A run whose principal cannot be read is listed to nobody, and a live view names a running run it cannot read without its steps, so a connected client keeps what it has. Dismissing every notice leaves an unreadable one for after its repair. The server also starts, and the inbox still recovers, expires, routes and cleans up its other work. A run that cannot be totalled stays open as it was until its row is repaired, and a share that was recorded is answered as recorded when only the cleanup after it failed. Totals and complete copies, such as the inbox budget and the inbox list a client shows, refuse instead of going on without it (#1369).
