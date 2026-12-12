-- An original keeps the account that uploaded it after the uploader's login is
-- pruned (#5948), as 089 and 091 did for a chat's records (#3962, #4138). An
-- original reads back only to its uploader's account or to one that may act on
-- a chat naming it, and a draft or an outgoing snapshot names no chat: once
-- cleanup deleted the uploading owner login (30 days after it expired or was
-- revoked), another owner login could no longer read its own draft's file.
--
-- `created_by_account` sits beside `created_by`. The server writes it from the
-- principal row when the original is recorded: 'owner' for an owner login,
-- NULL for a principal whose account is only itself (an agent, an ambient
-- identity, a system principal). `created_by` stays the attribution and is
-- never rewritten. The account is evidence, not a credential: the reader still
-- has to be a current, authorized login of that account.
--
-- Legacy rows gain an account only from verified evidence: a principal row
-- that still exists and is an owner login. A row whose uploader is already
-- gone keeps NULL and stays unknown, so it still reads only to that uploader.
-- Nothing is owner by default.
ALTER TABLE attachment_files ADD COLUMN created_by_account TEXT;
UPDATE attachment_files SET created_by_account='owner'
 WHERE created_by IN (SELECT id FROM principals WHERE kind='owner');
