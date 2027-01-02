---
"@schlessera/brain-ui-server": patch
---

Listing scheduled tasks reads only the page asked for, and looking one up by ID, as a cancellation from a chat does, reads only that task. Both used to read every task the host keeps before choosing. A migration adds three indexes. Which tasks each caller sees, their order, pages and cursors are unchanged.
