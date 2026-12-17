import preview from "#.storybook/preview";
import { expect, fn, userEvent, within } from "storybook/test";

import { SecretCaptureCard } from "../../src/agents/SecretCaptureCard.js";
import { stage } from "../_stage.js";

/**
 * The secret capture card (#5703): an agent asked the owner for a third-party
 * token. The destinations come before the input; the value is masked and
 * leaves the card only through `onStore`.
 */
const meta = preview.meta({
  title: "Agents/SecretCaptureCard",
  component: SecretCaptureCard,
  decorators: [stage],
  args: {
    name: "ITHACA_HARBOUR_TOKEN",
    purpose: "The harbour-schedule skill reads tomorrow's berths from the Ithaca harbour office.",
    origins: ["https://api.ithaca.invalid"],
    placement: "bearer",
    existing: null,
    onStore: fn(async () => {}),
    onDecline: fn(),
  },
});

/** A new secret: one destination, the default bearer header. */
export const Default = meta.story({
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const input = canvas.getByLabelText("Value") as HTMLInputElement;
    await expect(input.type).toBe("password");
    await expect(input.autocomplete).toBe("off");
    await expect(canvas.getByText("https://api.ithaca.invalid")).toBeVisible();
    await userEvent.type(input, "odysseus-story-value");
    await userEvent.click(canvas.getByRole("button", { name: "Store ITHACA_HARBOUR_TOKEN" }));
    await expect(args.onStore).toHaveBeenCalledWith("odysseus-story-value");
  },
});

/** Several destinations and a named header. */
export const SeveralOrigins = Default.extend({
  args: {
    name: "AEOLUS_WINDS_KEY",
    purpose: "The sailing-forecast skill asks Aeolus' bag-of-winds service for the week ahead.",
    origins: ["https://winds.aeolia.invalid", "https://backup.aeolia.invalid:8443"],
    placement: "x-api-key",
  },
  play: undefined,
});

/** The host already holds the name: storing replaces it, and here it adds a destination. */
export const ReplacesStored = Default.extend({
  args: {
    origins: ["https://api.ithaca.invalid", "https://berths.ithaca.invalid"],
    existing: { origins: ["https://api.ithaca.invalid"], placement: "bearer" },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText("replaces stored")).toBeVisible();
    await expect(
      canvasElement.querySelector("[data-secret-existing]")?.textContent ?? "",
    ).toContain("including destinations it does not have now");
  },
});

/** The host refused the value: its words show, and the card stays answerable. */
export const Refused = Default.extend({
  args: {
    onStore: fn(async () => {
      throw new Error("The value contains a line break.");
    }),
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByLabelText("Value"), "odysseus-story-value");
    await userEvent.click(canvas.getByRole("button", { name: "Store ITHACA_HARBOUR_TOKEN" }));
    await expect(await canvas.findByRole("alert")).toHaveTextContent(
      "The value contains a line break.",
    );
  },
});
