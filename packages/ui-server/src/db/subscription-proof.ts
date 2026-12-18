/** Durable Claude subscription proof helpers, decoupled from agent monitor logic for write workers. */
import type { Database } from "bun:sqlite";
import { getSetting, setSetting } from "./settings.js";

/** Where the last proof is kept once it is read, so detail retention cannot take it. */
export const LAST_PROVEN_SETTING = "subscription.lastProvenTurnAt";

/**
 * The last successful root turn that ran on the subscription, from the
 * activity store: it survives a restart, unlike anything held in memory. The
 * store prunes span detail after its retention window, so every read also
 * keeps the answer in the settings table, and the later of the two wins.
 */
export function lastSubscriptionTurnAt(db: Database): number | null {
  const row = db
    .query(
      `SELECT MAX(ended_at) AS at FROM activity_spans
       WHERE parent_span_id IS NULL AND kind = 'turn' AND outcome = 'success'
         AND json_extract(attrs, '$."brain.billing_observed"') = 'subscription'`,
    )
    .get() as { at: number | null } | null;
  const fromSpans = row?.at ?? null;
  if (fromSpans !== null) keepSubscriptionProof(db, fromSpans);
  return getSetting<number | null>(db, LAST_PROVEN_SETTING, null);
}

/** Keep `at` as the last proof, unless a later one is already kept. */
export function keepSubscriptionProof(db: Database, at: number): void {
  const kept = getSetting<number | null>(db, LAST_PROVEN_SETTING, null);
  if (kept === null || at > kept) setSetting(db, LAST_PROVEN_SETTING, at);
}
