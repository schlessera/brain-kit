/**
 * The training gate (#5127; ruling 7, Nov 30 Q7: warn and confirm per
 * combination). Google's AI Tools Addendum forbids using user data for
 * training, and the ban covers every recipient (U5), so a Google result of
 * either view reaches a turn's model provider only once the owner has
 * confirmed that this provider does not train on their data, for this
 * Google account.
 *
 * Per call, after the policy admitted it and before anything reaches Google
 * (`createGoogleToolsHost`, `./host.ts`):
 *
 * 1. The recipient: the turn names its model provider
 *    (`GoogleToolsTurn.trainingRecipient`). A turn that cannot name one is
 *    refused (`training_recipient_unknown`); one whose relay's credential has
 *    no billing class, such as a login and a key together, names none, and
 *    the refusal says so (#5573).
 * 2. A confirmation for exactly that recipient and account lets the call
 *    run. It is read on every call, so a withdrawal applies to the next one.
 *    A store that cannot be read refuses (`training_record_unavailable`).
 * 3. Otherwise only an interactive turn with a current owner, while one of
 *    the owner's clients is connected to see it
 *    (`GoogleToolsTurn.connectedPrincipals`, #5550), asks, on a warning card
 *    naming the recipient and the account. Voice, a turn whose card could
 *    only wait for a reconnect and a turn whose authority lapsed never ask
 *    and never grant (`training_unconfirmed`, with how to confirm); a later
 *    call asks again. The card is first delivered only while an owner's
 *    client is still connected. Once delivered it is an approval like any
 *    other (#5573): it stays pending across a disconnect, is redelivered on
 *    reconnect, and expires with the turn (`training_unconfirmed`).
 * 4. Proceed records the confirmation, dated, before the call runs; a record
 *    that cannot be confirmed as committed sends nothing and is removed
 *    (`training_record_unavailable`, #5573). One recorded cleanly while the
 *    turn ended or lost the owner's authority stays: it is the owner's
 *    consent, the call is stopped (`training_unconfirmed`), and the refusal
 *    says the next call uses it (#5573). Don't send sends nothing
 *    (`training_declined`), and a card that closes unanswered sends nothing
 *    (`training_unconfirmed`). A Gmail write reads its turn as its write
 *    engine does instead (`GoogleTrainingLive`, #6043): wherever the gate
 *    asks whether the owner still holds the turn (before the warning, after a
 *    warning that closed unanswered or was withdrawn, after Proceed and after
 *    recording it), an ended turn, lost authority or any other cause answers
 *    the engine's own refusal (`cancelled`, `authority_lost`, ...), never
 *    `training_unconfirmed`. A transient hold met before the owner answered
 *    answers `GOOGLE_TRAINING_HELD`, which the engine waits out before it
 *    asks again; one met after Proceed admits, and the engine waits it out
 *    after the gate.
 * 5. The admission is bound to the recipient's generation
 *    (`GoogleToolsTurn.trainingGeneration`, #5550). When the recipient
 *    changes or is lost, an open warning is withdrawn, a Proceed records
 *    nothing, and a call still waiting or admitted refuses
 *    (`training_recipient_unknown`): the host checks again immediately before
 *    the Google request, before each request leaves the transport, and after
 *    each await on the way to the model (#5573). A confirmation written while
 *    its recipient went stale, or whose write or read-back failed, is removed,
 *    exactly that attempt's row. A removal that throws may still have
 *    committed, so the row is read back: one still there is named in the
 *    refusal as recorded for the recipient the warning named, which is the
 *    only one it covers; one gone is not; and one that cannot be read back,
 *    or whose write itself failed, is named as possibly recorded.
 *
 * Calls for the same recipient and account wait for each other's card, so
 * one answer serves them, and a sibling call never shows a second card.
 *
 * Retained history (#5547): Google text a chat already holds reaches a model
 * as ordinary history, with no new Google call. So before a turn's
 * inference (a new turn, a resume, a retry, a handoff's destination; the
 * handoff's summary run), `retained` runs the same check for each Google
 * account the chat's marker names (`google_chat_markers`): the turn's
 * recipient must hold a confirmation for that account, or an interactive
 * turn gets the same warning, before anything is sent, and any other turn is
 * refused with the same reasons. An account the host did not record is
 * covered by no confirmation. Nothing earlier in the provider history
 * changes: the check admits or refuses the request, it never rewrites it.
 */
import { randomUUID } from "node:crypto";
import {
  parseGoogleMailbox,
  type GoogleError,
  type GooglePrincipalKind,
} from "@schlessera/brain-common/internal/google-operations";
import {
  GOOGLE_TRAINING_ANSWER_SCHEMA,
  GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA,
  GOOGLE_TRAINING_VOICE_PROVIDERS,
  GOOGLE_TRAINING_WARNING_SCHEMA,
  googleTrainingRecipientKey,
  type GoogleToolName,
  type GoogleTrainingModelRecipient,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import type { GovernanceEventInput } from "../governance/events.js";
import { googleMarkUnreadable, type GoogleMarkRead } from "./authority.js";
import type { GoogleCallAudit, GoogleToolsTurn } from "./host.js";
import type { GoogleTrainingConfirmations } from "./training-confirmations.js";

/**
 * One call's training admission (#5550). A refusal sends Google nothing. An
 * admission holds for the recipient generation it was decided under:
 * `recheck` answers null while that still stands, and otherwise the refusal
 * for that stage: `dispatch` before a Google request leaves, immediately
 * before the read and inside the transport before each request (#5573),
 * nothing sent; `release` after each await on the way to the model,
 * withheld. A refusal for a credential with no billing class names that
 * cause for the call's audit line (#5573 review Q7); the model-facing reason
 * stays `training_recipient_unknown`.
 */
type GoogleTrainingAdmission =
  | { ok: false; error: GoogleError; cause?: "credential_unclassified" }
  | { ok: true; recheck(stage: "dispatch" | "release"): GoogleError | null };

/**
 * Why a training refusal's reason holds, for the audit line only (#5573 review Q7, #5547): a relay credential with no
 * billing class, or a turn's inference refused because its chat already holds Google results.
 */
export type GoogleTrainingCause = "credential_unclassified" | "retained_google_data";

/**
 * A Gmail write's own reading of its turn (#6043): null while the turn may act, `held` while a transient hold stops it
 * and its authority stands (the write waits that out), and otherwise the write's own refusal.
 */
export type GoogleTrainingLive = () => GoogleError | "held" | null;
/**
 * What the gate answers a write whose turn a transient hold stops before the owner answered its warning (#6043 review
 * F3): before the warning is raised, or once one closed unanswered or was withdrawn. The write waits the hold out and
 * asks the gate again; it never answers a call with this.
 */
export const GOOGLE_TRAINING_HELD: GoogleError = Object.freeze({
  code: "unavailable",
  reason: "held",
  message:
    "This turn's changes are held for a moment, so the owner could not answer the training warning yet. Nothing was sent to Google.",
});

export interface GoogleTrainingGate {
  /**
   * Never throws. A Gmail write is admitted as a read is, before its pre-reads (#5756). `live`: a write's own reading of
   * its turn (#6043), used in place of the gate's wherever it asks whether the owner still holds the turn, so the
   * write's own refusal answers, an ended turn's or lost authority's included. A hold answers `GOOGLE_TRAINING_HELD`
   * until the owner answered, and admits once they did: the write waits it out either way.
   */
  admit(
    turn: GoogleToolsTurn,
    account: string,
    tool: GoogleToolName,
    live?: GoogleTrainingLive,
  ): Promise<GoogleTrainingAdmission>;
  /**
   * Before a turn's inference (#5547): whether the turn's recipient may receive the Google results its chat already
   * holds, from each of `accounts` (the chat's marker). Null admits; otherwise the refusal, decided as a call's would be:
   * an interactive turn is asked on the same warning card first. Never throws.
   */
  retained(turn: GoogleToolsTurn, accounts: readonly string[]): Promise<GoogleError | null>;
  /**
   * The same decision, synchronously and without asking (#5547 review F4): whether the turn's recipient, as it
   * stands now, holds a confirmation for every one of `accounts`. Read at the last boundary before a request is
   * dispatched, so a confirmation withdrawn after `retained` admitted it stops the request. Never throws.
   */
  holds(turn: GoogleToolsTurn, accounts: readonly string[]): GoogleError | null;
}

/** The recipient a call is admitted for, with the generation it was named under. */
interface Admitted {
  recipient: GoogleTrainingModelRecipient;
  key: string;
  generation: number;
}

/** The model-facing name of a recipient: its origin, backend and billing, never a label someone chose. */
function named(recipient: GoogleTrainingModelRecipient): string {
  return `the model provider at ${recipient.origin} (${recipient.backend}, ${recipient.billing === "unknown" ? "billing unknown" : recipient.billing})`;
}

const RECIPIENT_UNKNOWN: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The host could not establish which model provider this turn sends to, so no Google result may reach it. Nothing was sent to Google.",
};
const RECIPIENT_CHANGED: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The model provider this turn sends to changed while this call waited, so the host cannot say which provider a Google result would reach. Nothing was recorded or sent to Google.",
};
const RECIPIENT_CHANGED_WITHHELD: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The model provider this turn sends to changed while Google answered, so the host cannot say which provider the result would reach. The result was withheld.",
};
/** Why an open warning was withdrawn, shown where the card was. */
const WITHDRAWN_CHANGED =
  "The model provider this turn sends to changed, so this warning no longer applies. Nothing was sent to Google.";
const RECORD_UNAVAILABLE: GoogleError = {
  code: "unavailable",
  reason: "training_record_unavailable",
  message:
    "The host could not read or record the owner's confirmation that this model provider does not train on their data, so nothing was sent to Google. The next call checks again.",
};
const unconfirmed = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_unconfirmed",
  message: `Google results reach ${named(recipient)} only after the owner confirms on screen that it does not train on their data, and there is no such confirmation for this Google account. Nothing was sent to Google. Ask for this in a typed conversation, where Brain shows the owner that warning.`,
});
/**
 * A Proceed recorded cleanly, for a recipient that stood, while the turn ended or lost the owner's authority (#5573
 * review F6): the confirmation is the owner's and stays, and this call is stopped.
 */
const recordedButStopped = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_unconfirmed",
  message: `The owner's confirmation that it does not train on their data was recorded for ${named(recipient)} and this Google account, but this call was stopped because the turn ended or no longer holds the owner's authority. Nothing was sent to Google. The next call uses it.`,
});
/** A Proceed recorded while its recipient went stale, whose removal failed with its row read back as still there (#5573). */
const recordedForChanged = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message: `The model provider this turn sends to changed while the owner's confirmation was recorded. The confirmation was recorded for ${named(recipient)}, the provider the warning named, and stays recorded: the host could not remove it. It covers only that provider. Nothing was sent to Google.`,
});
/**
 * A Proceed recorded while its recipient went stale, whose removal threw and whose row could not be read back (#5573
 * review F7): the removal may have committed or not, so the refusal says it may remain.
 */
const removalUnknown = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message: `The model provider this turn sends to changed while the owner's confirmation was recorded, and the host could not confirm that it was removed. A confirmation may remain recorded for ${named(recipient)}, the provider the warning named; it covers only that provider. Nothing was sent to Google.`,
});
/**
 * A Proceed whose write or read-back failed, so it may have committed, and whose removal threw, so it may or may not
 * have committed either (#5573 review F1, F7): the refusal says it may remain, for the recipient the warning named.
 */
const mayRemain = (recipient: GoogleTrainingModelRecipient, changed: boolean): GoogleError =>
  changed
    ? {
        code: "policy_denied",
        reason: "training_recipient_unknown",
        message: `The model provider this turn sends to changed while the owner's confirmation was being recorded, and the host could confirm neither the record nor its removal. A confirmation may remain recorded for ${named(recipient)}, the provider the warning named; it covers only that provider. Nothing was sent to Google.`,
      }
    : {
        code: "unavailable",
        reason: "training_record_unavailable",
        message: `The host could confirm neither that the owner's confirmation was recorded nor that it was removed, so nothing was sent to Google. A confirmation may remain recorded for ${named(recipient)}, the provider the warning named; it covers only that provider. The next call checks again.`,
      };
/**
 * The turn's relay sends a credential with no billing class, such as a login and a key together (#5573 review
 * F3): the turn runs, and no Google result may reach it.
 */
const RECIPIENT_UNCLASSIFIED: GoogleError = {
  code: "policy_denied",
  reason: "training_recipient_unknown",
  message:
    "The credential this turn sends its model provider has no single billing class (it carries a login and a key together, or no credential the host recognises), so the host cannot tell which recipient a Google result would reach. Nothing was sent to Google. The owner can configure one credential for this provider.",
};
const declined = (recipient: GoogleTrainingModelRecipient): GoogleError => ({
  code: "approval_declined",
  reason: "training_declined",
  message: `The owner chose not to send Google results to ${named(recipient)}. Nothing was sent to Google.`,
});
/** The chat holds Google results from an account the host did not record (#5547): no confirmation can name it. */
const UNRECORDED_ACCOUNT: GoogleError = {
  code: "policy_denied",
  reason: "training_unconfirmed",
  message:
    "This chat holds Google results from an account the host did not record, so no owner's confirmation can cover them and no model provider may receive them. Nothing was sent.",
};
/** The tool name of a warning raised before a turn's inference, which no tool call caused, and of its audit line (#5547). */
const RETAINED_HISTORY_TOOL = "google_retained_history";

export function createGoogleTrainingGate(options: {
  store: Pick<GoogleTrainingConfirmations, "find" | "confirm" | "withdraw">;
  brainId: string;
  principal(principalId: string): GooglePrincipalKind;
  now(): number;
  /** Where a store failure is recorded; a failing report changes nothing. */
  report?: (message: string) => void;
}): GoogleTrainingGate {
  const report = (message: string) => {
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  const failure = (error: unknown) => (error instanceof Error ? error.name : typeof error);
  // One card at a time per recipient and account: a later call waits for the earlier one, then reads again.
  const queues = new Map<string, Promise<unknown>>();
  const current = (turn: GoogleToolsTurn): boolean => {
    try {
      return (
        !turn.signal?.aborted &&
        turn.isCurrent?.() === true &&
        options.principal(turn.principalId) === "owner"
      );
    } catch {
      return false;
    }
  };
  // An owner's client is connected to show the card now; otherwise it would only wait for a reconnect.
  const ownerSurface = (turn: GoogleToolsTurn): boolean => {
    try {
      return (turn.connectedPrincipals?.() ?? []).some(
        (principalId) => options.principal(principalId) === "owner",
      );
    } catch {
      return false;
    }
  };

  /** The recipient the turn names now, with its generation; null when it names none. The generation is read first, so a change in between lapses the admission. */
  const recipientOf = (turn: GoogleToolsTurn): Admitted | null => {
    try {
      const generation = turn.trainingGeneration?.() ?? 0;
      const raw = turn.trainingRecipient?.();
      if (!raw || typeof generation !== "number") return null;
      const recipient = GOOGLE_TRAINING_MODEL_RECIPIENT_SCHEMA.parse(raw);
      return { recipient, key: googleTrainingRecipientKey(recipient), generation };
    } catch {
      return null;
    }
  };
  /** Whether the turn names no recipient because its relay's credential has no billing class (#5573 review F3). */
  const unclassified = (turn: GoogleToolsTurn): boolean => {
    try {
      return turn.trainingRecipientUnclassified?.() === true;
    } catch {
      return false;
    }
  };
  /** Whether the recipient a call was admitted for still stands: the same generation, naming the same recipient. */
  const stands = (turn: GoogleToolsTurn, admitted: Admitted): boolean => {
    const now = recipientOf(turn);
    return now !== null && now.generation === admitted.generation && now.key === admitted.key;
  };

  async function decide(
    turn: GoogleToolsTurn,
    admitted: Admitted,
    account: string,
    toolName: () => string,
    live?: GoogleTrainingLive,
  ): Promise<GoogleError | null> {
    const { recipient } = admitted;
    /**
     * Why the owner no longer holds the turn, or null while they do: a write's own reading when it gives one (#6043),
     * and otherwise the gate's, whose refusal `stopped` names. A transient hold, which only a write reads, answers
     * `held`: `GOOGLE_TRAINING_HELD` while the owner's answer is still to come, and null once it came.
     */
    const lapsed = (stopped: GoogleError, held: GoogleError | null): GoogleError | null => {
      if (!live) return current(turn) ? null : stopped;
      try {
        const now = live();
        return now === "held" ? held : now;
      } catch {
        return stopped;
      }
    };
    // A call that waited for a sibling's warning is decided for the recipient it was admitted for, or not at all.
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    const confirmed = () => options.store.find(options.brainId, recipient, account) !== null;
    try {
      if (confirmed()) return null;
    } catch (error) {
      report(
        `Google training confirmations could not be read (${failure(error)}); the call was refused.`,
      );
      return RECORD_UNAVAILABLE;
    }
    // Voice never shows the warning and never grants it, and nor does a turn no owner holds or can see now.
    if (turn.posture !== "interactive" || !turn.requestPermission) return unconfirmed(recipient);
    const before = lapsed(unconfirmed(recipient), GOOGLE_TRAINING_HELD);
    if (before) return before;
    if (!ownerSurface(turn)) return unconfirmed(recipient);
    const input = GOOGLE_TRAINING_WARNING_SCHEMA.parse({ request: "training", recipient, account });
    // The warning holds only while its recipient stands (#5550): it is withdrawn when that stops, and first
    // delivered only while an owner's client can see it. Once delivered, a disconnect leaves it pending (#5573).
    const withdraw = new AbortController();
    const holds = () => {
      if (!withdraw.signal.aborted && !stands(turn, admitted)) withdraw.abort(WITHDRAWN_CHANGED);
    };
    let unwatch: (() => void) | undefined;
    try {
      unwatch = turn.watch?.(holds);
    } catch {
      unwatch = undefined;
    }
    holds();
    let decision: Awaited<ReturnType<NonNullable<GoogleToolsTurn["requestPermission"]>>> | null;
    try {
      const asked = turn.requestPermission({
        kind: "google",
        toolUseId: `google-training-${randomUUID()}`,
        ...(turn.sourceToolUseId ? { sourceToolUseId: turn.sourceToolUseId } : {}),
        toolName: toolName(),
        input,
        description: "Send Google results to this model provider?",
        withdrawal: {
          signal: withdraw.signal,
          deliverable: () => stands(turn, admitted) && ownerSurface(turn),
        },
      });
      // A withdrawn warning answers the call at once, whatever the card's own settlement does.
      decision = await Promise.race([asked, whenAborted(withdraw.signal)]);
    } catch {
      decision = null;
    } finally {
      try {
        unwatch?.();
      } catch {
        /* Released with the turn. */
      }
    }
    // The recipient changed while the warning was open: nothing is recorded, whatever the answer.
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    if (decision?.behavior === "deny" && decision.userDenied) return declined(recipient);
    // A warning that closed unanswered or was withdrawn (#6043 review F3): for a write, its own reading of the turn says
    // why first (the turn ended, lost its authority or is held), and only a turn that stands is unconfirmed.
    if (!decision || decision.behavior === "deny")
      return lapsed(unconfirmed(recipient), GOOGLE_TRAINING_HELD) ?? unconfirmed(recipient);
    // Only Proceed, from the owner who still holds the turn, records anything.
    if (
      !GOOGLE_TRAINING_ANSWER_SCHEMA.safeParse(decision.updatedInput).success ||
      decision.forSession ||
      decision.always
    )
      return unconfirmed(recipient);
    const answered = lapsed(unconfirmed(recipient), null);
    if (answered) return answered;
    const id = randomUUID();
    let failed = false;
    try {
      await options.store.confirm({
        id,
        brainId: options.brainId,
        recipient,
        account,
        principalId: turn.principalId,
        at: options.now(),
      });
      // The record is read back: a write whose reply said nothing proves nothing.
      if (!confirmed()) throw new Error("The confirmation was not found after it was recorded.");
    } catch (error) {
      report(
        `An accepted Google training warning could not be recorded (${failure(error)}); nothing was sent.`,
      );
      failed = true;
    }
    const stale = !stands(turn, admitted);
    // Recorded for the recipient that stood: the owner's consent stays, even when this call can no longer use it.
    if (!failed && !stale) return lapsed(recordedButStopped(recipient), null);
    // This attempt's row is reconciled by its id (#5573): a write that failed may still have committed, and
    // one whose recipient went stale while it was written must not stay. Only this attempt's row goes, so the
    // refusal can say nothing stays recorded; one whose removal failed is named as recorded only when it reads
    // back as still there, and as possibly recorded when that, or the write itself, cannot be known.
    try {
      await options.store.withdraw(options.brainId, id);
    } catch (error) {
      report(
        `A Google training confirmation ${failed ? "whose recording failed" : "recorded while its recipient changed"} could not be removed (${failure(error)}).`,
      );
      if (failed) return mayRemain(recipient, stale);
      // A removal that threw may still have committed (#5573 review F7): the row is read back, by this attempt's id.
      let remains: boolean | null = null;
      try {
        remains = options.store.find(options.brainId, recipient, account)?.id === id;
      } catch (readBack) {
        report(
          `A Google training confirmation whose removal failed could not be read back (${failure(readBack)}).`,
        );
      }
      return remains === null
        ? removalUnknown(recipient)
        : remains
          ? recordedForChanged(recipient)
          : RECIPIENT_CHANGED;
    }
    return stale ? RECIPIENT_CHANGED : RECORD_UNAVAILABLE;
  }

  /** Every account as a confirmation can name it, or the refusal for one that no confirmation can name. */
  const addressesOf = (accounts: readonly string[]): string[] | GoogleError => {
    const addresses = new Set<string>();
    for (const account of [...new Set(accounts)].sort()) {
      const mailbox = parseGoogleMailbox(account);
      if (!mailbox.ok) return UNRECORDED_ACCOUNT;
      addresses.add(mailbox.mailbox.address);
    }
    return [...addresses];
  };
  /**
   * Whether the admitted recipient still stands and holds a confirmation for every address now (#5547 review F4):
   * read after every warning wait, since a confirmation that passed before a later account's card may have been
   * withdrawn while that card waited.
   */
  const standing = (
    turn: GoogleToolsTurn,
    admitted: Admitted,
    addresses: readonly string[],
  ): GoogleError | null => {
    if (!stands(turn, admitted)) return RECIPIENT_CHANGED;
    try {
      for (const address of addresses)
        if (options.store.find(options.brainId, admitted.recipient, address) === null)
          return unconfirmed(admitted.recipient);
    } catch (error) {
      report(
        `Google training confirmations could not be read (${failure(error)}); the request was refused.`,
      );
      return RECORD_UNAVAILABLE;
    }
    return null;
  };

  /** Decides one recipient and account after the earlier decision for the same pair, so one card serves both. */
  async function queued(
    turn: GoogleToolsTurn,
    admitted: Admitted,
    address: string,
    toolName: () => string,
    live?: GoogleTrainingLive,
  ): Promise<GoogleError | null> {
    const key = JSON.stringify([admitted.key, address]);
    const before = queues.get(key) ?? Promise.resolve();
    const run = () => decide(turn, admitted, address, toolName, live);
    const mine = before.then(run, run).catch(() => RECORD_UNAVAILABLE);
    queues.set(key, mine);
    try {
      return await mine;
    } finally {
      if (queues.get(key) === mine) queues.delete(key);
    }
  }

  return {
    async admit(turn, account, tool, live) {
      const admitted = recipientOf(turn);
      if (!admitted)
        return unclassified(turn)
          ? { ok: false, error: RECIPIENT_UNCLASSIFIED, cause: "credential_unclassified" }
          : { ok: false, error: RECIPIENT_UNKNOWN };
      const mailbox = parseGoogleMailbox(account);
      if (!mailbox.ok) return { ok: false, error: RECORD_UNAVAILABLE };
      const error = await queued(
        turn,
        admitted,
        mailbox.mailbox.address,
        () => turn.toolName?.(tool) ?? tool,
        live,
      );
      if (error) return { ok: false, error };
      return {
        ok: true,
        recheck: (stage) =>
          stands(turn, admitted)
            ? null
            : stage === "dispatch"
              ? RECIPIENT_CHANGED
              : RECIPIENT_CHANGED_WITHHELD,
      };
    },

    async retained(turn, accounts) {
      try {
        const held = [...new Set(accounts)].sort();
        if (held.length === 0) return null;
        // A recipient the host cannot name may receive none of it, whichever account it came from.
        const admitted = recipientOf(turn);
        if (!admitted) return unclassified(turn) ? RECIPIENT_UNCLASSIFIED : RECIPIENT_UNKNOWN;
        // Every account must be one a confirmation can name before any is asked about.
        const addresses = addressesOf(held);
        if (!Array.isArray(addresses)) return addresses;
        // One account at a time, each as a call for it would be decided: confirmed, or asked, or refused.
        for (const address of addresses) {
          const error = await queued(turn, admitted, address, () => RETAINED_HISTORY_TOOL);
          if (error) return error;
        }
        // After every wait, the whole set again (#5547 review F4): an account confirmed before a later account's card
        // may have been withdrawn while it waited. Nothing is awaited between this and the answer.
        return standing(turn, admitted, addresses);
      } catch {
        return RECORD_UNAVAILABLE;
      }
    },

    holds(turn, accounts) {
      try {
        if (accounts.length === 0) return null;
        const admitted = recipientOf(turn);
        if (!admitted) return unclassified(turn) ? RECIPIENT_UNCLASSIFIED : RECIPIENT_UNKNOWN;
        const addresses = addressesOf(accounts);
        return Array.isArray(addresses) ? standing(turn, admitted, addresses) : addresses;
      } catch {
        return RECORD_UNAVAILABLE;
      }
    },
  };
}

/** The host's one check before any model receives a chat's history (#5547): the chat's marker, then the gate. */
export interface GoogleHistoryAdmission {
  /**
   * Every Google account whose data the chat holds, from its marker (`google_chat_markers`): an address as the
   * training gate normalizes it, or an empty one the host did not record. Throws when the marker cannot be read.
   */
  accounts(sessionId: string): readonly string[];
  /**
   * Before inference that carries the history of `sessions` (a turn's chat, and on a handoff's first turn its
   * source): null admits; otherwise the refusal, recorded as a `google_call` audit line with the cause
   * `retained_google_data`. An unreadable marker refuses. Never throws.
   *
   * A refusal is answered once its line is recorded or its failure reported, waiting at most
   * {@link GOOGLE_HISTORY_REFUSAL_RECORD_WAIT_MS} and no longer than `wait.signal` (the request) or the turn's own
   * signal (#5612 item 46). One answered before its line settled says so through `wait.unsettled`, and in the log.
   */
  admit(
    turn: GoogleToolsTurn,
    sessions: readonly string[],
    wait?: { signal?: AbortSignal | undefined; unsettled?: (() => void) | undefined },
  ): Promise<GoogleError | null>;
  /**
   * The same check, synchronously and without asking (#5547 review F4), at the last boundary before a request
   * leaves: the marks and confirmations as they are now. A refusal is audited as `admit`'s is, and `recorded` is
   * handed that audit line (#5612 item 22): it settles once the line is recorded or its failure reported, and never
   * rejects, so the caller that answers the refusal can wait for it after the boundary. Never throws.
   */
  holds(
    turn: GoogleToolsTurn,
    sessions: readonly string[],
    recorded?: (line: Promise<void>) => void,
  ): GoogleError | null;
  /**
   * Keeps why a read behind a live conversation's check of the chat's history failed (#5612 item 20): its mark
   * (`live_history`) or its voice provider's confirmation (`live_confirmation`), as `admit` and `holds` keep their
   * own marker reads' (`model_request`); the extraction judge's read of the marks of a turn's history
   * (`extraction_judge`, #5612 item 27), attributed to that turn; and a host log record's read of a chat's mark outside
   * a turn's recorder (`host_log`, `chatHoldsGoogleData`, #5612 item 52). Without `attribution` the read is a live
   * conversation's: no turn, actor `voice`. Never throws.
   */
  unreadable(
    read: "live_history" | "live_confirmation" | "extraction_judge" | "host_log",
    sessionId: string,
    error: unknown,
    attribution?: { turnId: string | null; actor: "interactive" | "voice" },
  ): void;
}

/**
 * How many chat and read pairs one process remembers having recorded (#5612 item 20), which keeps the memory bounded.
 * Past it the oldest is forgotten, so a pair forgotten that way records its cause again at its next failure: a cause
 * is kept at most once per chat and read only while that pair is among the 4,096 most recent (#5612 review F2).
 */
const UNREADABLE_RECORDED_LIMIT = 4096;

/**
 * The longest a refusal at a model request's admission waits for its `google_call` audit line before it is answered
 * all the same (#5612 item 46). The inference relay bounds a refusal at its dispatch the same way, for the same reason
 * (`INFERENCE_REFUSAL_RECORD_WAIT_MS`, `packages/host-runtime/src/server/inference-relay.ts`, not exported to this
 * package): the line is one governance write that commits in milliseconds, so only a write that will not settle meets
 * it. Only the wait for the line is bounded, never the owner's card before it. Meeting it sends nothing: the request
 * stays refused, and its caller and its place in a relay are freed.
 */
export const GOOGLE_HISTORY_REFUSAL_RECORD_WAIT_MS = 30_000;

/** One refusal's audit line (#5612 item 46): settles, never rejecting, once recorded or its failure reported. */
interface RefusalLine {
  line: Promise<void>;
  /** Whether `line` has settled, read synchronously (#5612 C1 review F3). */
  settled(): boolean;
}

/** A line with nothing left to wait for: no audit, or one that threw. */
const SETTLED_LINE: RefusalLine = { line: Promise.resolve(), settled: () => true };

/** The marker could not be read, so which accounts' results the chat holds is unknown (#5547). */
const MARKER_UNAVAILABLE: GoogleError = {
  code: "unavailable",
  reason: "training_record_unavailable",
  message:
    "The host could not read which Google accounts' results this chat holds, so nothing was sent to the model provider. The next request checks again.",
};

export function createGoogleHistoryAdmission(options: {
  gate: Pick<GoogleTrainingGate, "retained" | "holds">;
  accounts(sessionId: string): readonly string[];
  /** Records the refusal's audit line; a failure is reported and changes nothing. */
  audit?: (
    scope: { turnId: string | null; sessionId: string | null; actor: "interactive" | "voice" },
    event: GoogleCallAudit,
  ) => Promise<void> | void;
  /**
   * Keeps a failed read's cause as the `google_mark_unreadable` governance event (#5612 item 20); a failure is
   * reported, changes nothing, and lets the chat's next failure try again.
   */
  record?: (event: GovernanceEventInput<"google_mark_unreadable">) => Promise<unknown> | unknown;
  report?: (message: string) => void;
}): GoogleHistoryAdmission {
  const report = (message: string) => {
    try {
      options.report?.(message);
    } catch {
      /* Dropped. */
    }
  };
  /** The most recent chat and read pairs whose cause this process recorded, oldest first, each listed once. */
  const kept = new Set<string>();
  /**
   * Keeps why a read behind the chat's check failed (#5612 item 20): once per chat and read while that pair is among
   * the {@link UNREADABLE_RECORDED_LIMIT} most recent (#5612 review F2). The check itself already restricted the chat;
   * nothing here changes that, and the next request reads again.
   */
  function unreadable(
    read: GoogleMarkRead,
    sessionId: string,
    error: unknown,
    attribution: { turnId: string | null; actor: "interactive" | "voice" },
  ): void {
    const key = JSON.stringify([read, sessionId]);
    if (!options.record || kept.has(key)) return;
    kept.add(key);
    if (kept.size > UNREADABLE_RECORDED_LIMIT) kept.delete(kept.values().next().value!);
    const forget = (failure: unknown) => {
      kept.delete(key);
      report(
        `A failed Google ${read} read's cause was not recorded for its chat (${failureName(failure)}).`,
      );
    };
    try {
      const event = googleMarkUnreadable(read, sessionId, error, { ...attribution, profile: null });
      report(
        `A Google ${read} read of a chat's history check failed (${event.payload.errorClass}); the chat is restricted and the next request reads it again.`,
      );
      Promise.resolve(options.record(event)).catch(forget);
    } catch (failure) {
      forget(failure);
    }
  }
  /** The accounts `sessions` hold, each chat's marker read on its own, so a failure is kept for the chat that failed. */
  function marked(turn: GoogleToolsTurn, sessions: readonly string[]): string[] {
    const accounts: string[] = [];
    for (const sessionId of sessions) {
      try {
        accounts.push(...options.accounts(sessionId));
      } catch (error) {
        let actor: "interactive" | "voice" = "interactive";
        try {
          actor = turn.posture === "voice" ? "voice" : "interactive";
        } catch {
          /* Unknown is interactive. */
        }
        unreadable("model_request", sessionId, error, { turnId: turn.turnId, actor });
        throw error;
      }
    }
    return accounts;
  }
  /**
   * Reports and audits one refusal; the audit's own failure is reported and changes nothing. `line` settles, never
   * rejecting, once the audit line is recorded or its failure reported, and `settled()` says whether it has (#5612 C1
   * review F3): true at once when there is no audit or it throws, and otherwise set by a reaction to the audit's own
   * promise, registered here before anything waits on `line`, so an audit already settled is known settled before
   * any such wait is decided.
   */
  function refused(
    turn: GoogleToolsTurn,
    sessions: readonly string[],
    refusal: GoogleError,
  ): RefusalLine {
    report(
      `A model request carrying Google results this chat holds was refused (${refusal.reason ?? refusal.code}).`,
    );
    const failed = (error: unknown) =>
      report(
        `A refused model request's Google audit line was not recorded (${failureName(error)}).`,
      );
    let audited: Promise<void> | void;
    try {
      let actor: "interactive" | "voice" = "interactive";
      try {
        actor = turn.posture === "voice" ? "voice" : "interactive";
      } catch {
        /* Unknown is interactive. */
      }
      audited = options.audit?.(
        { turnId: turn.turnId, sessionId: sessions[0] ?? null, actor },
        {
          callId: randomUUID(),
          tool: RETAINED_HISTORY_TOOL,
          operation: null,
          view: null,
          outcome: "refused",
          code: refusal.code,
          reason: refusal.reason,
          cause: "retained_google_data",
        },
      );
    } catch (error) {
      failed(error);
      return SETTLED_LINE;
    }
    if (audited === undefined) return SETTLED_LINE;
    let settled = false;
    const line = Promise.resolve(audited).then(
      () => {
        settled = true;
      },
      (error: unknown) => {
        settled = true;
        failed(error);
      },
    );
    return { line, settled: () => settled };
  }
  /**
   * Whether the refusal's line settled before its wait ended (#5612 item 46): at
   * {@link GOOGLE_HISTORY_REFUSAL_RECORD_WAIT_MS}, or when the request or the turn ends. A line known to have settled
   * counts, even when the wait had already ended (#5612 C1 review F3). The bound is a timer this wait owns, cleared
   * with every listener the wait added however it ends (review F1); a signal that cannot be listened to ends it at
   * once. Never rejects.
   */
  async function lineSettled(
    record: RefusalLine,
    turn: GoogleToolsTurn,
    request: AbortSignal | undefined,
  ): Promise<boolean> {
    if (record.settled()) return true;
    const { promise: ended, resolve } = Promise.withResolvers<void>();
    const end = () => resolve();
    const listened: AbortSignal[] = [];
    let bound: ReturnType<typeof setTimeout> | undefined;
    try {
      bound = setTimeout(end, GOOGLE_HISTORY_REFUSAL_RECORD_WAIT_MS);
      let own: AbortSignal | undefined;
      try {
        own = turn.signal;
      } catch {
        /* The bound and the request still end it. */
      }
      for (const signal of [request, own]) {
        if (!signal) continue;
        signal.addEventListener("abort", end, { once: true });
        listened.push(signal);
        if (signal.aborted) end();
      }
      await Promise.race([record.line, ended]);
    } catch {
      /* The wait ends here; whether the line settled is still known. */
    } finally {
      clearTimeout(bound);
      for (const signal of listened) signal.removeEventListener("abort", end);
    }
    return record.settled();
  }
  return {
    accounts: (sessionId) => options.accounts(sessionId),
    async admit(turn, sessions, wait) {
      let refusal: GoogleError | null;
      try {
        const accounts = marked(turn, sessions);
        refusal = accounts.length === 0 ? null : await options.gate.retained(turn, accounts);
      } catch {
        refusal = MARKER_UNAVAILABLE;
      }
      // The refusal waits for its line, never past its bound, the request or the turn (#5612 item 46): a line still
      // unsettled then leaves it refused all the same, nothing having been sent, and is reported.
      if (refusal && !(await lineSettled(refused(turn, sessions, refusal), turn, wait?.signal))) {
        report(
          `A refused model request was answered before its Google audit line was recorded (${refusal.reason ?? refusal.code}); the line may still be recorded, or never.`,
        );
        try {
          wait?.unsettled?.();
        } catch {
          /* The refusal stands either way. */
        }
      }
      return refusal;
    },
    holds(turn, sessions, recorded) {
      let refusal: GoogleError | null;
      try {
        const accounts = marked(turn, sessions);
        refusal = accounts.length === 0 ? null : options.gate.holds(turn, accounts);
      } catch {
        refusal = MARKER_UNAVAILABLE;
      }
      // The request is refused now, with nothing awaited; its record follows, and its caller may wait for it.
      if (refusal) {
        const { line } = refused(turn, sessions, refusal);
        try {
          recorded?.(line);
        } catch {
          /* The refusal stands; the line still records. */
        }
      }
      return refusal;
    },
    unreadable(read, sessionId, error, attribution) {
      unreadable(read, sessionId, error, attribution ?? { turnId: null, actor: "voice" });
    },
  };
}

const failureName = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/** Settles null once `signal` aborts; never rejects. */
function whenAborted(signal: AbortSignal): Promise<null> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(null);
    else signal.addEventListener("abort", () => resolve(null), { once: true });
  });
}

/**
 * Whether a voice provider may receive a chat's Google results (#5127): a
 * confirmation for that provider and the policy's Google account. Voice never
 * shows the warning, so the confirmation comes from elsewhere; without one,
 * or when anything cannot be read, the answer is no and the text is withheld.
 */
export function googleVoiceConfirmed(
  store: Pick<GoogleTrainingConfirmations, "find">,
  brainId: string,
  providerId: string,
  account: string | null | undefined,
  /** Told why a confirmation could not be read (#5612 item 20); the answer is still no. */
  failed?: (error: unknown) => void,
): boolean {
  try {
    if (!account || !(GOOGLE_TRAINING_VOICE_PROVIDERS as readonly string[]).includes(providerId))
      return false;
    const mailbox = parseGoogleMailbox(account);
    if (!mailbox.ok) return false;
    return (
      store.find(
        brainId,
        { kind: "voice", provider: providerId as (typeof GOOGLE_TRAINING_VOICE_PROVIDERS)[number] },
        mailbox.mailbox.address,
      ) !== null
    );
  } catch (error) {
    try {
      failed?.(error);
    } catch {
      /* The answer is no either way. */
    }
    return false;
  }
}
