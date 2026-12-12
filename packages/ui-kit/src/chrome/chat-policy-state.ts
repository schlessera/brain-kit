import type { IconName } from "../primitives/Icon.js";

/**
 * The chat policy disc and its panel (D59).
 *
 * The states, in the record's codes: `normal` S1, `review` S2, `recording` S3,
 * `restricted` S4 and `unknown` S5. Strict (S6) is not a state of its own but a
 * pip over any of them. The kit draws and names a state; the consumer derives
 * it from the host's projection and owns every action.
 */
export type ChatPolicyState = "normal" | "review" | "recording" | "restricted" | "unknown";

/** Each state's glyph. Every state is a different shape, so none relies on colour. */
export const CHAT_POLICY_GLYPH: Record<ChatPolicyState, IconName> = {
  normal: "secure",
  review: "policy",
  recording: "policy-recording",
  restricted: "policy-restricted",
  unknown: "unverified",
};
