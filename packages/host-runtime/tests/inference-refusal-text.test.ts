/**
 * #5612 F1 review F3: the one reading both backends give a runtime's failure, live and on replay, of whether its text
 * is a relay refusal in the runtime's words. A live turn still needs its relay to bind the refusal; this is the words
 * alone.
 */
import { describe, expect, test } from "bun:test";
import { INFERENCE_REFUSAL_MESSAGES, inferenceRefusalText } from "../src/server/inference-relay";

const NAME = `brain-refusal-${"5a".repeat(16)}`;
const body = (message: string) =>
  JSON.stringify({ type: "error", error: { type: "brain_inference_refused", message } });

describe("inferenceRefusalText", () => {
  test("the relay refuses in exactly these words", () => {
    const listed: string[] = [...INFERENCE_REFUSAL_MESSAGES];
    expect(listed.sort(), "REFUSAL_MESSAGES_LISTED").toEqual(
      [
        "Inference credentials unavailable",
        "Inference egress limit exceeded",
        "Inference network admission refused",
        "Inference relay busy",
        "Inference request body did not arrive in time",
        "Inference request cancelled",
        "Inference request interrupted",
        "Inference request refused",
        "Inference upstream redirected; redirects are not followed",
        "Inference upstream unreachable",
        "Only inference requests are relayed",
        "This path is not an authorized inference route",
      ].sort(),
    );
  });

  test.each(INFERENCE_REFUSAL_MESSAGES.map((message) => [message]))(
    "reads %s named in any runtime's words, unnamed in the Claude runtime's, and in the relay's body",
    (message) => {
      for (const text of [
        `Failed to authenticate. API Error: 403 ${message} (${NAME})`,
        `API Error: 503 ${message} (${NAME}).`,
        `403 ${message} (${NAME})`,
        `OpenAI API error (403): ${message} (${NAME})`,
        `Failed to authenticate. API Error: 403 ${message}`,
        `API Error: 499 ${message}.`,
        message,
        `403 ${body(`${message} (${NAME})`)}`,
        `OpenAI API error (403): ${body(message)}`,
      ])
        expect(inferenceRefusalText(text), `REFUSAL_TEXT_READ ${text}`).toBe(true);
    },
  );

  test("a provider's own words, an identity without the relay's words, and the relay's words amid others are not", () => {
    for (const text of [
      "Failed to authenticate. API Error: 401 Invalid bearer token",
      `API Error: 401 invalid x-api-key (${NAME})`,
      "API Error: 403 Inference request refused by the gateway",
      `API Error: 403 Inference request refused (brain-refusal-${"5a".repeat(15)})`,
      "The gateway said: Inference request refused",
      `403 ${JSON.stringify({ type: "error", error: { type: "permission_error", message: "Inference request refused" } })}`,
    ])
      expect(inferenceRefusalText(text), `REFUSAL_TEXT_NOT_READ ${text}`).toBe(false);
  });
});
