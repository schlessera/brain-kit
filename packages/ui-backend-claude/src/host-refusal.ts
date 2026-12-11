import { inferenceRefusalText } from "@schlessera/brain-host-runtime/internal";
import { FIRST_PARTY_FAILURE_CLASSES, type TurnFailure } from "@schlessera/brain-ui-sdk/protocol";
import { hostRefusalMessage } from "@schlessera/brain-ui-sdk/server";

/**
 * A refusal the turn's own host inference relay observed (#5612 item 50): the one host cause it refused with,
 * undefined when causes conflict. Host-only, never model prose.
 */
export interface RelayRefusal {
  reason: string | undefined;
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
 * The relay's refusal as the runtime words it: any of its messages, with or without the refusal's identity, or its
 * refusal body (`inferenceRefusalText`, `packages/host-runtime/src/server/inference-relay.ts`), the reading a live turn
 * gives it too, so a replay recognises every refusal a live turn binds (#5612 F1 review F3), in the reviewed words and
 * never with its identity. Read only from a runtime error, never model prose. That text is text a provider can return
 * too, so this reading alone is confined to replay (`history.ts`), where nothing the relay observed was kept; a live
 * turn needs its relay's observation (`liveHostRefusal`).
 */
export function hostRefusal(
  text: string,
  status: number | undefined,
  reason?: string,
): TurnFailure | null {
  return inferenceRefusalText(text) ? refusedFailure(status, reason) : null;
}

/** The turn relay's evidence a live runtime error is read against (`TurnInferenceRelay`). */
interface RelayRefusalClaims {
  /** The refusal a failure in the relay's words, or one the runtime names by its request identifier, explains. */
  claim(text: string, requestId?: string): RelayRefusal | undefined;
  /** The relay's own stop of a forwarded stream that a failure worded as a lost connection explains. */
  claimStop?(): RelayRefusal | undefined;
}

/** A relay refusal's identity, as the runtime reports it as an API error's request identifier (#5612 item 78). */
const REFUSAL_REQUEST_ID = /^brain-refusal-[0-9a-f]{32}$/;
/**
 * The installed runtime's words for a model request whose stream broke after its headers (#5612 item 77): a stream the
 * relay ended itself reaches it only as that. Other runtime wordings are never read as the relay's stop.
 */
const LOST_CONNECTION = /^API Error: Connection to the API was lost\b/;

/**
 * A live turn's runtime error as the host's refusal (#5612 items 50, 55, 63, 77 and 78), only with the evidence of the
 * turn's own relay, each asked once per failure and spending what it hands over:
 * - an error in the relay's words, named or not (`inferenceRefusalText`, the reading replay gives it too), or one the
 *   runtime reports with a refusal's identity as its request identifier (`requestId`, the `request-id` header of the
 *   relay's answer, which the runtime keeps where it rewords the message: a host whose managed `apiKeyHelper` failed),
 *   is the refusal the relay binds to it (`claim`);
 * - an error the runtime words as a lost connection is the relay's own stop of that stream when the relay binds one
 *   (`claimStop`); a stream that failed upstream binds none.
 * The text alone, a relay-shaped body or one of the fixed messages included, keeps the provider's handling, as pi's live
 * failures do (`failureFromPiError`, `packages/ui-backend-pi/src/turn-failure.ts`, which shares the relay's binding
 * rule); so does a refusal or stop the relay cannot bind to this failure.
 */
export function liveHostRefusal(
  text: string,
  status: number | undefined,
  relay: RelayRefusalClaims | undefined,
  requestId?: string,
): TurnFailure | null {
  if (!relay) return null;
  const named =
    requestId !== undefined && REFUSAL_REQUEST_ID.test(requestId) ? requestId : undefined;
  if (inferenceRefusalText(text) || named) {
    const refusal = relay.claim(text, named);
    return refusal ? refusedFailure(status, refusal.reason) : null;
  }
  if (!relay.claimStop || !LOST_CONNECTION.test(text.trim())) return null;
  const stop = relay.claimStop();
  return stop ? refusedFailure(status, stop.reason) : null;
}
