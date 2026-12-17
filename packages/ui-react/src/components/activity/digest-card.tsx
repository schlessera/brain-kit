import { DigestCardBody } from "./digest-card-body.js";
import { DigestCardGate, msUntilNextSlot } from "./digest-card-gate.js";

/**
 * The while-you-were-away card: presented PROACTIVELY on app open when a
 * fresh digest exists (planning decision — built passively, the flow
 * collapses back into asking the agent what happened). Once per digest:
 * dismissing persists server-side, so a phone and a laptop don't each nag.
 * An empty window stays quiet — no card for "nothing happened". The window
 * is labeled: the card says what period it covers, never implies "now".
 *
 * This is the container (S7): the fetch, the once-per-digest rule and the
 * dismissal live in `DigestCardGate`; `DigestSummary` draws the kit `DigestCard`.
 */
export function DigestCard() {
  return <DigestCardGate Body={DigestCardBody} />;
}

export { msUntilNextSlot };
