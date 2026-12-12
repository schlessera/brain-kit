-- One host's named inputs are accepted as one decision (#5979): every covered
-- input keeps its own immutable decision row, and all of them name the same
-- review request. So a request may now own several rows. SQLite cannot drop a
-- UNIQUE key in place, so the table is rebuilt exactly as 081 made it with
-- only `request_id` no longer unique, every row kept as it was. An input still
-- has at most one decision (`occurrence_id` stays unique).
--
-- `google_normal_allowance_sessions` and the triggers that read it name this
-- table, so the rename runs in legacy mode, which leaves those references as
-- written; they resolve to the rebuilt table. Dropping the table drops its own
-- triggers, which are made again below exactly as 081, 089 and 113 left them.
PRAGMA legacy_alter_table=ON;
CREATE TABLE safety_decisions_next (
  id TEXT PRIMARY KEY, occurrence_id TEXT NOT NULL UNIQUE REFERENCES safety_records(id),
  session_id TEXT NOT NULL, history_owner_id TEXT NOT NULL, generation TEXT NOT NULL,
  sequence TEXT NOT NULL UNIQUE, principal_id TEXT NOT NULL, request_id TEXT NOT NULL,
  decided_at INTEGER NOT NULL, verdict TEXT NOT NULL CHECK(verdict='safe'),
  channel TEXT NOT NULL CHECK(channel IN ('owner_settings','owner_history'))
);
INSERT INTO safety_decisions_next (id, occurrence_id, session_id, history_owner_id, generation,
    sequence, principal_id, request_id, decided_at, verdict, channel)
  SELECT id, occurrence_id, session_id, history_owner_id, generation,
    sequence, principal_id, request_id, decided_at, verdict, channel FROM safety_decisions;
DROP TABLE safety_decisions;
ALTER TABLE safety_decisions_next RENAME TO safety_decisions;
PRAGMA legacy_alter_table=OFF;
CREATE INDEX safety_decisions_request ON safety_decisions(request_id);
-- The unique key made a request's second decision impossible. Its replacement:
-- a request's decisions are written only by the transaction that ends it, so a
-- request whose receipt is already terminal takes no further decision.
CREATE TRIGGER safety_decision_request_open BEFORE INSERT ON safety_decisions
 WHEN EXISTS (SELECT 1 FROM safety_review_requests WHERE id=NEW.request_id AND terminal_at IS NOT NULL)
 BEGIN SELECT RAISE(ABORT,'safety review request already decided'); END;
CREATE TRIGGER safety_decisions_immutable BEFORE UPDATE ON safety_decisions BEGIN SELECT RAISE(ABORT,'immutable safety decision'); END;

CREATE TRIGGER safety_decision_identity BEFORE INSERT ON safety_decisions
 WHEN NOT EXISTS (
 SELECT 1 FROM safety_records r JOIN safety_collections c ON c.id=r.collection_id
 JOIN safety_sessions s ON s.session_id=NEW.session_id
 WHERE r.id=NEW.occurrence_id AND r.kind='occurrence'
 AND s.history_owner_id=NEW.history_owner_id AND s.generation=NEW.generation
 AND (s.principal_account IS NULL OR (s.principal_account IS 'owner'
   AND NOT EXISTS (SELECT 1 FROM principals WHERE id=s.principal_id AND kind<>'owner')))
 AND (s.principal_id=NEW.principal_id OR (
   (s.principal_account IS 'owner' OR EXISTS (SELECT 1 FROM principals WHERE id=s.principal_id AND kind='owner'))
   AND EXISTS (SELECT 1 FROM principals WHERE id=NEW.principal_id AND kind='owner')))
 AND (c.principal_account IS NULL OR (c.principal_account IS 'owner'
   AND NOT EXISTS (SELECT 1 FROM principals WHERE id=c.principal_id AND kind<>'owner')))
 AND (c.principal_id=NEW.principal_id OR (
   (c.principal_account IS 'owner' OR EXISTS (SELECT 1 FROM principals WHERE id=c.principal_id AND kind='owner'))
   AND EXISTS (SELECT 1 FROM principals WHERE id=NEW.principal_id AND kind='owner')))
 AND c.generation=s.generation
 AND (c.session_id=s.session_id OR (c.generation=s.generation AND (
   c.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=s.history_owner_id),s.history_owner_id)
   OR c.history_owner_id IN (SELECT id FROM dialogue_aliases WHERE owner_id=
     COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=s.history_owner_id),s.history_owner_id)))))
 AND NOT EXISTS (SELECT 1 FROM safety_retired_turns WHERE turn_id=c.turn_id)
 AND NOT EXISTS (SELECT 1 FROM chat_retired_identities WHERE kind='session' AND id=s.session_id)
 AND NOT EXISTS (SELECT 1 FROM chat_retired_identities WHERE kind='dialogue_owner' AND id=s.history_owner_id)
 AND NOT EXISTS (SELECT 1 FROM chat_retired_identities WHERE kind='dialogue_owner' AND id=
   COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=s.history_owner_id),s.history_owner_id))
 AND NOT EXISTS (SELECT 1 FROM dialogue_owners d WHERE d.id=
   COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=s.history_owner_id),s.history_owner_id)
   AND (CAST(d.generation AS TEXT) IS NOT NEW.generation
     OR NOT (d.principal_account IS NULL OR (d.principal_account IS 'owner'
       AND NOT EXISTS (SELECT 1 FROM principals WHERE id=d.principal_id AND kind<>'owner')))
     OR NOT (d.principal_id IS NEW.principal_id OR (
       (d.principal_account IS 'owner' OR EXISTS (SELECT 1 FROM principals WHERE id=d.principal_id AND kind='owner'))
       AND EXISTS (SELECT 1 FROM principals WHERE id=NEW.principal_id AND kind='owner')))))
 AND COALESCE((SELECT x.state FROM safety_records x WHERE x.occurrence_id=r.id AND x.kind='exposure'
   ORDER BY length(x.sequence) DESC,x.sequence DESC LIMIT 1),r.state)='finalized'
 ) BEGIN SELECT RAISE(ABORT,'safety decision identity or exposure mismatch'); END;

CREATE TRIGGER google_continuity_safety_decisions_insert AFTER INSERT ON safety_decisions
WHEN EXISTS (SELECT 1 FROM google_session_allowances LIMIT 1)
  AND EXISTS (SELECT 1 FROM google_session_allowances WHERE session_id IN (SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
    ) affected))
BEGIN
  DELETE FROM google_session_allowances WHERE session_id IN (
    SELECT session_id FROM google_normal_allowance_sessions WHERE session_id IN (SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
    ) affected)
  );
END;

CREATE TRIGGER google_continuity_safety_decisions_update AFTER UPDATE ON safety_decisions
WHEN EXISTS (SELECT 1 FROM google_session_allowances LIMIT 1)
  AND EXISTS (SELECT 1 FROM google_session_allowances WHERE session_id IN (SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
    ) affected UNION SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
    ) affected))
BEGIN
  DELETE FROM google_session_allowances WHERE session_id IN (
    SELECT session_id FROM google_normal_allowance_sessions WHERE session_id IN (SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
    ) affected UNION SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=NEW.occurrence_id)
    ) affected)
  );
END;

CREATE TRIGGER google_continuity_safety_decisions_delete AFTER DELETE ON safety_decisions
WHEN EXISTS (SELECT 1 FROM google_session_allowances LIMIT 1)
  AND EXISTS (SELECT 1 FROM google_session_allowances WHERE session_id IN (SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
    ) affected))
BEGIN
  DELETE FROM google_session_allowances WHERE session_id IN (
    SELECT session_id FROM google_normal_allowance_sessions WHERE session_id IN (SELECT affected.session_id FROM (
      SELECT c.session_id FROM safety_collections c WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
          AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
      UNION SELECT s.session_id FROM safety_collections c
        CROSS JOIN dialogue_aliases a INDEXED BY google_dialogue_aliases_owner
        ON a.owner_id=COALESCE((SELECT owner_id FROM dialogue_aliases WHERE id=c.history_owner_id),c.history_owner_id)
        CROSS JOIN safety_sessions s INDEXED BY google_safety_sessions_owner
        ON s.history_owner_id=a.id AND s.generation=c.generation WHERE c.id=(SELECT collection_id FROM safety_records WHERE id=OLD.occurrence_id)
    ) affected)
  );
END;
