-- The host whose read a read answer is (#5604 item 29): the host epoch it
-- holds its lease on (115). Host start deletes a read answer still waiting to
-- be chosen only when that host's lease has lapsed, or when it names none:
-- an answer recorded before this migration.
ALTER TABLE google_read_answers ADD COLUMN host_epoch TEXT;
