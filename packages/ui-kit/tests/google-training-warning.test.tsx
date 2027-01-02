/**
 * Brain's training warning as markup (#5127): a pure function of props. A
 * tap's answer and geometry are the stories' play functions under
 * `stories/google/GoogleTrainingWarningCard.stories.tsx`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import type { GoogleTrainingWarning } from "@schlessera/brain-ui-sdk/tool-contracts";

import {
  claudeSubscription,
  piGateway,
  piOpenAiKey,
  trainingAccount,
} from "../fixtures/google-training-warnings.js";
import * as settings from "../src/google/google-settings.js";
import {
  GoogleTrainingWarningCard,
  googleTrainingCardName,
  googleTrainingSettledName,
  trainingRecipientName,
  type GoogleTrainingAnswer,
  type GoogleTrainingRecipientView,
} from "../src/google/GoogleTrainingWarningCard.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}
const text = (doc: Document, name: string) =>
  doc.querySelector(`[data-google-training-${name}]`)?.textContent ?? null;

test("compile-time proof (tsc, not this runner): the host's warning payload type-checks as the card's recipient", () => {
  const payload: GoogleTrainingWarning = {
    request: "training",
    recipient: { kind: "model", ...claudeSubscription },
    account: trainingAccount,
  };
  const recipient: GoogleTrainingRecipientView = payload.recipient;
  expect(recipient.origin).toBe("https://api.anthropic.com");
});

describe("the pending warning", () => {
  const doc = draw(
    <GoogleTrainingWarningCard
      recipient={claudeSubscription}
      account={trainingAccount}
      onAnswer={() => {}}
    />,
  );
  test("names the recipient, how it sends, where to, and the Google account", () => {
    expect(doc.querySelector("h3")?.textContent, "TRAINING_CARD_QUESTION").toBe(
      "Send your Google results to Anthropic?",
    );
    expect(text(doc, "recipient"), "TRAINING_CARD_NAMES_RECIPIENT").toBe("Anthropic");
    expect(text(doc, "route")).toBe("Claude · subscription");
    expect(text(doc, "origin")).toBe("https://api.anthropic.com");
    expect(text(doc, "account"), "TRAINING_CARD_NAMES_ACCOUNT").toBe("odysseus@example.com");
  });
  test("says what Proceed confirms, and offers exactly Proceed and Don't send", () => {
    expect(text(doc, "why"), "TRAINING_COVERS_CALENDAR").toContain("Gmail and Calendar");
    expect(text(doc, "ask")).toBe(
      "Proceed only if this Anthropic account does not train on your data. Brain can't check that setting for you.",
    );
    expect(
      [...doc.querySelectorAll("[data-google-training-choices] [data-bk-button]")].map((b) =>
        b.getAttribute("aria-label"),
      ),
      "TRAINING_CARD_TWO_CHOICES",
    ).toEqual([
      "Proceed: Anthropic does not train on my data",
      "Don't send, nothing reaches Google",
    ]);
  });
});

test("an address Brain does not know is named by its host, with no billing claimed", () => {
  expect(trainingRecipientName(piGateway)).toBe(
    "inference-gateway.harbour-of-phorcys.ithaca.example:8443",
  );
  const doc = draw(<GoogleTrainingWarningCard recipient={piGateway} account={trainingAccount} />);
  expect(text(doc, "route")).toBe("Pi");
});

test("the warning card and Settings' confirmations name a recipient from one table (#5599 item 9)", () => {
  // One naming table: the card's name for a model provider is the confirmations list's own function.
  expect(trainingRecipientName, "TRAINING_ONE_NAMING_TABLE").toBe(
    (settings as Record<string, unknown>).trainingRecipientName as typeof trainingRecipientName,
  );
  for (const recipient of [claudeSubscription, piOpenAiKey, piGateway]) {
    const doc = draw(<GoogleTrainingWarningCard recipient={recipient} account={trainingAccount} />);
    const model = { kind: "model" as const, ...recipient };
    expect(
      [text(doc, "recipient"), text(doc, "route")],
      `TRAINING_CARD_AND_LIST_AGREE ${recipient.origin}`,
    ).toEqual([settings.trainingRecipientWords(model), settings.trainingRouteWords(model)]);
  }
});

describe("answered, it is one line with no choices", () => {
  for (const [answer, words] of [
    ["proceed", "Confirmed"],
    ["decline", "Not sent"],
  ] as const)
    test(answer, () => {
      const doc = draw(
        <GoogleTrainingWarningCard
          recipient={claudeSubscription}
          account={trainingAccount}
          answer={answer}
        />,
      );
      expect(text(doc, "line")).toBe(`${words} · Google to Anthropic · odysseus@example.com`);
      expect(
        doc.querySelector("[data-google-training-choices]"),
        "TRAINING_ANSWERED_NO_CHOICES",
      ).toBeNull();
    });
  test("closed elsewhere names no choice", () => {
    const doc = draw(
      <GoogleTrainingWarningCard
        recipient={claudeSubscription}
        account={trainingAccount}
        closed="expired"
      />,
    );
    expect(text(doc, "line")).toBe(
      "Ended without an answer · Google to Anthropic · odysseus@example.com",
    );
  });
});

describe("what the card is called (#5579, #5588)", () => {
  test("pending, its group is named as Brain's question; a host names its focus target the same", () => {
    const doc = draw(
      <GoogleTrainingWarningCard
        recipient={claudeSubscription}
        account={trainingAccount}
        onAnswer={() => {}}
      />,
    );
    const card = doc.querySelector("[data-google-training-warning]")!;
    expect(
      [card.getAttribute("role"), card.getAttribute("aria-label")],
      "TRAINING_CARD_GROUP_NAME",
    ).toEqual(["group", "Brain asks: Send your Google results to Anthropic?"]);
    expect(googleTrainingCardName(claudeSubscription), "TRAINING_CARD_NAME_HELPER").toBe(
      card.getAttribute("aria-label") ?? "",
    );
  });

  test("settled, it is named by its outcome in the line's own words and where the results go, never as still asking", () => {
    const cases: [GoogleTrainingAnswer | "expired" | "answered", string][] = [
      ["proceed", "Brain's training warning: confirmed, Google to Anthropic"],
      ["decline", "Brain's training warning: not sent, Google to Anthropic"],
      ["expired", "Brain's training warning: ended without an answer, Google to Anthropic"],
      ["answered", "Brain's training warning: answered on another device, Google to Anthropic"],
    ];
    for (const [settled, name] of cases)
      expect(
        googleTrainingSettledName(claudeSubscription, settled),
        `TRAINING_SETTLED_NAME: ${settled}`,
      ).toBe(name);
  });
});

// #5560: a held key's repeats, or a key inside a composition, are not presses, as on the read card.
describe("Enter and Space answer once per press", () => {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  let win: Window;
  let root: Root | undefined;

  beforeAll(() => {
    win = new Window();
    for (const [key, value] of Object.entries({
      window: win,
      document: win.document,
      navigator: win.navigator,
      HTMLElement: win.HTMLElement,
      IS_REACT_ACT_ENVIRONMENT: true,
    })) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
  });
  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    win.document.body.innerHTML = "";
  });
  afterAll(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const press = (button: HTMLElement, init: Record<string, unknown>) =>
    act(() => {
      const ev = new win.KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        ...init,
      });
      button.dispatchEvent(ev as unknown as Event);
      if (!ev.defaultPrevented && button.tagName === "BUTTON") button.click();
    });

  test("Enter or Space held down, or pressed inside a composition, on Proceed or Don't send answers nothing; a fresh press answers once", () => {
    const answers: GoogleTrainingAnswer[] = [];
    const host = win.document.createElement("div") as unknown as HTMLElement;
    win.document.body.appendChild(host as never);
    root = createRoot(host);
    act(() =>
      root!.render(
        <GoogleTrainingWarningCard
          recipient={claudeSubscription}
          account={trainingAccount}
          onAnswer={(answer) => answers.push(answer)}
        />,
      ),
    );
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("button")];
    expect(
      buttons.map((b) => b.getAttribute("aria-label")),
      "TRAINING_HELD_KEYS_BUTTONS",
    ).toEqual([
      "Proceed: Anthropic does not train on my data",
      "Don't send, nothing reaches Google",
    ]);
    for (const button of buttons)
      for (const key of ["Enter", " "])
        for (const init of [{ repeat: true }, { isComposing: true }])
          press(button, { key, ...init });
    expect(answers, "TRAINING_HELD_OR_COMPOSING_NOTHING").toEqual([]);
    press(buttons[0]!, { key: "Enter" });
    press(buttons[1]!, { key: " " });
    expect(answers, "TRAINING_FRESH_PRESS_ONCE").toEqual(["proceed", "decline"]);
  });
});
