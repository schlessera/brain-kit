/**
 * The message of a `host_refused` failure, shared by both backends (#5612
 * item 25), and the reviewed Google sentences it carries (#5612 items 17 and
 * 31): why the relay refused, in the host's words, and never a code.
 */
import { expect, test } from "bun:test";
import { googleHistoryRefusal } from "../src/internal.js";
import { hostRefusalMessage } from "../src/server/index.js";

test("a Google refusal says why in its reviewed sentence; a host denial names its cause; anything else none", () => {
  expect(hostRefusalMessage("training_declined"), "HOST_REFUSAL_GOOGLE_SENTENCE").toBe(
    `The host refused this model request. ${googleHistoryRefusal("training_declined")}`,
  );
  expect(hostRefusalMessage("max_bytes_per_turn"), "HOST_REFUSAL_NAMES_HOST_CAUSE").toBe(
    "The host refused this model request (the turn's network byte limit was reached).",
  );
  for (const reason of [undefined, "unrecognized", "toString", "__proto__"])
    expect(hostRefusalMessage(reason), `HOST_REFUSAL_CLAIMS_NO_CAUSE ${reason}`).toBe(
      "The host refused this model request.",
    );
});

// #5612 item 31: `training_unconfirmed` also answers a chat holding results from an account the host did not record,
// for which no warning is shown and no confirmation can cover them: its advice says what the owner can do then.
// Review F7: no warning is shown either while no owner's screen is connected to show one, for an account a
// confirmation can cover, so the advice says the results may come from such an account, never that they did.
test("training_unconfirmed's advice covers results from an account no confirmation can cover", () => {
  const advice = googleHistoryRefusal("training_unconfirmed");
  expect(advice, "TRAINING_UNCONFIRMED_ADVICE").toBe(
    "This chat holds Google results the owner has not confirmed this model provider may receive, so nothing was sent; confirm on Brain's warning in a typed conversation, or continue in a new chat. If a typed conversation shows no warning, the results may come from an account no confirmation can cover, so continue in a new chat.",
  );
  expect(advice, "TRAINING_UNCONFIRMED_ADVICE_QUALIFIED").toContain(
    "the results may come from an account no confirmation can cover",
  );
  expect(advice, "TRAINING_UNCONFIRMED_ADVICE_CLAIMS_NO_CAUSE").not.toContain(
    "the results came from",
  );
  for (const reason of [
    "training_unconfirmed",
    "training_declined",
    "training_recipient_unknown",
    "training_record_unavailable",
    "inference_admission_unavailable",
  ])
    expect(googleHistoryRefusal(reason), `GOOGLE_SENTENCE_NAMES_NO_CODE ${reason}`).not.toMatch(
      /training_|inference_admission|_unavailable/,
    );
});
