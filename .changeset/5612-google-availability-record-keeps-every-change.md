---
"@schlessera/brain-ui-server": minor
---

**The new governance event `google_availability` keeps each change of the host's Google availability into, between or out of a refusal by the Google home's check (a `home_*` reason), once per change and across a restart, so the cause stays visible after it is fixed or the host redeploys (#5612).** The host also logs each change at WARN.

- A change the governance writer could not record stays queued in the host's memory and is tried again, in the order the changes were seen and before any later one, at the next change or after a growing wait of at most five minutes. Its host-log WARN is written once per change.
- A retry whose dedupe key already holds a different availability change, or the same one stamped at another time, is refused as a conflict and recorded under a fresh key. A genuine lost acknowledgement of the same change is a success.
- The newest `google_availability` event is kept past the 90-day retention of events in no session, so after a restart an unchanged home check refusal is not recorded again and a repaired one still gets its end. The event a newer one replaces is pruned in that newer event's own insert once it is past that retention.
- A token refresh Google refused as revoked while the home check refused does not hide the end of that refusal from the record once the home is repaired.
- When the last recorded change cannot be read, the host reads it again at each later change and after a growing wait. It records a change that begins a home check refusal at once with `previous: null`, which may repeat a begin recorded before the start unless the read recovers before that write lands, and keeps any other change queued until the read succeeds. It logs one WARN when the last change becomes unreadable and one when it is known again.
- At most 32 changes stay queued, the change the writer keeps refusing included. Past that, the ones between the refused change and the newest are collapsed into a single change from the one to the other, so a consumer of the events sees one change where several happened, with one WARN. A server that stops with changes still queued logs a WARN that names them.
