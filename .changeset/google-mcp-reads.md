---
"@schlessera/brain-common": patch
---

Add the internal Google Workspace MCP transport and project Gmail reads from validated structured content. A Gmail search reads only the hits that do not list their whole thread, and files those reads' approval requests under the search. The approval callback receives Google's message, question and choice labels. While labels are hidden, a search omits a hit whose thread read fails and keeps the visible hits, account-level failures and cancellation (#4553). Each omission's cause stays outside the model-facing page, for the owner's diagnostics.
