import type { ClientMessage } from "@schlessera/brain-ui-sdk/protocol";

/**
 * A chat's compact activity (#6284). The hello and the frame after it (#6278)
 * ask for the same: the SDK's client takes the second for the first.
 */
export const sessionActivity = (sessionId: string) =>
  ({
    type: "activity_subscribe",
    view: "session",
    sessionId,
    includePayloads: false,
    includeLifecycleSubPhases: false,
  }) satisfies ClientMessage;
