# Calendar writes require a fresh approval

The [Calendar ruling](https://github.com/schlessera/brain-kit/issues/4220)
of 2026-12-14 extends [Google Workspace](google-workspace.md) ruling 2.
It supersedes the plan's ETag and private-calendar undo assumptions.

## Visibility and consent

Calendar MCP has no ACL read. A calendar may be shared even when an event
has no guests. Treat every change as irreversible. Show the owner the exact
target, before and after values, audience and notification choice. Require
one unedited card answer per call, including with an operation override of
`allow`. Voice, remembered consent and session allowances cannot approve it.
Send the notification choice explicitly. Omitting it can cause Google to
email guests. Calendar write access requires a separate OAuth scope.

## What an approval covers

Google's [event read](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/get_event)
includes an update time but no ETag. Its
[update](https://developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/update_event)
has no conditional write. Bind the card to the entire event received from
Google, including fields omitted from the display. After approval, under
the account write lock, read again and compare the full snapshot. Refuse
a missing, ambiguous or changed event. Apply the same rule to deletion
and RSVP. Refuse a recurrence scope the exact target cannot represent.

The lock serializes changes within this host. Another client may still edit
between the final read and dispatch. The maintainer accepts that race.
Keep the MCP boundary. Never retry an uncertain change.

## Journal

A confirmed create or edit can support a new change. Removing a created
event or restoring edited fields may itself have visible effects. Show the
proposed change on its own card and check today's policy, account, audience
and entire recorded post-write event under lock. Refuse stale, expired or
incomplete evidence. A journal click never authorizes dispatch. A second
change cannot retract notifications. Deletion and RSVP have no compensation.
