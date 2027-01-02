-- An Activity list asks which principals its rows name, and with which kinds,
-- on every reconnect and request (#6943). These let it step from one distinct
-- principal to the next instead of reading every turn and rollup ever kept.
CREATE INDEX activity_turn_clients_principal ON activity_turn_clients(principal_id);
CREATE INDEX idx_activity_rollups_principal
  ON activity_run_rollups(principal_id, principal_kind);
