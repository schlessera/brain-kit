---
"@schlessera/brain-ui-server": minor
---

The agent's `query_activity` tool now reads only what the principal that started the turn may read, by the rule the Activity stream and REST reads follow: that account's runs, and host material (a scheduled job's run, host maintenance, a run nobody started), the notification inbox and the stored digest's time only for the host's owner. A turn of a proxy user or a delegated agent login no longer has its model read another account's runs, failure reasons, roadblocks or the host's inbox through any scope. Lists choose the caller's runs before their limit, another account's run reads as one nobody recorded, roadblock rankings count only the caller's turns, and a turn whose principal is unknown, revoked or expired reads nothing. No result changes shape.
