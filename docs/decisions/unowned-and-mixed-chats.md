# Chats with no ownership record, and chats with mixed evidence

**2026-12-12, maintainer ruling on [#5940](https://github.com/schlessera/brain-kit/issues/5940#issuecomment-7647476726):
Q1 → A, Q2 → M1.** Extends the one account rule of #5931 and #5939 to the two kinds of chat it left undecided. No
stored record is written, rewritten or deleted.

## Decision

- **A. A chat with no ownership record is the owner's account's in the host's current auth mode**: a principal
  whose account in that mode is `"owner"` (`accountScope`, `packages/ui-server/src/middleware/account-partition.ts`),
  every owner login in every mode, and the operator under `none` and `tailscale`. A proxy user, a delegated agent and a
  system principal are answered exactly as for an unknown chat. Such a chat is one from before typed chats were bound
  to their creator (migration 076, #3337), one only a backend holds, or one whose creating principal failed
  `isPrincipalAuthorized`. No ownership row is written for it.
- **M1. A creator binding decides a chat with mixed evidence.** Where a chat has its creator binding
  (`chat_session_owners`), a voice record of another account than the creator's (a `dialogue_owners` row or a
  `conversation_epochs` row, which a voice start wrote before #5939 refused it) stops counting as ownership. It stays
  stored as history. A voice record whose account cannot be read, or whose principal is gone with no account stored
  beside it, is an unknown, never another account's: it still counts, and refuses. A mixed chat with no creator
  binding still refuses everyone.

## Where the rule lives

Both rules are part of `chatOwnedBy` (`packages/ui-server/src/ws/chat-lifecycle.ts`), the one decision that
`sessionOwnedBy` (`packages/ui-server/src/ws/session-catalog.ts`), and so `mayActOnSession`
(`packages/ui-server/src/ws/session-recovery.ts`) and every HTTP route naming a session, asks, and so do the GitHub
and Google chat routes' `owns` callbacks in `createApp` (`packages/ui-server/src/app.ts`) and chat deletion
(`retirableBy`, `packages/ui-server/src/ws/chat-lifecycle.ts`). `resolveChat` tags each record with where it came
from, and returns a session chat the catalog holds a row for but no record names with no owners, so deletion can
retire it.

Rule A needs the host's auth mode. `createApp` gives it to the catalog (`createSessionCatalog`'s `ownership.authMode`)
and passes it to the GitHub and Google callbacks. Chat deletion passes none: its caller is always an owner login
(`authorizedOwner`), the owner's account in every mode, which is what `chatOwnedBy` answers without a mode. A catalog
never told the mode decides nothing for a chat with no record, as before.

## Why

- **A over a migration that binds every unowned chat to the owner (B).** The reach is the same, but A stores nothing:
  rows written by a migration could never be told apart from observed evidence, so a proxy user's genuine legacy chat
  would become the owner's for good, while A can be revised.
- **A over keeping the old admission (C).** Any signed-in principal, a proxy user and a delegated agent included,
  could resume, follow up in, cancel and hand off a legacy chat, and the HTTP routes and deletion, which refused it to
  everyone, would have had to open to everyone too.
- **M1 over deleting the voice records (M2) or no repair (M3).** M2 reaches the same result but cannot be undone. M3
  left the real owner locked out of their own chat on the WebSocket and on every route #5939 gates.

## Consequences

- On a `proxy` host a proxy user loses their own pre-076 chats: nothing proves they are theirs.
- Asking to delete a chat stays an owner login's (`authorizedOwner`, `packages/ui-server/src/ws/chat-lifecycle.ts`):
  the operator under `none` and `tailscale` may act on a chat with no record but cannot delete it. The deletions a
  confirmed Google disconnect starts keep their own rule (`authorizedToRetire`).
- A grant of code changes still needs a proven owner (`authorizeCodeChanges`,
  `packages/ui-server/src/ws/session-profile-writes.ts`): the owner's account may act on a chat with no record, but
  cannot let an agent write code in it.
- The safety read and safety review routes keep their own #3952 check over the safety record.
