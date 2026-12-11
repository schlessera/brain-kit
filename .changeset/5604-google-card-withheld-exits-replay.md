---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-ui-react": patch
---

**A Google read card's answer that never left is marked whatever stopped it, the mark survives a missed frame and a reload, and the Actions pane's receipt says so (#5604).**

- An allowing answer chosen on a read card is held from the moment the host accepts it. A read the host then refuses before its request is built (the turn, its policy, chat or credential moved while the card waited, a write's own check refused the read, its session grant could not be written, or the host could not check it) now marks the answer withheld in the call's audit and on the card, as an answer whose request never left already was. Before, the audit recorded a decline and the card kept "Allowed once". Once the disconnect fence took the read's call, nothing more is sent to the chat, as before.
- A tab whose socket was down when a read card's withheld mark went out, or that reloaded, now learns it: `session_resume` replays the chat's marked outcomes after its history, and a connection's re-announcement replays every chat's, to clients that asked for host outcomes.
- The Actions pane's receipt for a Google read answer now says "Withheld", in the read card's red, once the host marks the answer as never sent.
