---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

Pending follow-ups can be put in another order before the agent receives them (#6569). In the list of pending follow-ups each message has a handle: drag it, or tap it and then tap the place it should take. With a keyboard, Enter picks a message up and the arrow keys move it, or Alt with an arrow key moves the focused one at once. The host runs the messages in the order shown, and every open tab and device shows the same one. A move that comes too late is undone and says why. On the wire this is `follow_up_move` under the `followUpActions` capability, and `session_queue` lists the follow-ups in the order they will run. In the kit, `PendingFollowUps` takes `onMove`. A follow-up whose changed text could not be saved is now listed once, also while the host still hands it to the agent. In that list and on a ranking question, a finger that rests on a handle near the edge no longer scrolls or moves anything until it is dragged.
