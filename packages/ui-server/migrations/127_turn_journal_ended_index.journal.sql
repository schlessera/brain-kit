-- Partial indexes for open-turn and ended-turn scans on turn_journal_turns (#6205).
CREATE INDEX journal.turn_journal_turns_open
  ON turn_journal_turns(started_at)
  WHERE ended_at IS NULL;
CREATE INDEX journal.turn_journal_turns_ended
  ON turn_journal_turns(ended_at)
  WHERE ended_at IS NOT NULL;
