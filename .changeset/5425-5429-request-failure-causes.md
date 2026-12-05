---
"@schlessera/brain-ui-react": patch
---

An api passed to the root (`BrainUiRootOptions.api`) that rejects with a reason which throws as it is examined now hands the caller that same reason (#5425). The Marked untrusted list, a file's untrusted mark, a managed worktree's private details and the draft indicator's Check again now treat a failed request as a sign-out only when the root's sign-in actually ended, and otherwise say "Couldn't load this list.", "Couldn't check the untrusted mark", "Couldn't load the details. Nothing was changed." or "Couldn't check. Try again." instead of waiting for a sign-in or saying the brain could not be reached (#5429).
