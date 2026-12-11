---
"@schlessera/brain-ui-server": minor
---

**A Google read card's withheld mark now survives a host restart and the host's memory limit (#5604).**

- The `google_call` audit line that records a read card's answer as withheld now names the card it marked: its `approvals` entry carries the card's `toolUseId`. Lines recorded before keep no card id.
- `session_resume` replays the withheld mark from the resumed chat's audit lines as well as from the outcomes the host keeps in memory, once per card, to clients that asked for host outcomes. A tab kept open across a host restart, or after the host's last 512 settled outcomes moved past the card, now learns that the answer never left instead of keeping "Allowed once".
- An audit line that cannot be read is skipped and logged once per resume; the resume and the in-memory replay go on.
