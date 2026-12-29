---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-server": minor
"@schlessera/brain-backend-pi": minor
---

A Pi chat can read back a stored web result after its web executor ended, the server restarted or the chat was resumed (#2766). The host keeps the results of `web_search`, `fetch_content` and `source_check` in its UI database for 60 minutes, at most 64 results and 16 MiB per chat and 64 MiB in total, and drops the oldest first. Set lower or higher bounds with `BRAIN_UI_WEB_RESULT_RETENTION_MINUTES`, `BRAIN_UI_WEB_RESULT_SESSION_MIB` and `BRAIN_UI_WEB_RESULT_TOTAL_MIB`. A result is readable only by the login and chat that made it. `get_search_content` gains two error codes: `result_expired` for a result past its retention, and `result_unavailable` for one dropped for a quota, made under another web configuration or credential, or too large to keep. Neither searches again. Deleting a chat removes its stored results.
