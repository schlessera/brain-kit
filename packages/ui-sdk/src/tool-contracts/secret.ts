/**
 * The secret capture card (#5703): the one host tool through which an agent
 * asks the owner to hand the host a third-party API token.
 *
 * The model names the secret, says what it is for and binds it to exact
 * `https:` origins and one header placement. The owner enters the value on a
 * masked card; the browser sends it straight to the host store over an
 * authenticated route, and the host answers the tool. The result the model
 * reads is composed by the host and holds the name and whether it was
 * stored, never the value. Skill scripts then send their requests through
 * the per-turn secret relay by name.
 *
 * Fixed name, description and schema, in every new interactive session's
 * roster whether or not the host holds any secret, so storing one never
 * changes a session's tools. A session retained before the tool keeps its
 * roster.
 */
import { z } from "zod";
import { defineToolComponentContract } from "./contract.js";

export const REQUEST_SECRET_TOOL_NAME = "request_secret" as const;

/**
 * The headers the host may place a secret in (`SECRET_PLACEMENTS`,
 * `packages/host-runtime/src/server/secret-relay.ts`): `bearer` and `token`
 * are `Authorization: Bearer <value>` and `Authorization: Token <value>`, the
 * others are the header of that name carrying the bare value.
 */
export const REQUEST_SECRET_PLACEMENTS = [
  "bearer",
  "token",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "private-token",
] as const;
export type RequestSecretPlacement = (typeof REQUEST_SECRET_PLACEMENTS)[number];
/** What a request without `placement` binds. */
export const REQUEST_SECRET_DEFAULT_PLACEMENT: RequestSecretPlacement = "bearer";

/** A secret's name: an uppercase letter, then up to 63 uppercase letters, digits or underscores. */
export const REQUEST_SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Origins one request may bind. */
export const REQUEST_SECRET_MAX_ORIGINS = 8;
/** The purpose the card shows, in characters. */
export const REQUEST_SECRET_PURPOSE_MAX = 300;

/** An exact `https:` origin: scheme, host and optional port, nothing else. */
export function isExactHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value && !url.username && !url.password;
  } catch {
    return false;
  }
}

const SINGLE_LINE = /^[^\u0000-\u001f\u007f]*$/;

export const REQUEST_SECRET_INPUT_SCHEMA = /* @__PURE__ */ z.strictObject({
  name: z
    .string()
    .regex(
      REQUEST_SECRET_NAME_PATTERN,
      "1-64 characters: an uppercase letter, then uppercase letters, digits or underscores",
    )
    .describe(
      "The secret's name, such as ITHACA_HARBOUR_TOKEN. Scripts name it in the relay's x-brain-secret header.",
    ),
  purpose: z
    .string()
    .min(1)
    .max(REQUEST_SECRET_PURPOSE_MAX)
    .regex(SINGLE_LINE, "a single line")
    .describe("One line the owner reads on the card: which skill needs it and what for."),
  origins: z
    .array(
      z
        .string()
        .max(2048)
        .refine(isExactHttpsOrigin, "an exact https origin, such as https://api.example.com"),
    )
    .min(1)
    .max(REQUEST_SECRET_MAX_ORIGINS)
    .describe(
      "The exact https origins (scheme, host, optional port; no path) the secret may be sent to.",
    ),
  placement: z
    .enum(REQUEST_SECRET_PLACEMENTS)
    .optional()
    .describe(
      "Which header carries it: bearer (Authorization: Bearer), token (Authorization: Token), or the header of that name. Default bearer.",
    ),
});
export type RequestSecretInput = z.infer<typeof REQUEST_SECRET_INPUT_SCHEMA>;

/**
 * What the model reads: the name and whether the host stored a value under
 * it. `declined` when the owner closed the card. Never a value.
 */
export const REQUEST_SECRET_PAYLOAD_SCHEMA = /* @__PURE__ */ z.strictObject({
  name: z.string().regex(REQUEST_SECRET_NAME_PATTERN),
  stored: z.boolean(),
  reason: z.literal("declined").optional(),
});
export type RequestSecretPayload = z.infer<typeof REQUEST_SECRET_PAYLOAD_SCHEMA>;

/** The host's call as the bridge receives it: the parsed input, placement resolved. */
export interface RequestSecretCall {
  name: string;
  purpose: string;
  origins: string[];
  placement: RequestSecretPlacement;
}

export const REQUEST_SECRET_DESCRIPTION =
  "Ask the owner to enter a third-party API token on a masked card. The host stores it under " +
  "NAME, bound to the exact https origins and header placement given, and answers with the name " +
  "and whether it was stored, never the value. Scripts then send requests through the secret " +
  "relay socket ($BRAIN_SECRET_RELAY_SOCKET) with the headers x-brain-secret: NAME and " +
  "x-brain-secret-origin: <origin>; the host adds the credential. Calling it again for an " +
  "existing NAME replaces its value and binding, and the owner enters the value again.";

export const REQUEST_SECRET_CONTRACT = /* @__PURE__ */ defineToolComponentContract({
  name: REQUEST_SECRET_TOOL_NAME,
  description: REQUEST_SECRET_DESCRIPTION,
  input: REQUEST_SECRET_INPUT_SCHEMA,
  payload: REQUEST_SECRET_PAYLOAD_SCHEMA,
  // Fixed text: a session's system prompt never moves with the host's secrets.
  brief: (name) => `- **Credentials.** Never write an API token, password or other credential
  into the brain, a skill's directory or turn temp, and never put a credential value in a
  command. When a skill needs a third-party token, call \`${name}\` with a NAME and the exact
  https origins it is for: the owner enters the value on a masked card, the host keeps it, and
  the skill's scripts send their requests through the secret relay
  (\`$BRAIN_SECRET_RELAY_SOCKET\`, with headers \`x-brain-secret: NAME\` and
  \`x-brain-secret-origin: <origin>\`), so no value reaches you. If the owner pastes a
  credential into the chat, it is now in this conversation's history for good: do not use or
  repeat it; ask the owner to rotate it at the service and enter the new one on the card.`,
});
