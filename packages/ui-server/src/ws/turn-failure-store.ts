/** Pure SQLite persistence for recorded turn failures, decoupled from replay/host-runtime helpers. */
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import type { TurnFailure } from "@schlessera/brain-ui-sdk/protocol";

export interface RecordedTurnFailure {
  turnId: string;
  assistantOrdinal: number;
  /** The answer's transcript digest, with the entry that ended it where the transcript names one (`recordDigest`). */
  prefixDigest: string;
  failure: TurnFailure;
}

export function saveTurnFailure(
  db: Database,
  sessionId: string,
  backendId: string,
  record: RecordedTurnFailure,
): boolean {
  db.query(`INSERT INTO turn_failures (session_id, backend_id, assistant_ordinal, turn_id, prefix_digest, failure_json)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, backend_id, assistant_ordinal, prefix_digest) DO NOTHING`).run(
    sessionId,
    backendId,
    record.assistantOrdinal,
    record.turnId,
    record.prefixDigest,
    JSON.stringify(record.failure),
  );
  const stored = db
    .query(
      "SELECT turn_id,failure_json FROM turn_failures WHERE session_id=? AND backend_id=? AND assistant_ordinal=? AND prefix_digest=?",
    )
    .get(sessionId, backendId, record.assistantOrdinal, record.prefixDigest) as {
    turn_id: string;
    failure_json: string;
  } | null;
  return (
    stored?.turn_id === record.turnId &&
    isDeepStrictEqual(JSON.parse(stored.failure_json), JSON.parse(JSON.stringify(record.failure)))
  );
}
