-- When a retained failed request was first sent (#5692). NULL means unknown,
-- never "now": a row retained before this column, or by a turn whose send
-- time was not known, retries without one.
ALTER TABLE retry_requests ADD COLUMN sent_at INTEGER;
-- A Retry-on destination's first user message (#5692): where the retained
-- request starts in its text (0 when it was sent verbatim) and when that
-- request was first sent. Both NULL on every other message.
ALTER TABLE message_sources ADD COLUMN retried_offset INTEGER;
ALTER TABLE message_sources ADD COLUMN retried_sent_at INTEGER;
