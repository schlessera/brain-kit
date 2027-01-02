# A sent image is one attachment, not a thumbnail and a file row

**Decided by the maintainer on 2026-11-11 (I3 B on
[#3155](https://github.com/schlessera/brain-kit/issues/3155#issuecomment-6800284108)),
with the layout chosen on 2026-11-15
([#3988](https://github.com/schlessera/brain-kit/issues/3988)).** The kit part
is [#4015](https://github.com/schlessera/brain-kit/issues/4015), the app part
#3988. This replaces "The transcript draws the frame it sent" beside a separate
original row in
[chat-attachments.md](chat-attachments.md#what-3155-built-so-far). The rest of
that record and its
[archived design](https://github.com/schlessera/brain-kit/blob/ed602da7b2a0789731cadc8cdb85b4a8809ae34c/docs/plans/chat-attachments.md)
stand.

## The ruling

A sent image whose preview and original are known to be the same file is shown
once: the picture, then its name, size and read details.

- **One action on the row.** It opens the image viewer. *Open original* and
  *Download original* are in the viewer, and only when the original is
  available to this account. With no preview, the row opens the original.
- **Thumbnail size.** 64px on phones, 96px on desktop.
- **Matched by file id only.** Never by name, position or size. A preview with
  no matching original, and an original with no matching preview, each keep
  their own display. Two displays are better than a wrong pair.
- **Order is kept.** Attachments stay in the order they were sent.
- **History makes no false claim.** A restored message that has only its
  originals shows them without suggesting that a preview failed. An older
  message that has only a frame stays viewable.
- **A preview is not a read.** What the agent read comes from the host's read
  records. Looking at an attachment sends nothing, reads nothing for the
  model, and changes neither retention nor
  [provider history](provider-history.md).

Approving this direction did not accept the built result. The maintainer
reviews the built stories separately, under #4015 and #3988. The
[2026-11-23 closure of #3155](https://github.com/schlessera/brain-kit/issues/3155#issuecomment-7096251071)
waived that issue's own device and visual checks, not this review.

## Rejected

- **Thumbnail and file row together.** One file looks like two attachments and
  takes two tab stops.
- **Preview only.** The name, the size, the read details and the way to the
  original are lost.
- **A second button in the row.** A control inside a control is not valid, and
  a split card is two stops again.
- **One thumbnail size everywhere.** 64px is small on a desktop.
- **Pair by name or order.** Two files can share a name, and one of them can
  have no preview.
