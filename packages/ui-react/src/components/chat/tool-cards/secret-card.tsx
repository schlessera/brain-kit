/**
 * `request_secret` in the transcript (#5703): what the host told the agent,
 * which is the name and whether a value was stored, never the value. A
 * refusal (no store on the host, no card shown, the turn ended) is stated in
 * the result's own words.
 */
import { Callout } from "@schlessera/brain-ui-kit";
import type { ToolCallView } from "@schlessera/brain-ui-sdk/client";
import type { RequestSecretPayload } from "@schlessera/brain-ui-sdk/tool-contracts";

import { ClampedPre } from "../tool-views.js";

export function SecretResultCard(payload: RequestSecretPayload) {
  return (
    <div data-secret-result={payload.stored ? "stored" : "declined"}>
      <Callout
        tone={payload.stored ? "teal" : "neutral"}
        variant="boxed"
        icon={payload.stored ? "secure" : "deny"}
        text={
          payload.stored
            ? `${payload.name} is stored on the host. Skills reach it by name through the secret relay.`
            : `${payload.name} was not stored: you declined the card.`
        }
      />
    </div>
  );
}

/** No payload: the host refused, or an older server answered. */
export function SecretResultFallback({ tool }: { tool: ToolCallView }) {
  return tool.output ? <ClampedPre text={tool.output} isError={tool.isError} /> : null;
}
