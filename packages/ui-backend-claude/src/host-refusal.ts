import { FIRST_PARTY_FAILURE_CLASSES, type TurnFailure } from "@schlessera/brain-ui-sdk/protocol";
import { hostRefusalMessage } from "@schlessera/brain-ui-sdk/internal";

/** Relay-owned signals, read only from a runtime error, never model prose. */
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
