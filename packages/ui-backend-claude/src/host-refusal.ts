import { FIRST_PARTY_FAILURE_CLASSES, type TurnFailure } from "@schlessera/brain-ui-sdk/protocol";
import { hostRefusalMessage } from "@schlessera/brain-ui-sdk/server";

/**
 * What the turn's own host inference relay observed refusing (#5612 item 50): the one host cause it refused with,
 * undefined when causes conflict. Absent while it has refused nothing. Host-only, never model prose.
 */
export interface RelayRefusal {
  reason: string | undefined;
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
  const fixed =
    /^(?:(?:Failed to authenticate\. )?API Error: [1-5]\d\d )?(?:Inference network admission refused|Inference request refused|Inference request cancelled|Inference egress limit exceeded)\.?$/;
  const body = /"type"\s*:\s*"brain_inference_refused"/.test(text);
  if (!fixed.test(text) && !body) return null;
  // Only first-party codes become prose; arbitrary host data is not disclosed. A request refused because the chat
  // holds Google results says why in the reviewed words every such refusal shares (#5612 items 17 and 25).
  return {
    errorClass: FIRST_PARTY_FAILURE_CLASSES.host_refused,
    ...(status !== undefined ? { status } : {}),
    message: hostRefusalMessage(reason),
  };
}

/**
 * A live turn's runtime error as the host's refusal (#5612 item 50): only when the turn's own relay observed
 * refusing a request (`refusal`) and the error is the relay's text. The text alone, a relay-shaped body or one of the
 * fixed messages included, keeps the provider's handling, as pi's live failures do (`failureFromPiError`,
 * `packages/ui-backend-pi/src/turn-failure.ts`).
 */
export function liveHostRefusal(
  text: string,
  status: number | undefined,
  refusal: RelayRefusal | undefined,
): TurnFailure | null {
  return refusal ? hostRefusal(text, status, refusal.reason) : null;
}
