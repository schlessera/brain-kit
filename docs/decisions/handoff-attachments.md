# A handoff carries the source chat's checked attachments

**2026-12-09, maintainer ruling on [#5708](https://github.com/schlessera/brain-kit/issues/5708)**
(option A, moved there from #5693 when that issue was split). It amends the
Decision paragraph of [session-handoff.md](session-handoff.md#decision-a-new-linked-session-seeded-with-a-reviewed-handoff),
which seeds the destination with "a summary the user reviewed and edited,
followed by the brain files they kept as references". Its "What never
transfers" section is unchanged.

## Decision

The destination's first message is the reviewed summary, the brain files kept
as references, **and the source chat's user attachments the owner kept
checked**. They are carried by server-side reference to the stored originals.
No bytes pass through the client.

- **The sheet lists them.** The handoff sheet lists the composer originals
  that the source's user messages sent, each once, all checked by default, with
  name, kind and size (`sourceAttachments`, `packages/ui-react/src/lib/handoff.ts`;
  `HandoffAttachmentList`, `packages/ui-kit/src/conversation/HandoffAttachmentList.tsx`).
  Assistant output, tool results and scratch files are never listed.
- **The request names ids only.** `chat_message.handoff.attachmentRefs` holds
  `{ kind: "attachment", fileId }` entries, the shape `chat_message.attachmentRefs`
  already uses. Raw `attachments`, `files`, `attachmentRefs` and
  `localExchanges` beside a handoff stay refused.
- **The host verifies each one before anything is created**
  (`resolveCarriedAttachments`, `packages/ui-server/src/attachments/carry.ts`).
  An original is accepted only when a message of the source session references
  it, the requesting principal's account uploaded it (`attachmentUploadedBy`,
  `packages/ui-server/src/attachments/store.ts`), it is still stored, and its
  bytes match the record. The first two refuse with the same message and never
  name the file, so a caller learns nothing about an original that is not
  theirs. A missing or changed original is refused by name. Every refusal is a
  `HANDOFF_REJECTED` error before the destination exists: no session, catalog
  row or turn.
- **The destination admits them as a composer attachment.** The message
  envelope (`ATTACHMENT_MAX_FILES`, `ATTACHMENT_MAX_TOTAL_BYTES`) applies. An
  original with a reader reaches the agent only through `read_attachment`, which
  the host offers to the first-party backends (`backendReadsAttachments`,
  `packages/ui-server/src/attachments/carry.ts`). A destination
  on any other backend refuses such an original by name, and the owner unchecks
  it or chooses another profile. An original with no reader is admitted
  everywhere, as its path is all any agent gets. No image frame travels with a
  carried image.
- **The first message names them like a composer attachment.** The destination's
  prompt carries the same attachment block `withChatFiles` writes for a composer
  message, and the message records the same `attachmentFiles`, except that a
  carried track travels without its parsed summary. That summary would put
  coordinates in the prompt before the destination's provider masks apply
  (#6386 tracks the composer's own block). Kind, reader and media type come
  from the stored record unchanged. Nothing is re-read or
  re-classified, so a value a later reader adds passes through.
- **The destination references them itself.** When the destination is named,
  the host writes a `message` reference from it to each carried original
  (`carryAttachments`, `packages/ui-server/src/drafts/store.ts`). Its turns may
  then read them, and deleting the source no longer starts their collection
  clock. If that write fails, or the process stops before it runs, the turn
  still runs. A `read_attachment` call or a Retry that finds a carried original
  unreferenced writes the reference again first (`restoreCarriedReferences`,
  `packages/ui-server/src/attachments/carry.ts`). It reads the carried ids and
  their source from durable records, the destination's link and its recorded
  first message, so a restart loses nothing. Only that one read or Retry is
  refused while the write still fails. A handoff from that destination restores
  them the same way before it checks them. Refusing the destination's whole turn
  would restrict far more than the uncertain thing, which
  [proportionate-containment.md](proportionate-containment.md) rules out.
- **Routing admits them again.** Routing falls back to another backend when the
  named profile is gone by the time the destination starts. The admission is
  repeated on the backend routing resolves (`carriedAdmissionRefusal`,
  `packages/ui-server/src/attachments/carry.ts`), and a refusal still comes
  before any session exists.
- **Only a host that says so is offered them.** `server_hello` advertises
  `handoffAttachments`. A client lists and sends the source's attachments only
  to such a host, because an older host would ignore the references and the
  destination would never see the files the sheet showed as carried. Until the
  current socket's hello arrives, including right after a reconnect, a source
  with attachments can't be handed off, so none is dropped unseen. Nor can a
  source whose history is still replaying, before the sheet has listed its
  attachments for review.
- **The handoff card shows them.** The destination's handoff card lists the
  carried files and says the chat knows what is in the card and the files
  attached to it.
- **Kinds and readers stay open.** A client keeps any lowercase token it
  receives as an original's kind or reader, instead of dropping the message's
  whole list. A value a later reader adds then reaches the sheet, and the sheet
  shows it as a plain file.
- **Idempotency follows `handoffId`.** A repeated key returns the existing
  destination and attaches nothing again.

## Why

The owner of a self-hosted instance handed off a chat with a Word document and
had to attach it again by hand. Composer originals already travel by
server-side reference, and a retry already replays a retained request's
references. Reusing that mechanism keeps one admission path for originals.
Building it at the host as a verified reference from the destination's first
message to the source's stored originals lets "Retry on another profile"
(#5692) reuse it unchanged.

## Provider masks apply to what is read

A provider rule may name the attachment store like any other folder. The host
reader refuses an original whose path the turn's provider masks hide from its
model provider (#6383). This uses the same guard as every other host read, so a
carried original is read under the destination's masks, as a composer original
is under its own chat's masks.

## What still never transfers

Pending approvals, remembered grants and running work stay on the source, as
[session-handoff.md](session-handoff.md#what-never-transfers) says. A carried
original grants no tool permission and no path authority. The destination's
turns read it under their own profile's policy, through the same reader every
composer attachment uses.
