-- How large a conversation's provider requests have become (#5695): one row
-- per conversation, rewritten at the end of each settled turn. Host-internal;
-- it never enters the provider-facing conversation.
--   baseline_tokens    prompt-side tokens of the session's first main-thread
--                      request, whichever turn made it; written once. A row
--                      whose columns are all NULL marks a session that
--                      started here before any request was observed
--   prompt_tokens      prompt-side tokens of the last settled turn's final
--                      main-thread request
--   observed_at        when that turn settled (Unix milliseconds)
--   cache_lifetime_ms  the provider cache lifetime last reported for the
--                      session; NULL when none was ever reported
CREATE TABLE session_context_size (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  baseline_tokens INTEGER,
  prompt_tokens INTEGER,
  observed_at INTEGER,
  cache_lifetime_ms INTEGER
);
