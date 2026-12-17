/**
 * How a stopped turn ends up in front of the model (#5690). The runtime writes
 * its own words into a turn the host stopped, the owner cancelled or the host
 * relay refused: an interrupted tool reads "The user doesn't want to take this
 * action right now", a refused model request "Failed to authenticate". Those
 * bytes stay in the provider history. The next turn's new user content carries
 * one short host note instead, worded by cause, once
 * (docs/decisions/host-stop-note.md).
 *
 * The ledger is per turn, on the slot (`RunningTurn.stopLedger`), keyed by turn
 * id like `hostStop`. The note waits on the coordinator for the chat's next
 * turn request, which hands it to the backend's owned new-tail context.
 */
import type { HostStopCause } from "@schlessera/brain-ui-sdk/protocol";
import { HOST_STOP_REASONS } from "./host-stop.js";

/** One turn's top-level tool calls and whether its relay refused a model request (#5690). */
export interface TurnStopLedger {
  readonly turnId: string;
  /** Tool name for each top-level call, in start order, and whether it finished before any stop. */
  readonly calls: Map<string, { readonly name: string; finished: boolean }>;
  /** The turn's terminal failure was the host relay's refusal (`host_refused`). */
  hostRefused: boolean;
}

/** How the previous turn ended, sampled once it has stopped. */
interface TurnEndFacts {
  /** The owner pressed Stop on this turn. */
  readonly ownerCancelled: boolean;
  /** Anything cancelled the turn (the owner, a scope stop, shutdown). */
  readonly cancelled: boolean;
  /** The turn's abort signal fired. */
  readonly aborted: boolean;
  /** The host's time limit ended it: not a host stop for this note. */
  readonly timedOut: boolean;
  readonly hostStop: HostStopCause | undefined;
  readonly ledger: TurnStopLedger | undefined;
}

/** The owner-cancel note, exactly as #5690 words it. It never says the owner did not refuse the calls. */
export const OWNER_CANCEL_NOTE =
  "The owner stopped the previous turn. Do not resume the interrupted calls unless asked.";

/** At most this many tool names are listed; the rest are counted. */
const NAMED_CALLS = 8;

/** The interrupted calls' tool names, in start order, each once with its count. */
function interruptedCalls(ledger: TurnStopLedger | undefined): string | undefined {
  if (!ledger) return undefined;
  const counts = new Map<string, number>();
  for (const call of ledger.calls.values())
    if (!call.finished) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
  if (!counts.size) return undefined;
  const named = [...counts].map(([name, count]) => (count > 1 ? `${name} (${count})` : name));
  const shown = named.slice(0, NAMED_CALLS).join(", ");
  return named.length > NAMED_CALLS ? `${shown} and ${named.length - NAMED_CALLS} more` : shown;
}

/**
 * The note the next turn carries, or undefined when the turn ended any other way: completed (an ask that deferred its
 * answer included), failed for another cause, or ended by the time limit. A host stop outranks a cancel that landed
 * while it unwound, as its outcome does (`cancelledFirst`, `packages/ui-server/src/ws/session-run/outcome.ts`).
 */
export function previousTurnNote(facts: TurnEndFacts): string | undefined {
  const calls = interruptedCalls(facts.ledger);
  const host = (stop: string) =>
    [
      stop,
      calls ? `Interrupted tool calls: ${calls}.` : undefined,
      "The owner did not refuse anything and no credential failed: tool results or errors in that turn that say the user does not want an action, or that authentication failed, came from the host.",
    ]
      .filter(Boolean)
      .join(" ");
  if (facts.ownerCancelled && !facts.hostStop) return OWNER_CANCEL_NOTE;
  if (facts.hostStop) {
    const why = HOST_STOP_REASONS[facts.hostStop].replace(/^Stopped by the host: /, "");
    return host(`The host stopped the previous turn because ${why}.`);
  }
  if ((facts.cancelled || facts.aborted) && !facts.timedOut)
    return host("The host stopped the previous turn.");
  if (facts.ledger?.hostRefused)
    return host("The host's inference relay refused the previous turn's model request.");
  return undefined;
}
