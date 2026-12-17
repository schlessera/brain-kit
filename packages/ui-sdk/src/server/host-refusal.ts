/**
 * The message of a `host_refused` failure (#3787): the host inference relay
 * refused a model request, and the turn says so in the host's words, never
 * the relay's or a runtime's text. Shared by both backends (#5612 item 25),
 * so a refused Claude turn (`hostRefusal`,
 * `packages/ui-backend-claude/src/host-refusal.ts`) and a refused pi turn
 * (`failureFromPiError`, `packages/ui-backend-pi/src/turn-failure.ts`) name
 * the same cause in the same words. A helper both backends import is public
 * toolkit on `/server` (docs/decisions/backend-authoring-toolkit.md).
 */
import { googleHistoryRefusal } from "./google-history-refusal.js";
import { GOOGLE_TRAINING_REFUSAL_REASONS } from "../tool-contracts/google.js";

/** Host denial causes the relay reports (`InferenceRelayEvent.denialReason`), in plain words. */
const DENIAL_DETAILS: Readonly<Record<string, string>> = {
  safety_changed: "safety changed during admission",
  max_bytes_per_turn: "the turn's network byte limit was reached",
  call_not_admitted: "the host did not admit this connection",
  destination_not_allowed: "the destination is not allowed by the host's network policy",
  destination_port: "the destination port is not allowed",
  unresolved_destination: "the destination could not be resolved",
  private_destination: "the destination is a private address",
  metadata_destination: "the destination is a metadata address",
  outward_not_approved: "the outward connection was not approved",
  turn_cancelled: "the turn was cancelled",
  client_disconnected: "the request was cancelled",
  inference_admission_refused: "network admission was refused",
  inference_request_too_large: "the inference request exceeded the host's size limit",
};

/**
 * @experimental Backend toolkit; may change before 1.0.
 *
 * What a turn says when the relay refused its model request, for the one
 * cause the relay observed (undefined when it observed none, or causes that
 * conflict). Only first-party causes become prose: a request refused because
 * its chat holds Google results says why in the reviewed sentence every such
 * refusal shares (#5612 item 17); a known host denial names its cause; any
 * other claims none.
 */
export function hostRefusalMessage(reason: string | undefined): string {
  const why = googleHistoryRefusal(reason);
  if (why) return `The host refused this model request. ${why}`;
  const detail =
    reason !== undefined && Object.hasOwn(DENIAL_DETAILS, reason)
      ? DENIAL_DETAILS[reason]
      : undefined;
  return `The host refused this model request${detail ? ` (${detail})` : ""}.`;
}

/**
 * Whether `text` is exactly one of the sentences `hostRefusalMessage` gives (#5690), for any cause it words, the
 * Google history refusals included. Host-only: a surface that quotes a refusal's sentence to the model quotes only
 * the host's reviewed words, never other text a failure carried.
 */
export function isHostRefusalMessage(text: string): boolean {
  hostRefusalMessages ??= new Set(
    [
      undefined,
      ...Object.keys(DENIAL_DETAILS),
      ...GOOGLE_TRAINING_REFUSAL_REASONS,
      "inference_admission_unavailable",
    ].map((reason) => hostRefusalMessage(reason)),
  );
  return hostRefusalMessages.has(text);
}
let hostRefusalMessages: Set<string> | undefined;
