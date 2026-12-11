import { inferenceRefusalIdentities } from "@schlessera/brain-host-runtime/internal";
import { FIRST_PARTY_FAILURE_CLASSES, type TurnFailure } from "@schlessera/brain-ui-sdk/protocol";
import { hostRefusalMessage } from "@schlessera/brain-ui-sdk/server";

/**
 * A refusal the turn's own host inference relay observed (#5612 item 50): the one host cause it refused with,
 * undefined when causes conflict. Host-only, never model prose.
 */
export interface RelayRefusal {
  reason: string | undefined;
}

/**
 * The relay's refusal as the runtime words it: one of its fixed messages, ending with the refusal's identity since
 * #5612 item 63, or its refusal body.
 */
function relayText(text: string): boolean {
  const fixed =
    /^(?:(?:Failed to authenticate\. )?API Error: [1-5]\d\d )?(?:Inference network admission refused|Inference request refused|Inference request cancelled|Inference egress limit exceeded)(?: \(brain-refusal-[0-9a-f]{32}\))?\.?$/;
  return fixed.test(text) || /"type"\s*:\s*"brain_inference_refused"/.test(text);
}

/** The host's refusal as a turn's failure, naming only a first-party cause. */
function refusedFailure(status: number | undefined, reason: string | undefined): TurnFailure {
  // Only first-party codes become prose; arbitrary host data is not disclosed. A request refused because the chat
  // holds Google results says why in the reviewed words every such refusal shares (#5612 items 17 and 25).
  return {
    errorClass: FIRST_PARTY_FAILURE_CLASSES.host_refused,
    ...(status !== undefined ? { status } : {}),
    message: hostRefusalMessage(reason),
  };
}

/**
 * The relay's refusal as the runtime words it: its fixed messages or its refusal body. Read only from a runtime
 * error, never model prose. That text is text a provider can return too, so this reading alone is confined to replay
 * (`history.ts`), where nothing the relay observed was kept; a live turn needs its relay's observation
 * (`liveHostRefusal`).
 */
export function hostRefusal(
  text: string,
  status: number | undefined,
  reason?: string,
): TurnFailure | null {
  return relayText(text) ? refusedFailure(status, reason) : null;
}

/**
 * A live turn's runtime error as the host's refusal (#5612 items 50, 55 and 63): only when the error is the relay's
 * text or repeats a refusal's identity, and the turn's relay hands over the refusal this failure explains (`claim`,
 * given the error's text and asked only for such text, once per failure). The text alone, a relay-shaped body or one
 * of the fixed messages included, keeps the provider's handling, as pi's live failures do (`failureFromPiError`,
 * `packages/ui-backend-pi/src/turn-failure.ts`, which shares the relay's binding rule); so does a refusal the relay
 * cannot bind to this failure.
 */
export function liveHostRefusal(
  text: string,
  status: number | undefined,
  claim: ((text: string) => RelayRefusal | undefined) | undefined,
): TurnFailure | null {
  if (!claim || !(relayText(text) || inferenceRefusalIdentities(text).length > 0)) return null;
  const refusal = claim(text);
  return refusal ? refusedFailure(status, refusal.reason) : null;
}
