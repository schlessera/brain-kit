---
"@schlessera/brain-ui-server": patch
---

A message whose login ends just after its turn started is no longer shown as "Couldn't confirm this was sent" after signing in again (#6813). The host now finishes recording a message it already took, and the turn no longer ends with an error. An ended login gets no new rights: what else its draft holds stays as it was.
