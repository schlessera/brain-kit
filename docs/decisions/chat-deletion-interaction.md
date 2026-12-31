# Reviewing and recovering an own-chat deletion

The [interaction ruling](https://github.com/schlessera/brain-kit/issues/3231)
and [reviewed revision 5](https://github.com/schlessera/brain-kit/issues/3231#issuecomment-6591762689)
apply the [local deletion policy](chat-history-deletion.md) and
[account ownership rules](unowned-and-mixed-chats.md). The host decides
whether the owner may proceed. The client's job is to preserve the intent
the person reviewed, including when a reply goes missing.

## Entry and confirmation

Q1 and Q4 put **Delete chat…** last in the Sessions history row's menu.
A second entry in Chat would add a destructive control to the reading view.
Working omits the item because the task must finish or be stopped separately.
A task can start after review opens, so the host still checks for busy work
at admission. Open task goes to existing Working controls and stops nothing.

Q2 uses a sheet at 320px and a dialog in the desktop pane from 1280px.
The reader sees the current title, owner label, start and last activity,
what will be removed and what will remain. Cancel takes initial focus.
Typing the title would add phone work without protecting against a changed
target. Delete is a separate action. A changed target needs fresh review.
Speech cannot supply consent. A refusal keeps the chat available unless
independent evidence has already closed it.

Messages, replies, tool results, voice transcripts and bound drafts and
attachments are local copies. Saved notes, files, recordings, changes,
continued chats, Inbox, Activity, audit and journal records, provider copies,
exports and backups survive. An older backup can restore the chat's text on
the host, as the [recovery limits](../inbox-recovery.md) describe. It does not
restore the chat everywhere. A browser that saw the retirement keeps its own
permanent fence and can still hide the chat, while a browser without that fence
shows it. A chat the host lists again or a history it answers does not prove a
restore, so neither lifts the fence. The review says this before consent. Offline
devices can keep text until they reconnect and old clients can keep caches.
A new live conversation requires its own disclosed Start.

## Recovery

Q3 and F1 put one status indicator in the Sessions header. A row can vanish
before all stores finish and a permanent warning would consume reading space.
The indicator opens details for each request. The device saves the operation
identity, exact target, reviewed backend and generation, time and device
before submitting. Only closed categories and timestamps can be added.
A different principal sees none of those operations. A confirmed success
does not survive reload.

F2 bounds the checking sheet at ten seconds. Close and Escape are available
immediately. Closing returns focus to the indicator only while the same
Sessions surface still owns focus. Neither dismissal nor time determines
what happened. An unanswered request closes the chat locally. The host's
retirement frame or its specific retired-history response proves closure
without claiming complete cleanup.

D1 chose [read-only receipt lookup](../http-api.md#explicit-chat-deletion-additive-3230)
over a dismissible lifecycle check or sending a deletion again. A repeated
submission can admit a deletion the host never received. Check now sends
one GET. Only the exact operation's authoritative non-admission lifts an
unconfirmed fence. A later retirement frame still applies. A missing route,
a live history, sign-out or a transport error cannot clear the fence.
Retry removal requires evidence of retirement and repeats the reviewed
operation. Pending, partial and unknown stay distinct. Completion requires
every selected store to report removal.

## Local lifetime

Retire the session and its history aliases before a queued callback can
publish. Drop their Working trackers, drafts, answer deliveries, previews
and voice state. Leave independent copies, other tabs' unrelated selections
and other chats intact. On reconnect a fresh owned list can revalidate live
work. Absence from the list alone is inconclusive. An unanswered operation
always needs its own evidence, even if the chat is listed.

A page that locks and signs in again starts over as a cold one does. Until a
hello names the login, every unanswered request on the device hides its chat.
The login that asked then holds its chat until that request is answered. Any
other login, a new sign-in to the same account included, cannot look that
request up. It sees the chat again only once its own list, asked for after its
hello, names it, and a later retirement frame still closes it.

Once a page has met a host that deletes chats, no session row or link of an
earlier login stays when another login takes over. The hello that first brings
chat deletion counts, and so does a change from or to a login the host did not
name. A failed list then leaves the pane empty. The same login keeps its rows.
A page that never met such a host still keeps the earlier rows until its next
list, as it did before.
