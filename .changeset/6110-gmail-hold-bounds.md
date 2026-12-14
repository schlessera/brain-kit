---
"@schlessera/brain-ui-server": patch
---

A Gmail write whose confirmation meets a transient hold starts its bounded wait for that hold where it is first met, as Google asks or at the allowed answer's last check, and that answer leaves only before the bound ends, its token wait included: an answer whose last check runs past it is never sent, even when the hold cleared meanwhile, and the write refuses `unavailable/brain_busy` with the confirmation withheld as `brain_busy` (#6110). A Gmail thread, message or draft read whose own approval, or its label pre-read's, a hold keeps from an answer refuses `unavailable/brain_busy` while a label is hidden, as with nothing hidden, never `not_found`: a hold says nothing about the target. A host effect gated on its turn's earlier journal work (`afterHolds`) never starts once that work finished only past the wait bound, or was still running at it; a cancelled or revoked turn is answered by the effect's own check.
