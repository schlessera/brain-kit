---
"@schlessera/brain-ui-server": minor
---

The `google_availability` governance event no longer loses or repeats a change of the host's Google availability. A change the governance writer could not record now stays queued in the host's memory and is tried again, in the order the changes were seen and before any later one, at the next change or after a growing wait of at most five minutes; its host-log WARN is written once per change. The newest `google_availability` event is kept past the 90-day retention of events in no session, so after a restart an unchanged home check refusal is not recorded again and a repaired one still gets its end. A token refresh Google refused as revoked while the home check refused no longer hides the end of that refusal from the record once the home is repaired.
