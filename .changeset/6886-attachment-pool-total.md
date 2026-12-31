---
"@schlessera/brain-ui-server": patch
---

Admitting an upload reads a stored total of the attachment pool instead of adding up every stored original. A migration seeds the total, each write keeps it exact, and the server recomputes it at start; if it was wrong, the correction is logged and recorded in the database. Should the total ever be missing while the server runs, the next upload restores and records it. The pool's size and its refusals are unchanged.
