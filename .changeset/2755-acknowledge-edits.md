---
"@schlessera/brain": minor
---

Tie mechanical-edit acknowledgements to indexed paths and content hashes in schema 18. Use `brain accept-mtime --revoke [path]` to flag edits again, including when another device accepted them concurrently. Accepting the same content again records nothing new. Date baselines from older indexes carry over. A markdown document is now identified by its bytes, so one with invalid UTF-8 is indexed again once, and `brain eval` compares the same bytes.
