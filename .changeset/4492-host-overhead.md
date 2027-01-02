---
"@schlessera/brain-ui-server": patch
---

Checkout discovery no longer reads a stopped, timed-out or failing Git probe as "not a repository". The checkout is masked for that turn and its cause recorded, as is one whose Git metadata lies elsewhere in the brain. A missing Git program refuses classification by name.
