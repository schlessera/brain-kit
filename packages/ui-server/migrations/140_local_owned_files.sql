-- Files and directories a local server created in the opened repository
-- (#3138, #3140): the only ones it may remove without being asked. `identity`
-- is the inode and its birth time, which a copy never keeps. `origin` is that
-- of the database file that recorded it, so a copied state directory owns
-- nothing. `maker` is the server process, for work it may still be doing.
CREATE TABLE local_owned_files (
  origin TEXT NOT NULL,
  identity TEXT NOT NULL,
  maker TEXT NOT NULL,
  PRIMARY KEY (origin, identity)
);
