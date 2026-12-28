# A photo set is one attachment with its own size limit

**2026-12-27, maintainer rulings P1 to P5 on
[#6579](https://github.com/schlessera/brain-kit/issues/6579).** P1 and P5 amend
envelope A and P4 amends the 2026-10-29 phone sources ruling, both in
[chat-attachments.md](chat-attachments.md). Everything else in that record
stays as it is.

## Context

Capturing a whiteboard wall, a stack of papers or a ship's hull takes many
photos. A message holds 10 attachments, so each photo used one of ten places.
Camera opened the phone's own camera app once per photo. Four images reached
the model and the rest went as files the agent had not seen.

## Rulings

- **P1. One attachment per sequence.** A photo set counts as one attachment,
  whatever its number of photos. Envelope A counted every file.
- **P2. The reduced photo is what is stored.** Capture mode reduces each photo
  on the phone, and sharpens it only if measurement shows that this helps.
  There is no second, full-size copy. The bytes the host receives are the
  original.
- **P3. Contact sheets, then single photos on demand.** One to four photos go
  inline as today. A larger set is shown as up to 4 numbered overview images,
  and the agent opens single photos by number.
- **P4. The Camera row opens capture mode**, for one photo or many. It falls
  back to the phone's camera app when the browser gives no camera access or
  the owner denies it. The phone sources ruling gave Camera one photo per
  visit.
- **P5. A set has its own, larger size limit**, separate from the 50,000,000
  bytes of a message's other attachments. It is 150,000,000 bytes per set. The
  number of photos has no limit of its own. Envelope A had one combined limit.

The host-wide limits stay: 268,435,456 bytes of draft storage and the
attachment pool charge every byte of a set. Two full unsent sets do not fit in
draft storage together, and the second is refused.

## How the host keeps a set

These follow from the rulings and were settled with the store
([#6581](https://github.com/schlessera/brain-kit/issues/6581)).

- **One record, one directory.** A set is one `attachment_files` row of the
  kind `photo-set`, and its photos are `photo-001.jpg`, `photo-002.jpg` and so
  on in that attachment's directory. References, pool accounting, the account
  rule, handoff, retry and cleanup work on the set because they work on any
  original (`createPhotoSetStore`,
  `packages/ui-server/src/attachments/photo-sets.ts`).
- **The first photo binds the set to its draft.** It is stored and bound in
  one transaction (`commitPhoto`,
  `packages/ui-server/src/attachments/photo-sets.ts`). An upload no draft
  lists is removed after an hour, so an unfinished capture could otherwise lose
  photos the host had acknowledged. A set without a photo has no draft and does
  expire.
- **Only an open set changes, and only a finished one is sent.** Photos are
  added and deleted while the set is open. A snapshot takes a finished set, and
  while a snapshot or a sent message names it, it does not reopen. Reopening
  moves the draft to a new revision, so a save prepared from the finished set
  conflicts.
- **A set is sent from a snapshot.** While that snapshot names the set, it
  stays closed. A client that sends a draft revision without a snapshot is
  refused. The React client already sends every message through one.
- **A message is accepted only with the set that was checked.** Between the
  check of the photos and the acceptance of the message, seconds can pass, and
  another tab can take the snapshot back and reopen the set. The transaction
  that accepts the message therefore requires that the message's own snapshot
  still holds the set and that its digest is the checked one (`accept`,
  `packages/ui-server/src/drafts/store.ts`). The host asks the same just before
  it starts the agent (`requireUnchangedPhotoSets`,
  `packages/ui-server/src/ws/drafts.ts`). A new chat has its id only after the
  agent has started, so a change in that short time stops the turn. A refused
  message records nothing as sent.
- **Numbers are never used again.** Deleting photo 7 leaves a gap. The host
  keeps the number and the upload key of a deleted photo, so a late retry of
  its upload does not bring it back under its old number.
- **A damaged photo is named.** Before a send, a retry or a handoff the host
  checks the size and digest of every photo, four files at a time
  (`verifyOriginals`, `packages/ui-server/src/attachments/verify.ts`). One
  missing or changed photo refuses the message and names its number. The owner
  can then act on that photo instead of losing the set.
- **Boot keeps every photo.** A set's directory without a record is adopted as
  a finished set with the photos found in it. A photo without a record, from an
  upload that was cut off, gets a directory and a record of its own. Both are
  charged and removed after seven days (`reconcileAttachments`,
  `packages/ui-server/src/attachments/sweep.ts`).
- **An older client keeps its list.** Its schema accepts 1 to 25,000,000 bytes
  for a file. `AttachmentFile.bytes` of a set stays inside that range, and
  `photoSet.bytes` is the true size. Without this, one large set would cost an
  older client the whole draft or the transcript's attachments.

## Deleting a chat releases its attachments

Before this change nothing released a deleted chat's references, so its
originals stayed for good and their seven days never began. The cleanup of a
deleted chat now releases the references of its messages, drafts and snapshots
(`scrub`, `packages/ui-server/src/ws/chat-store-cleanup.ts`), for every kind of
attachment. It also clears the text of the chat's unsent snapshots, which
[chat-history-deletion.md](chat-history-deletion.md) selects with the drafts it
deletes. Chats deleted before this change are not revisited.

## Alternatives rejected

- **A set as a group of ordinary attachments.** Every photo would stay a
  file with its own reference. Counting them as one would need an exception in
  each limit, in handoff, in retry and in cleanup, and a partly bound group
  would be a new state everywhere.
- **One archive file per set.** The agent opens a single photo by its path.
  An archive would need a reader, a rewrite for every added photo, and one
  damaged byte would cost the whole set.
- **Raising the common limit.** 150,000,000 bytes for all attachments would
  admit six large files of any kind, which no ruling asked for.
- **Letting a draft revision send an open set.** The set could change between
  the check and the prompt.
