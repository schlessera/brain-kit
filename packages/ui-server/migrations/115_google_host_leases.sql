-- One row per running host instance (#5604): its host epoch, the random id it
-- makes at start, renewed on a timer and expired at a clean shutdown. Host
-- start settles or drops only the rows whose host epoch holds no live lease.
CREATE TABLE google_host_leases (
  host_epoch TEXT NOT NULL PRIMARY KEY,
  started_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- The host whose write or undo the row is while it runs (#5604); NULL before the lease.
ALTER TABLE google_inverses ADD COLUMN host_epoch TEXT;
-- Why and when host start set the row aside, its record kept as stored (#5604).
ALTER TABLE google_inverses ADD COLUMN set_aside_reason TEXT;
ALTER TABLE google_inverses ADD COLUMN set_aside_at INTEGER
  CHECK ((set_aside_reason IS NULL) = (set_aside_at IS NULL));
