---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-react": patch
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-common": patch
---

**A Google read card whose answer never left says so, its answered line never cuts its outcome, and Check again names the tools Google changed (#5604).**

- A read card's allowing answer whose request was stopped before it reached Google now reads "Withheld" on the card, as an answered item's line does, instead of "Allowed once". The host sends the card's `tool_resolution` again, still `granted`, with the additive `withheld: { reason }`, the same reason token the audit records; a later reply's resolution carries it too. Once the disconnect fence took the read's call, nothing more is sent to the chat. A denial is never marked.
- The read card's answered line keeps its outcome whole, as an answered item's line does: on a narrow screen what was read is cut first and Google's first line takes only the room left, and an outcome wider than the line, such as a long label of Google's, wraps instead of being cut.
- Settings' endpoint check lists each catalog as `brain google status --catalog` does and adds `incompatibleTools` to each endpoint (additive): the tools Brain uses that Google still lists but changed, so their input no longer takes what Brain sends. `missingTools` still names every tool Brain can no longer call. The section draws the changed tools on their own line ("Changed a tool Brain uses: …"), and Check again's announcement counts them as changed. Live tools Brain does not use are never shown.
