---
"@schlessera/brain-common": patch
"@schlessera/brain-backend-claude": patch
"@schlessera/brain-backend-pi": patch
---

Keep each saved reply's own tool results when a later turn, or a later step of one turn, uses the same call ID. Claude history gave every call of one ID the last result, so an unanswered question could show the answer of another turn. Pi could do so when a later turn held a result without its call, and lost the first of two results when one step used an ID twice. A call with no result now stays without one when a later step of its turn is answered. Stored and provider-facing history are unchanged.
