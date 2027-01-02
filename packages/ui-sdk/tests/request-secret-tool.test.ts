/**
 * The secret capture card's contract (#5703): a strict input of a name, a
 * purpose and exact https origins; a handler whose text holds the name and
 * the outcome alone, whatever the host returned; and fixed system-prompt
 * guidance on where credentials never go.
 */
import { describe, expect, test } from "bun:test";
import { buildSystemPromptAppend, handleRequestSecret } from "../src/server/index.js";
import {
  REQUEST_SECRET_INPUT_SCHEMA,
  type RequestSecretCall,
} from "../src/tool-contracts/index.js";

const ORIGIN = "https://api.ithaca.invalid";
const input = {
  name: "ITHACA_HARBOUR",
  purpose: "The harbour skill reads berths.",
  origins: [ORIGIN],
};
const SENTINEL = "odysseus-sentinel-contract-a71c0e44";

/** The guidance the issue fixes, word for word. */
const GUIDANCE = (name: string) =>
  "- **Credentials.** Never write an API token, password or other credential into the brain, a skill's directory or turn temp, and never put a credential value in a command. " +
  `When a skill needs a third-party token, call \`${name}\` with a NAME and the exact https origins it is for: the owner enters the value on a masked card, the host keeps it, and the skill's scripts send their requests through the secret relay (\`$BRAIN_SECRET_RELAY_SOCKET\`, with headers \`x-brain-secret: NAME\` and \`x-brain-secret-origin: <origin>\`), so no value reaches you. ` +
  "If the owner pastes a credential into the chat, it is now in this conversation's history for good: do not use or repeat it; ask the owner to rotate it at the service and enter the new one on the card.";
const flat = (text: string) => text.replace(/\s+/g, " ");

describe("request_secret input", () => {
  test("takes a name, a purpose and exact https origins, and nothing else", () => {
    expect(REQUEST_SECRET_INPUT_SCHEMA.safeParse(input).success).toBe(true);
    expect(
      REQUEST_SECRET_INPUT_SCHEMA.safeParse({ ...input, placement: "x-api-key" }).success,
    ).toBe(true);
    for (const refused of [
      { ...input, name: "ithaca_harbour" },
      { ...input, name: `I${"A".repeat(64)}` },
      { ...input, origins: [] },
      { ...input, origins: ["http://api.ithaca.invalid"] },
      { ...input, origins: [`${ORIGIN}/v1`] },
      { ...input, origins: ["https://penelope:loom@api.ithaca.invalid"] },
      { ...input, origins: Array.from({ length: 9 }, (_, i) => `https://h${i}.ithaca.invalid`) },
      { ...input, purpose: "" },
      { ...input, purpose: "line one\nline two" },
      { ...input, placement: "cookie" },
      { ...input, value: SENTINEL },
    ])
      expect(REQUEST_SECRET_INPUT_SCHEMA.safeParse(refused).success, JSON.stringify(refused)).toBe(
        false,
      );
  });
});

describe("handleRequestSecret", () => {
  test("hands the host the parsed call, bearer by default and each origin once", async () => {
    const calls: RequestSecretCall[] = [];
    const result = await handleRequestSecret(
      { ...input, origins: [ORIGIN, ORIGIN] },
      {
        async requestSecret(call) {
          calls.push(call);
          return { name: call.name, stored: true };
        },
      },
    );
    expect(calls).toEqual([{ ...input, origins: [ORIGIN], placement: "bearer" }]);
    expect(result).toEqual({ isError: false, text: '{"name":"ITHACA_HARBOUR","stored":true}' });
  });

  test("the text is the name and the outcome alone, whatever else the host returned", async () => {
    const result = await handleRequestSecret(input, {
      requestSecret: async () =>
        ({ name: "ITHACA_HARBOUR", stored: false, value: SENTINEL }) as never,
    });
    expect(result.text).not.toContain(SENTINEL);
    expect(JSON.parse(result.text)).toEqual({
      name: "ITHACA_HARBOUR",
      stored: false,
      reason: "declined",
    });
  });

  test("bad input, no host and a host refusal are tool errors", async () => {
    const bad = await handleRequestSecret(
      { ...input, origins: ["http://x.invalid"] },
      {
        requestSecret: async () => ({ name: "X", stored: true }),
      },
    );
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("origins.0");
    const none = await handleRequestSecret(input, {});
    expect(none).toEqual({
      isError: true,
      text: "Host secrets are not available in this conversation, so request_secret cannot be used.",
    });
    const refused = await handleRequestSecret(input, {
      requestSecret: async () => {
        throw new Error(
          "Host secrets are unavailable on this host (key_unset): BRAIN_UI_SECRETS_KEY is not set.",
        );
      },
    });
    expect(refused).toEqual({
      isError: true,
      text: "Host secrets are unavailable on this host (key_unset): BRAIN_UI_SECRETS_KEY is not set.",
    });
  });
});

describe("credential guidance", () => {
  test("a session that lists the card is told where credentials never go, in fixed words", () => {
    for (const name of ["request_secret", "mcp__brain-ui__request_secret"]) {
      const prompt = buildSystemPromptAppend({ secretTool: name });
      expect(flat(prompt), "SECRET_GUIDANCE_TEXT").toContain(GUIDANCE(name));
      expect(buildSystemPromptAppend({ secretTool: name }), "SECRET_GUIDANCE_FIXED").toBe(prompt);
    }
  });

  test("a session without the card is not told about it", () => {
    expect(buildSystemPromptAppend({})).not.toContain("**Credentials.**");
    expect(buildSystemPromptAppend({})).not.toContain("request_secret");
  });
});
