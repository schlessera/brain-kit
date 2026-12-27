# Editing a pending follow-up

**2026-12-27 ([#6571](https://github.com/schlessera/brain-kit/issues/6571)).**
Extends [deleting-pending-follow-ups.md](deleting-pending-follow-ups.md): the
sheet it opens is also where a follow-up's text is changed. Nothing there is
superseded.

## Decision

- **An open edit holds the queue, for a limited time.** The host does not start
  a follow-up while its text is being edited, nor anything behind it. What is
  ahead of it still runs, so the order never changes. This is the maintainer's
  ruling on #6571.
- **The hold is the host's, and it runs out by itself.** It lasts two minutes
  from the last sign of typing (`FOLLOW_UP_EDIT_HOLD_MS`,
  `packages/ui-sdk/src/protocol.ts`). After that the edit counts as forgotten and
  the follow-up runs with its last saved text. Save, Cancel and deleting the
  follow-up end it at once. A lost connection does not: a phone that locks for
  ten seconds keeps its place, and one that never comes back blocks nothing.
- **Everyone sees the wait.** While the queue waits for an edit, the
  follow-up's pill and row say so on every device, with the time left.
- **What was typed is never lost to an answer.** It stays in the page through a
  refused save, a closed list, a lost connection and the follow-up's own start.
  When the follow-up is gone, the text can be moved to the composer or
  discarded.
- **A save names the text it was made from.** The host refuses one made from an
  older version, so the second of two people editing the same follow-up is told
  what it says now and decides. Saving again replaces it knowingly.
- **An edit starts from the whole text.** The queue report may shorten a long
  one. The host sends the whole text when an edit begins, and the field stays
  read-only until it has arrived.
- **Only a message someone sent can be edited.** Not one the host wrote or tied
  to something else: its own work, a late answer to a question, a retry whose
  original starts at an offset into the text, or a live follow-up the backend
  gave back, which the chat has already recorded. The report marks what can be
  edited, so the control is never offered and then always refused.

## Why

- **Holding only the edited follow-up would reorder the queue.** The one behind
  it was written with it in mind.
- **A hold the client owns would need the client to end it.** A closed tab would
  then block the chat until somebody stopped the turn.
- **In place, not in the composer.** The composer can hold a draft of its own,
  and it says "send", which would put the message at the end.
- **The countdown is shown and not announced.** A screen reader would speak it
  every second. The state is in the row's and the pill's name.

## Rejected

- **Saving while typing.** The agent could take half a sentence, and Cancel
  would mean nothing.
- **Taking the follow-up out of the queue while it is edited.** It would lose
  its place, and a page that closes would lose the message.
- **Merging two edits.** The texts are short and the case is rare. Showing the
  other text is enough.
- **Keeping the draft over a reload.** The host still has the last saved text.
  A stored draft would have to be matched to a follow-up that may have run.

## Consequences

- With the queue held and no turn running, a new message still queues. The
  composer says "Will queue · a follow-up is being edited".
- The limits are a new message's own: its length and the queue's size. A text
  of more than 500,000 bytes on the wire cannot be edited, because no single
  frame carries it whole.
- `PendingFollowUps` (`packages/ui-kit/src/chrome/PendingFollowUps.tsx`) offers no
  edit without `onEdit`, so another consumer of the kit changes nothing.
- The frames, codes and versions are in the
  [wire contract](../integration-contract/wire.md#editing-a-pending-follow-up-additive-0470-6571).
