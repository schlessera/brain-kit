---
"@schlessera/brain-ui-react": minor
---

Report when the selected conversation is ready again after a reconnect: once the host's replay for it has ended on the open connection, including the last replay after a running turn. An open connection alone, another conversation's replay, or a replay that failed or was lost does not count. A conversation opened or reconnected while a turn runs is now read once more when that turn ends, so what the turn wrote before is there too. If the replay after a reconnect fails, the conversation reads as not reported instead of still catching up. A turn's error is followed by one more read, because a turn the host refuses to start sends nothing else.
