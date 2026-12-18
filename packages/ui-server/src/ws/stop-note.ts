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
import { isHostRefusalMessage } from "@schlessera/brain-ui-sdk/internal";
import { BudgetUnavailable } from "../brain/turn-budgets.js";
import { SCOPE_STOPPED_BY_OWNER } from "../brain/turn-scope.js";
import { HOST_STOP_REASONS } from "./host-stop.js";

/** One turn's top-level tool calls and the relay refusal that ended it (#5690). */
export interface TurnStopLedger {
  readonly turnId: string;
  /** Tool name for each top-level call, in start order, and whether it finished before any stop. */
  readonly calls: Map<string, { readonly name: string; finished: boolean }>;
  /**
   * The turn's terminal failure was the host relay's refusal (`host_refused`): the host's own sentence for it
   * (`hostRefusalMessage`), or null when the failure carried no such sentence.
   */
  refusal?: string | null;
  /** That failure's HTTP status, when it carried one: an admission refusal (403) or cancellation (499) is no credential's. */
  refusalStatus?: number | undefined;
  /** The model answered in this turn (text, thinking or a tool call), so its request carried the turn's prompt. */
  responded?: boolean;
}

/** How many earlier stops' notes travel beside the latest one (#5690): stops in a row before the model answers. */
export const EARLIER_NOTES_KEPT = 3;

/** A host note and the stop it describes, by that turn's id (#5690). */
export interface StopNote {
  readonly id: string;
  readonly text: string;
  /**
   * The still-pending notes of the stops before, oldest first, when the turns that ended since showed no answer: they
   * may or may not have delivered them, which only the backend's owned store knows, so each travels under its own
   * identity. At most `EARLIER_NOTES_KEPT`: an older one drops.
   */
  readonly earlier?: readonly { readonly id: string; readonly text: string }[];
}

/** How the previous turn ended, sampled once it has stopped. */
interface TurnEndFacts {
  /** The owner pressed Stop on this turn. */
  readonly ownerCancelled: boolean;
  /** Anything cancelled the turn (the owner, a scope stop, shutdown). */
  readonly cancelled: boolean;
  /** The turn's abort signal fired. */
  readonly aborted: boolean;
  /** The host's time limit ended it first: a host stop, named as the time limit. */
  readonly timedOut: boolean;
  readonly hostStop: HostStopCause | undefined;
  /** A host stop the turn's own stops record (`TurnStops`) without a `HostStopCause`. */
  readonly stop?: "scope" | "budget_exceeded" | "budget_unavailable";
  readonly ledger: TurnStopLedger | undefined;
}

/** The owner-cancel note, exactly as #5690 words it. It never says the owner did not refuse the calls. */
export const OWNER_CANCEL_NOTE =
  "The owner stopped the previous turn. Do not resume the interrupted calls unless asked.";

/** The words for a stop the turn's own stops record, in the host's terms; never an error's own text. */
const STOP_CAUSES: Readonly<Record<NonNullable<TurnEndFacts["stop"]>, string>> = {
  scope: "of its scope checks",
  budget_exceeded: "an inference budget limit was reached",
  budget_unavailable: "inference budget accounting became unavailable",
};

/**
 * What a turn's own stops (`TurnStops`) say ended it, for its note: the owner's Stop at a scope limit is the owner's
 * cancel (`SCOPE_STOPPED_BY_OWNER`); any other scope stop, and a budget stop, is the host's, named by kind. The owner's
 * cancel (`ownerCancelled`, from the cancel handler) counts only when no such stop came first, and such a stop
 * recorded after the owner's cancel aborted the turn does not relabel it: `abortReason` (the turn signal's reason)
 * says which came first.
 */
export function stopCause(
  stops: { readonly scope?: string; readonly budget?: Error },
  ownerCancelled: boolean,
  abortReason?: unknown,
): {
  owner: boolean;
  stop?: NonNullable<TurnEndFacts["stop"]>;
} {
  const budget = (): NonNullable<TurnEndFacts["stop"]> =>
    stops.budget instanceof BudgetUnavailable ? "budget_unavailable" : "budget_exceeded";
  // The first stop is the one whose error aborted the turn: a scope stop aborts with its reason, a budget stop with
  // its error, the owner's cancel with neither. A stop recorded after another aborted the turn does not relabel it.
  if (abortReason !== undefined) {
    if (
      stops.scope !== undefined &&
      abortReason instanceof Error &&
      abortReason.message === stops.scope
    )
      return stops.scope === SCOPE_STOPPED_BY_OWNER
        ? { owner: true }
        : { owner: false, stop: "scope" };
    if (stops.budget !== undefined && abortReason === stops.budget)
      return { owner: false, stop: budget() };
    if (ownerCancelled) return { owner: true };
  }
  if (stops.scope === SCOPE_STOPPED_BY_OWNER) return { owner: true };
  if (stops.scope) return { owner: false, stop: "scope" };
  if (stops.budget) return { owner: false, stop: budget() };
  return { owner: ownerCancelled };
}

/** A tool name as rosters spell them (`Bash`, `mcp__brain-ui__ask_user`): one short token, no spaces or line breaks. */
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

/** At most this many tool names are listed; the rest are counted. */
const NAMED_CALLS = 8;

/** The interrupted calls' tool names, in start order, each once with its count. */
function interruptedCalls(ledger: TurnStopLedger | undefined): string | undefined {
  if (!ledger) return undefined;
  const counts = new Map<string, number>();
  for (const call of ledger.calls.values()) {
    if (call.finished) continue;
    // Only a plain tool name enters the note; anything else a backend frame carried is named generically.
    const name = TOOL_NAME.test(call.name) ? call.name : "another tool";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (!counts.size) return undefined;
  const named = [...counts].map(([name, count]) => (count > 1 ? `${name} (${count})` : name));
  const shown = named.slice(0, NAMED_CALLS).join(", ");
  return named.length > NAMED_CALLS ? `${shown} and ${named.length - NAMED_CALLS} more` : shown;
}

/**
 * The note the next turn carries, or undefined when the turn ended any other way: completed (an ask that deferred its
 * answer included) or failed for another cause. A host stop outranks a cancel that landed
 * while it unwound, as its outcome does (`cancelledFirst`, `packages/ui-server/src/ws/session-run/outcome.ts`). Its
 * disclaimer covers only what the host caused: the interrupted calls, and the error the relay's refusal showed.
 */
export function previousTurnNote(facts: TurnEndFacts): string | undefined {
  const calls = interruptedCalls(facts.ledger);
  const interrupted = calls
    ? `Interrupted tool calls: ${calls}. The owner did not refuse them: their results came from the host's stop.`
    : undefined;
  const noCredential =
    "No credential failed: an authentication error in that turn's last request came from the host's stop.";
  const join = (...parts: Array<string | undefined>) => parts.filter(Boolean).join(" ");
  // `timedOut` is set only when the time limit came first (`keepStopNote`): the owner's cancel clears the limit, and a
  // scope or budget stop that aborted the turn first keeps its own cause, so it outranks a later cancel.
  if (facts.ownerCancelled && !facts.hostStop && !facts.timedOut) return OWNER_CANCEL_NOTE;
  if (facts.hostStop) {
    const why = HOST_STOP_REASONS[facts.hostStop].replace(/^Stopped by the host: /, "");
    return join(`The host stopped the previous turn because ${why}.`, interrupted, noCredential);
  }
  if (facts.timedOut)
    return join(
      "The host stopped the previous turn because it reached its time limit.",
      interrupted,
      noCredential,
    );
  if ((facts.cancelled || facts.aborted) && !facts.timedOut)
    return join(
      facts.stop
        ? `The host stopped the previous turn because ${STOP_CAUSES[facts.stop]}.`
        : "The host stopped the previous turn.",
      interrupted,
      noCredential,
    );
  const refusal = facts.ledger?.refusal;
  if (refusal !== undefined)
    return join(
      "The previous turn ended because the host's inference relay refused its model request.",
      refusal && isHostRefusalMessage(refusal) ? refusal : undefined,
      // Only an admission refusal or cancellation is no credential's: the relay also refuses when it has none.
      facts.ledger?.refusalStatus === 403 || facts.ledger?.refusalStatus === 499
        ? "No credential failed: the authentication error it showed came from that refusal."
        : undefined,
      interrupted,
    );
  return undefined;
}

/**
 * The note a stopped turn leaves, from the facts sampled once it stopped (`keepStopNote`,
 * `packages/ui-server/src/ws/session-run/turn.ts`): its abort facts, its own stops, whether the owner pressed Stop,
 * and the reason its signal aborted with. The time limit names the stop only when it came first: a scope or budget
 * stop aborts with its own error and leaves the limit armed, so a limit that fired while it unwound does not relabel
 * it.
 */
export function stoppedTurnNote(input: {
  readonly cancelled: boolean;
  readonly aborted: boolean;
  readonly timedOut: boolean;
  readonly hostStop: HostStopCause | undefined;
  readonly stops: { readonly scope?: string; readonly budget?: Error };
  readonly ownerCancelled: boolean;
  readonly abortReason: unknown;
  readonly ledger: TurnStopLedger | undefined;
}): string | undefined {
  const { stops, abortReason } = input;
  const recorded = stopCause(stops, input.ownerCancelled, abortReason);
  const recordedFirst =
    (stops.budget !== undefined && abortReason === stops.budget) ||
    (stops.scope !== undefined &&
      abortReason instanceof Error &&
      abortReason.message === stops.scope);
  return previousTurnNote({
    cancelled: input.cancelled,
    aborted: input.aborted,
    timedOut: input.timedOut && !recordedFirst,
    hostStop: input.hostStop,
    ownerCancelled: recorded.owner,
    ...(recorded.stop ? { stop: recorded.stop } : {}),
    ledger: input.ledger,
  });
}
