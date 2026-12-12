---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

Add `GoogleReadAnsweredLine` and `GoogleReadGrantList`, the Google read card's
quieter siblings: a line for a mail read the host answered without a card (or
for a run of reads that name one call), opening to Google's dialog rendered
inert, and the chat's read grants with their times and counts, unconfirmed
when the host could not be asked. The transcript draws each answered read as
its own line, once, at the end of its turn, lists the chat's grants beside its
network grants, reads that list again whenever it may have changed, and ends a
grant from its line or its row with one call per press.

- On a narrow answered line, "Google asked to …" is cut before the outcome, and an outcome wider than the whole line, such as a session grant's run with one answer withheld beside End grant, wraps onto a second line, so "withheld" or what answered always shows whole (#5604).
- The chat checks every row of every grant list answer it receives, from its own client or from an api passed to the root (`BrainUiRootOptions.api`) (#5394, #5400): a string id, 1 to 200 characters long (the range the End route accepts) and unique in the answer; an operation Brain knows; times a date can hold, with the grant time no later than its lapse; whole non-negative counts, with a limit of at least 1 and an answered count at most its limit. An answer with any row that fails, or one that throws as it is read, counts as a failed read: the grants last listed stay on screen as unconfirmed, with no End, until a read succeeds again. A row at a boundary (as many answered as its limit, granted as it lapses, a 200-character id) is listed live.
- A failed list read reports its cause through the connection store's `reportError` (#5401): `GOOGLE_READ_GRANTS_REFUSED` when the request was answered with an error status, `GOOGLE_READ_GRANTS_UNREADABLE` when its answer could not be read or was not a list Brain can trust, and `GOOGLE_READ_GRANTS_UNREACHABLE`, whose words claim no cause, for no answer or a failure Brain cannot place. Each kind is reported once per chat until a read for that chat succeeds; the report changes nothing the list draws.
- A failed End reports its cause on every press (#5424): `GOOGLE_READ_GRANT_END_REFUSED` when the request was answered with an error status, which a proxy's error page can be too, `GOOGLE_READ_GRANT_END_UNREADABLE` when its answer could not be decoded, and `GOOGLE_READ_GRANT_END_UNREACHABLE`, whose words claim no cause, for any other failure. Neither refused message says the host sent the error (#5440).
- An End refused with a 4xx status only clears the grant's ending mark and reads nothing, so a grant the list still holds as live can be ended again. An End whose answer could not be read, never arrived, or was an error status that is not a 4xx, such as a proxy's 502 or 504 or the host's own 503, reads the grant list again once (#5439, #5454). Until that read answers, the list shows as unconfirmed and offers no End; the read then shows the grant ended when the host no longer lists it, or live with its End ready when it does. A failed reread is reported as the list's own failure. This holds for the default client and for an api passed to the root.
- `GoogleReadGrantList`'s `onEnd` returns a promise (#5584). A click followed by Enter sends one request, and every End holds, still focusable and with its name unchanged, until that promise settles or while a grant is marked `ending`, which reads Ending…. The list says Ending… in its one status region while a request runs, before a failed read or a failed check when both apply, so neither is lost. The chat passes each end's own promise.
