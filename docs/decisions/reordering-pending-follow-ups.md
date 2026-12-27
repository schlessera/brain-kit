# Reordering pending follow-ups

**2026-12-27 ([#6569](https://github.com/schlessera/brain-kit/issues/6569)).**
Extends [deleting-pending-follow-ups.md](deleting-pending-follow-ups.md) and
[editing-pending-follow-ups.md](editing-pending-follow-ups.md): the sheet they
use is also where the order is changed. Nothing there is superseded.

## Decision

- **The queue is the run order.** The host keeps it, and a move changes it in
  one step. Until somebody moves one, it is the order the messages were sent in.
- **A move names a place, not a number:** the front, the end, or right before
  another follow-up. The queue can change while the reader's finger is down. A
  number would then mean another place. A name either still means the same one
  or is refused.
- **The order changes on the reader's screen at once.** The host's next report
  settles it. A refused move puts the row back and says why above the list. When
  the connection closes before the answer and the row then waits somewhere else,
  the list says that it may not have been moved: another screen may have changed
  the order since.
- **Each move has an id**, as an edit has. Two screens can move the same message
  at the same time, and each must hear what became of its own move.
- **A row is moved by its handle, in three ways.** Drag it. Tap it, then tap the
  row whose place it should take. Or use the keys: Enter or Space picks it up,
  the arrows, Home and End show it at another place, Enter drops it and Escape
  puts it back; Alt with an arrow moves the focused row one place at once. Drag
  and tap are the rank card's (`AskUserRankCard`,
  `packages/ui-kit/src/decisions/AskUserRankCard.tsx`), and share its code
  (`useRankDrag`, `packages/ui-kit/src/internal/rank-drag.ts`).
- **Nothing is asked before the row is dropped.** Up to then only the open list
  shows the new place. If the row leaves or the list closes first, nothing
  moves.
- **A refused live follow-up goes back to the front.** The backend was given it
  when nothing was queued, so that is the place it had. If one sent before it was
  refused as well, it goes right behind that one, so the two keep their order. A
  message that somebody moved ahead of the first then runs before both. One that
  was itself moved does not count (`queueFollowUp`,
  `packages/ui-server/src/ws/run-session.ts`).
- **What cannot move has a handle that says so.** A message being deleted, and
  one the host does not have yet. The first keeps its place and others move
  around it. The second comes after all that the host has. One that is open for
  editing has no handle until the edit ends.

## Why

- **The old rejoin rule compared send times.** It put a refused follow-up before
  the first message sent after it, wherever that stood. After a move, that can
  be the end of the queue, so an old message would have run last.
- **Tapping a row's text does not pick it up.** On the rank card it does. Here
  the text is what the reader came to read and select, and the row has two more
  controls.
- **The pencil, the bin and an open editor's controls step aside while a row
  waits for its place.** The next tap means a place. A tap that landed on the bin
  would delete a message, and one on Cancel would throw typed text away.
- **A preview, then one request.** Asking the host at every row the finger passes
  would change the order for every open screen, and the agent could take the
  message at a place nobody chose.

## Rejected

- **Up and down buttons on every row.** They add two 44px controls beside the
  two that are there, and moving the last of ten to the front takes nine taps.
- **Dragging the pills above the composer.** They show at most two follow-ups,
  and stand 6px apart.
- **Keeping the send order beside the run order.** Nothing would use it. A list
  that shows one and runs the other is what this issue removes.
- **Waiting for the host before the row moves.** A dropped row that jumps back
  and then forward again reads as a failure. A deletion waits because the row's
  absence would be the claim; here the row stays in view either way.

## Consequences

- The host's record of a session's latest work follows the follow-up that will
  run last (`acceptQueueEnd`, `packages/ui-server/src/ws/recovery.ts`), so a
  recovering client is not told that all is done while a moved one still waits.
  An open tab that tracks the chat reads that record again after a move.
- Two people can move at the same time. Each move is applied in the order the
  host gets it, and every screen shows the result.
- `PendingFollowUps` (`packages/ui-kit/src/chrome/PendingFollowUps.tsx`) offers no
  handle without `onMove`, so another consumer of the kit changes nothing.
- The frame, the places and the refusals are in the
  [wire contract](../integration-contract/wire.md#reordering-pending-follow-ups-additive-0470-6569).
