-- What a turn could do to repositories (#6762): the chat's choice when the turn
-- was admitted, and whether its worker got a writable workspaces/. Earlier rows
-- and rows an older release writes remain NULL, which is unknown.
ALTER TABLE journal.turn_journal_turns ADD COLUMN code_changes_allowed INTEGER CHECK (code_changes_allowed IN (0, 1));
ALTER TABLE journal.turn_journal_turns ADD COLUMN workspaces_writable INTEGER CHECK (workspaces_writable IN (0, 1));
