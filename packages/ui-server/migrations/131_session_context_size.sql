-- How large a conversation's provider requests have become (#5695): one row
-- per conversation, rewritten at the end of each settled turn. Host-internal;
-- it never enters the provider-facing conversation.
--   baseline_tokens    prompt-side tokens of the session's first main-thread
--                      request; written once, from the turn that started it
--   prompt_tokens      prompt-side tokens of the last settled turn's final
--                      main-thread request
--   observed_at        when that turn settled (Unix milliseconds)
--   cache_lifetime_ms  the provider cache lifetime last reported for the
--                      session; NULL when none was ever reported
CREATE TABLE session_context_size (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  baseline_tokens INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL,
  observed_at INTEGER NOT NULL,
  cache_lifetime_ms INTEGER
);
