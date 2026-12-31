---
"@schlessera/brain-ui-server": patch
---

A damaged row in the Activity or inbox tables no longer reaches a page, a notice or a budget as a wrong value. Lists of runs, changes, notices and push subscriptions leave the damaged row out and log a "damaged stored row left out" warning that names the row and column, so the others keep working. Totals, such as the inbox budget, refuse instead of counting without it (#1369).
