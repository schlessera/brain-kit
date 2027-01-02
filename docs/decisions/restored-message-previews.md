# A message restored after a reload is sent with its previews

**Decided by the maintainer on 2026-11-11 (I2 B on
[#3155](https://github.com/schlessera/brain-kit/issues/3155#issuecomment-6800284108)).**
Carried out by [#3987](https://github.com/schlessera/brain-kit/issues/3987).
This amends the reload rules in
[chat-attachments.md](chat-attachments.md#what-3155-built-so-far). The rest of
that record and its
[archived design](https://github.com/schlessera/brain-kit/blob/ed602da7b2a0789731cadc8cdb85b4a8809ae34c/docs/plans/chat-attachments.md)
stand.

## The ruling

A held message comes back after a reload with its text and its stored
originals, but without the image frames, which were page state. When its owner
presses Send, the frames are rebuilt from those originals and go with it.

- **Only Send sends.** A reload, a reconnect or a finished rebuild never sends
  a restored message.
- **An uncertain send is not replayed.** A message whose answer was lost stays
  unconfirmed until its owner checks it or sends it again as a new one.
- **From the exact originals.** The frames come from the files the message
  itself names, read under the owner's authorization and checked for
  integrity. Neither a name nor a position in the list identifies a file.
- **A missing original stops the send.** If a file can't be read, nothing goes
  out and the message says why.
- **An image that has no preview does not.** One that can't be decoded, or is
  past the image limits, goes as its original and says so, as it did when the
  message was first written.
- **The message stays what it was.** Its identity, text and files are those of
  the snapshot. What was typed in the composer since is a separate draft.

Frames are still not stored. The originals keep their ownership, quota and
cleanup rules, and no message already sent is changed
([provider history](provider-history.md)).

## Rejected

- **Send the originals only.** The same message would reach the agent with or
  without its pictures, depending on whether the page had reloaded.
- **Store the frames with the draft.** That is a second copy to charge, own
  and clean up, of something the original always gives back.
- **Send by itself once the frames are ready.** Nobody may be there to see it,
  and the owner may have reloaded in order to stop it.
