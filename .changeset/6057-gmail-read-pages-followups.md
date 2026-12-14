---
"@schlessera/brain-common": patch
"@schlessera/brain": patch
"@schlessera/brain-ui-kit": patch
"@schlessera/brain-ui-react": patch
---

A Gmail draft read whose headers and labels leave no room for any of its body refuses `too_large` / `result_budget`, as a message read does, and names `view: "structured"` when that read fits: a draft read takes no `body_offset`, so it never answers an empty slice that nothing could continue (#6057). `brain google --help` says each read and search result is held to 40,000 characters as `--json` prints it, its line end included. In the chat, a Gmail message slice that starts past the body's start offers "Show the rest": the body after the slice, shown once the full body still holds the slice where Brain read it. When it does not, the rest says the message in Gmail no longer has what Brain read in the same place (`GmailMessage` passes the slice to the shared detail section). A display body the route cut before the slice ends is never called changed.
