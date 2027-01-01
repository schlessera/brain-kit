import { useState } from "react";
import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";

import { Button } from "../../src/primitives/Button.js";
import type { ButtonTone } from "../../src/types.js";
import { Row, stage, wide } from "../_stage.js";

const TONES: ButtonTone[] = ["primary", "affirm", "ghost", "quiet", "danger", "suggest"];
const SIZES = ["sm", "md", "lg"] as const;

const defaultArgs = {
  label: "Tie me to the mast",
  tone: "primary" as ButtonTone,
  size: "lg" as const,
  icon: "confirm" as const,
  effect: "write_policy",
  block: true,
  type: "button" as const,
  onClick: fn(),
};

const meta = preview.meta({
  title: "Primitives/Button",
  component: Button,
  decorators: [stage],
  args: defaultArgs,
  argTypes: {
    tone: { control: "select", options: TONES },
    size: { control: "select", options: SIZES },
    icon: { control: "text" },
  },
});

/**
 * `effect` is the mono chip naming what the tap actually does. The design
 * system's rule is: no unnamed effects.
 *
 * Note the args set `size: "lg"` because `data-props` does. The component's own
 * runtime fallback is `"md"` — a `data-props` default is a story arg, never a
 * React default.
 */
export const Default = meta.story({ args: defaultArgs });

export const Affirm = Default.extend({
  args: { label: "Approve the raft manifest", tone: "affirm", effect: "enqueue" },
});

export const Danger = Default.extend({
  args: {
    label: "Sail the Charybdis side",
    tone: "danger",
    icon: "policy",
    effect: "commit_route",
  },
});

/** A subtitle carries the consequence the label cannot fit. */
export const WithSubtitle = Default.extend({
  args: {
    label: "Pass Scylla",
    subtitle: "Circe: six of the crew, and the ship survives",
    tone: "suggest",
    icon: "suggestion",
    effect: "commit_route",
  },
});

/** Not `block`, so it sizes to its content and centres — the inline form used
 * in a row of two. */
export const Inline = Default.extend({
  args: {
    label: "Later",
    tone: "quiet",
    size: "sm",
    block: false,
    icon: "later",
    effect: undefined,
  },
});

/**
 * Dimmed and natively inert: `opacity .45`, `pointer-events: none`, native
 * `disabled` attribute, and out of the tab order. The design pairs a disabled
 * control with a mono line saying *why*, which is the caller's `subtitle`.
 */
export const Disabled = Default.extend({
  args: {
    disabled: true,
    tone: "affirm",
    label: "Sail for Ithaca",
    subtitle: "The raft is short two planks",
    effect: "depart",
  },
  play: async ({ canvas, args }) => {
    const button = (await canvas.findByRole("button")) as HTMLButtonElement;
    await expect(button.tagName).toBe("BUTTON");
    await expect(button.disabled).toBe(true);
    await expect(button.getAttribute("aria-disabled")).toBeNull();
    // Inert means inert: native disabled and unattached handler stop every click.
    button.click();
    await expect(args.onClick).not.toHaveBeenCalled();
  },
});

/**
 * Explanatory `ariaDisabled`: remains focusable and tappable so the caller can
 * explain what is missing instead of leaving a silent no-op.
 */
export const AriaDisabled = Default.extend({
  args: {
    ariaDisabled: true,
    tone: "quiet",
    label: "2 left to answer",
    effect: undefined,
  },
  play: async ({ canvas, userEvent, args }) => {
    const button = (await canvas.findByRole("button")) as HTMLButtonElement;
    await expect(button.disabled).toBe(false);
    await expect(button).toHaveAttribute("aria-disabled", "true");
    await userEvent.tab();
    await expect(button).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(args.onClick).toHaveBeenCalledTimes(1);
  },
});

/**
 * Focus, hover and pressed, ported as designed.
 *
 * The rules live in `components.css` because a pseudo-class cannot be expressed
 * in a React `style` object; the per-tone hover palette reaches them as
 * `--hv-bg` / `--hv-bd` / `--hv-fg` on this element's own inline style.
 * `:focus-visible`, not `:focus`, so a pointer tap leaves no ring behind —
 * which is why this test tabs to the button rather than clicking it.
 */
export const Focused = Default.extend({
  play: async ({ canvas, userEvent, args }) => {
    const button = (await canvas.findByRole("button")) as HTMLButtonElement;
    await expect(button.tagName).toBe("BUTTON");
    await expect(button.type).toBe("button");
    await userEvent.tab();
    await expect(button).toHaveFocus();
    await expect(button.matches(":focus-visible")).toBe(true);
    // Hover values are present to be read by the stylesheet, and they are the
    // tone's own step up — never another tone.
    await expect(button.style.getPropertyValue("--hv-bg")).toContain(
      "--bk-button-hover-bg-primary",
    );
    // Native Enter and Space each activate the button once.
    await userEvent.keyboard("{Enter}");
    await userEvent.keyboard(" ");
    await expect(args.onClick).toHaveBeenCalledTimes(2);
  },
});

function FormActionsDemo() {
  const [submitted, setSubmitted] = useState(0);
  const [helped, setHelped] = useState(0);
  return (
    <form
      style={{ display: "flex", flexDirection: "column", gap: 10 }}
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitted((n) => n + 1);
      }}
    >
      <input
        aria-label="Destination"
        name="destination"
        defaultValue="Ithaca"
        style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid var(--bk-color-edge)" }}
      />
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <Button
          label="Check wind"
          tone="ghost"
          size="sm"
          block={false}
          onClick={() => setHelped((n) => n + 1)}
        />
        <Button label="Reset" type="reset" tone="quiet" size="sm" block={false} />
        <Button label="Chart course" type="submit" tone="primary" size="sm" block={false} />
      </div>
      <output data-form-status="">{`submitted:${submitted} helped:${helped}`}</output>
    </form>
  );
}

/**
 * Explicit native form actions (#1474): `type="submit"` and `type="reset"` work
 * without `onClick`, while a default `Button` inside a `<form>` uses
 * `type="button"` and never submits it by accident.
 */
export const FormActions = meta.story({
  args: defaultArgs,
  render: () => <FormActionsDemo />,
  play: async ({ canvas, userEvent }) => {
    const input = (await canvas.findByLabelText("Destination")) as HTMLInputElement;
    const status = await canvas.findByRole("status");
    const check = (await canvas.findByRole("button", { name: "Check wind" })) as HTMLButtonElement;
    const reset = (await canvas.findByRole("button", { name: "Reset" })) as HTMLButtonElement;
    const submit = (await canvas.findByRole("button", {
      name: "Chart course",
    })) as HTMLButtonElement;

    await expect(check.type).toBe("button");
    await expect(reset.type).toBe("reset");
    await expect(submit.type).toBe("submit");

    await userEvent.clear(input);
    await userEvent.type(input, "Pylos");
    await userEvent.click(check);
    await expect(status).toHaveTextContent("submitted:0 helped:1");
    await userEvent.click(reset);
    await expect(input.value).toBe("Ithaca");
    await expect(status).toHaveTextContent("submitted:0 helped:1");
    await userEvent.click(submit);
    await expect(status).toHaveTextContent("submitted:1 helped:1");
  },
});

/** Full width in a wide container. The label column takes the slack and the
 * effect chip stays pinned to the right. */
export const Wide = Default.extend({ parameters: wide });

export const TonesBySize = meta.story({
  args: defaultArgs,
  parameters: { stageWidth: "none" },
  render: () => (
    <>
      {TONES.map((tone) => (
        <Row key={tone} caption={tone}>
          {SIZES.map((size) => (
            <Button
              key={size}
              tone={tone}
              size={size}
              block={false}
              label={size}
              icon="confirm"
              onClick={fn()}
            />
          ))}
        </Row>
      ))}
    </>
  ),
});

export const Tapped = meta.story({
  args: defaultArgs,
  play: async ({ canvas, userEvent, args }) => {
    await userEvent.click(await canvas.findByText("Tie me to the mast"));
    await expect(args.onClick).toHaveBeenCalled();
  },
});

/**
 * `reach` (#3252): a 44px target, not a 44px box. Under a coarse pointer each
 * Button's target reaches 44px about its paint; the paint keeps its size.
 *
 * Two `sm` Buttons stacked 16px apart: each reaches 7.8px past its 28.4px
 * paint, so 16px is the least whole-pixel gap at which neither steals the
 * other's edge. The probe reads `elementFromPoint` 1px inside each 44px
 * target's edges, where a theft would show (the API rounds the point to whole
 * pixels, so a probe closer than that can land on a touching neighbour), and a
 * point 2px past the target belongs to nothing. Under a fine pointer there is
 * no reach, so only the paint is hit.
 */
export const ReachPastPaint = meta.story({
  args: defaultArgs,
  render: (args) => (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "flex-start",
        gap: 16,
        padding: 24,
      }}
    >
      <Button
        {...args}
        size="sm"
        block={false}
        reach
        label="Hoist the sail"
        effect={undefined}
        icon={undefined}
      />
      <Button
        {...args}
        size="sm"
        block={false}
        reach
        label="Lower the sail"
        effect={undefined}
        icon={undefined}
      />
    </div>
  ),
  play: async ({ canvas }) => {
    const buttons = await canvas.findAllByRole("button");
    const coarse = matchMedia("(any-pointer: coarse)").matches;
    for (const el of buttons) {
      const box = el.getBoundingClientRect();
      await expect(Math.round(box.height)).toBe(28);
      const half = coarse ? 21 : box.height / 2 - 1;
      const mid = box.top + box.height / 2;
      const owner = (y: number) =>
        document.elementFromPoint(box.left + box.width / 2, y)?.closest("button");
      await expect([owner(mid - half) === el, owner(mid + half) === el]).toEqual([true, true]);
      await expect(owner(mid - (coarse ? 24 : box.height / 2 + 2)) ?? null).not.toBe(el);
    }
  },
});
