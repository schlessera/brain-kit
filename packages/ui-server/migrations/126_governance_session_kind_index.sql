-- Cover session-scoped governance_events lookups by (session_id, kind),
-- such as contactedHosts(db, sessionId) on egress checks (#6205).
CREATE INDEX IF NOT EXISTS idx_governance_events_session_kind
  ON governance_events(session_id, kind, id);
