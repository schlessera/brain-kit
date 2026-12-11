---
"@schlessera/brain-ui-server": minor
---

Two hosts on one UI database (#5604). A Google policy change any host sees now ends the read grants every host issued before it, a running host's included: each host compares the policy with the one it saw last itself, a host's first look compares it with the one each other host saw last, and a change undone before another host checks no longer lets that host's older grant serve again. Migration 117 records the policy each running host last saw and the brain's count of changes, and each read grant keeps the count it was issued under (`policy_generation` on the read-grant row type). A draft save now reads the draft's send lock again immediately before its request to Google, so a send card another host opened after the save's earlier checks refuses it with `draft_locked`.
