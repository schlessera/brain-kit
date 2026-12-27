# Deleting a pending follow-up

**2026-12-27 ([#6568](https://github.com/schlessera/brain-kit/issues/6568)).**
Supersedes two sentences of
[D52 §3](design-kit/sessions-and-drafts.md#3-the-shared-row-above-the-composer-amends-d22):
that the `Pending follow-ups` sheet is read-only, and that a touch tap, Enter
or Space on a pending pill toggles its full-text popover. The rest of D52 §3
stands, and both sentences still describe a client of a host without the
`followUpActions` capability.

## Decision

- **A pending follow-up can be deleted until the host starts it.** Only the
  host knows whether the agent has it, so the host decides. The row stays
  listed and says `Deleting…` until the host reports it gone, and a request
  that comes too late is refused with a reason.
- **Deletion lives in the sheet, for any number of follow-ups.** Each row has a
  44px delete control at its end, named for its follow-up. Where deletion is
  offered, a tap, a click, Enter or Space on a pill opens the sheet at that
  follow-up. Hover and keyboard focus still open the popover. The focus a
  closing sheet gives back does not: the sheet has just shown that text.
- **There is no confirmation and no undo.** One press deletes one message that
  has not run. Focus then moves to the row that takes its place, not to that
  row's delete control, so a repeated key deletes nothing more.
- **A refusal is a sentence, not only an announcement.** It names the follow-up
  and says why. It stands above the list while the sheet is open, and above the
  row when the answer arrives later, until the reader dismisses it, closes the
  sheet that showed it, deletes another follow-up or sends one.

## Why

- **A control on the pill does not fit.** At 320px a half is about 140px wide
  and its pill 44px high. A 44px control beside the label would leave the label
  about 50px, and pills stand 6px apart, so a slip of the finger would delete
  the wrong message. The sheet has the room, and shows the whole text of what
  is about to go.
- **One way in for one, two or many.** Before, one or two follow-ups had no
  sheet unless the soft keyboard was up. The pill is already what a reader
  reaches for, and the sheet shows everything its popover showed, so nothing is
  lost by opening it.
- **Removing the row at once would lie.** The queue moves on its own: the agent
  can take the follow-up while the request is on its way. A row that vanished
  and came back as a running turn would be worse than one that waits for the
  host's answer.

## Rejected

- **Swipe to delete.** It has no visible sign and no keyboard equivalent.
- **Putting a deleted text back in the composer.** The composer can hold a
  draft, and #6571 covers editing a pending follow-up in place.
- **Deleting everything at once.** Stopping the turn already drops the queue.

## Consequences

- `PendingFollowUps` (`packages/ui-kit/src/chrome/PendingFollowUps.tsx`) stays
  read-only without `onDelete`, so another consumer of the kit changes nothing.
- The frames and the refusal codes are in the
  [wire contract](../integration-contract/wire.md#changing-a-pending-follow-up-additive-0470-6568).
  #6571 and #6569 add editing and reordering to the same capability.
