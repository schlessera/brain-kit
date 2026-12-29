-- The session evidence export (#2776) pages one session's roots, a run's
-- spans and a session's pruned runs in (started_at, key) order. Each seek
-- reads the next key from its index, so a page never sorts. Root and rollup
-- indexes are partial: tool spans and background runs pay no extra write. A
-- later rebuild of activity_spans must recreate the first three.
CREATE INDEX idx_activity_spans_session_root_order ON activity_spans(session_id, started_at, span_id)
  WHERE session_id IS NOT NULL AND parent_span_id IS NULL;
-- An older root may name its session only in its attributes.
CREATE INDEX idx_activity_spans_attribute_root_order
  ON activity_spans(json_extract(attrs, '$."session.id"'), started_at, span_id)
  WHERE session_id IS NULL AND parent_span_id IS NULL AND json_valid(attrs);
-- Replaces the shorter run index: the same queries use its prefix. That index
-- also broke equal start times by insertion; readers now ask for that order.
DROP INDEX idx_activity_spans_run;
CREATE INDEX idx_activity_spans_run_order ON activity_spans(run_id, started_at, span_id);
-- Replaces the shorter session index in the same way.
DROP INDEX idx_activity_rollups_session;
CREATE INDEX idx_activity_rollups_session_order ON activity_run_rollups(session_id, started_at, run_id)
  WHERE session_id IS NOT NULL;
