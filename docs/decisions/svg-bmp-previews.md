# An SVG or BMP attachment gets a raster preview

**Decided by the maintainer on 2026-11-11 (I1 B on
[#3155](https://github.com/schlessera/brain-kit/issues/3155#issuecomment-6800284108)).**
Carried out by [#3986](https://github.com/schlessera/brain-kit/issues/3986).
This amends the image rules in
[chat-attachments.md](chat-attachments.md#what-3155-built-so-far) and its "no
external conversion" for these two formats. The rest of that record and its
[archived design](https://github.com/schlessera/brain-kit/blob/ed602da7b2a0789731cadc8cdb85b4a8809ae34c/docs/plans/chat-attachments.md)
stand.

## The ruling

An attached SVG or BMP is converted on the owner's own machines into a raster
frame of a type the model accepts, and that frame goes inline as it does for
any other image.

- **The original is untouched.** The stored file stays byte-identical, keeps
  its reference and stays the authority. The frame is derived and never stands
  in for it.
- **Contents decide, not the name.** The host's detection of the stored bytes
  makes a file eligible. A MIME type or an extension does not.
- **An SVG is a drawing, not a page.** No script, no event handler and no
  document it brings runs. It loads nothing from the network, the disk or the
  app. A file that needs any of that gets no preview.
- **Bounded.** Conversion has limits on input, size, time and memory. A frame
  counts against the same per-message image limits as any other.
- **No preview is not a refusal.** A file that can't be converted is still
  sent as its original, and its chip says the agent gets no preview. Refusals
  for upload, storage, ownership, integrity and quota stay as they are.
- **A preview is not a read.** It adds no read record. An SVG's source is
  still read only when the agent asks for it.

The frame joins the message it is sent with. No message already sent gains a
frame later ([provider history](provider-history.md)).

## Rejected

- **Original only.** The agent would get a reference to a picture the sender
  can see and it can't. The sender would have to convert the file by hand.
- **Convert the original on upload.** It would replace what the owner attached.
- **Draw an SVG in the app's own page.** Uploaded markup would run with the
  app's origin.
- **A conversion service.** The file would leave the owner's machines.
