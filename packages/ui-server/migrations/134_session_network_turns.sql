-- What each turn's Network requests came to (#6570): one row per turn that made
-- any, for the line the chat shows at that turn. Display data only: it never
-- enters the provider-facing conversation and never decides a connection.
--   tally    the turn's `NetworkTurnTally` as JSON, bounded by distinct hosts
--   settled  1 once the turn's last count is stored. A row still at 0 whose
--            turn no longer runs holds a lower bound, and is read as one
CREATE TABLE session_network_turns (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  turn_id TEXT NOT NULL,
  tally TEXT NOT NULL,
  settled INTEGER NOT NULL CHECK (settled IN (0, 1)),
  PRIMARY KEY (session_id, turn_id)
);
