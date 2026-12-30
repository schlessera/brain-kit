import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";

import { emptyStates } from "../../fixtures/actions.js";
import { EmptyState } from "../../src/conversation/EmptyState.js";
import { stage, wide } from "../_stage.js";

/** The design's own sentence for each variant. The kit supplies the glyph, the
 * tone and the title; the reason is always the caller's. */
const BODY = {
  "no-results": "Ten years of this voyage are written down. This is not one of the things in them.",
  offline:
    "The brain is on the other side of an ocean. Reads are served from the last index; anything queued keeps running there.",
  "first-run":
    "Point Brain at a folder and it will build the index, then start filing what arrives.",
  quiet: "Escalations are held until 08:00. Anything urgent still lands in Actions.",
} as const;

const byVariant = Object.fromEntries(emptyStates.map((e) => [e.variant, e]));

const meta = preview.meta({
  title: "Conversation/EmptyState",
  component: EmptyState,
  decorators: [stage],
  args: {
    variant: "caught_up",
    body: "Everything that came in overnight has been filed or answered. Brain keeps working and will escalate here if it gets stuck.",
    meta: "last escalation 4m ago · 41 resolved this week",
  },
  argTypes: { minHeight: { control: { type: "number", min: 0, max: 600, step: 10 } } },
});

/**
 * Screen-level emptiness, where `Placeholder` is card-level. An Actions tab
 * with nothing in it is a whole screen, and that screen reads as REASSURANCE
 * rather than absence — "nothing is waiting on you", not "no data".
 */
export const Default = meta.story({});

export const NoResults = Default.extend({
  args: { variant: "no-results", body: BODY["no-results"], meta: undefined },
});

/**
 * `offline` and `first-run` are the same shape because both are states the
 * user can fix. The source's sentence for this one named a real VPN product,
 * which `AGENTS.md` bans outright, so it is replaced here.
 */
export const Offline = Default.extend({
  args: { variant: "offline", body: BODY.offline, meta: undefined },
});

export const FirstRun = Default.extend({
  args: { variant: "first-run", body: BODY["first-run"], meta: undefined },
});
export const Quiet = Default.extend({
  args: { variant: "quiet", body: BODY.quiet, meta: undefined },
});

/** The app's own first run: the logo on a plain tile in place of the icon. */
export const Brand = Default.extend({
  args: {
    variant: "first-run",
    brand: true,
    title: "What do you need to know?",
    body: "Ask in your own words.",
    meta: undefined,
  },
});

/** A variant's title is a default, so a caller can say something more specific
 * without losing the glyph or the tone. */
export const OverriddenCopy = Default.extend({
  args: { ...byVariant["no-results"], variant: "no-results" },
});

/** `minHeight` centres the state inside a screen rather than shrink-wrapping
 * it inside a card. */
export const FullScreen = Default.extend({ args: { minHeight: 420 }, parameters: wide });

export const Wide = Default.extend({ parameters: wide });

/**
 * THE ONE PLACE THIS PORT WIDENS THE API, as wave 2 did for six components:
 * the source draws these buttons and gives no way to operate them. Both
 * callbacks are optional and absent by default, so the render without them is
 * the source's exactly — and D20's gating rule means a button with no handler
 * gets no role and no tab stop.
 */
export const WithActions = meta.story({
  args: {
    variant: "first-run",
    body: BODY["first-run"],
    meta: undefined,
    primaryLabel: "Ask something",
    primaryIcon: "chat",
    primaryTone: "primary",
    secondaryLabel: "Index a folder",
    onPrimary: fn(),
    onSecondary: fn(),
  },
  play: async ({ canvas, userEvent, args }) => {
    await userEvent.click(await canvas.findByText("Ask something"));
    await expect(args.onPrimary).toHaveBeenCalled();

    await userEvent.click(await canvas.findByText("Index a folder"));
    await expect(args.onSecondary).toHaveBeenCalled();
  },
});

export const DecorativeActions = meta.story({
  args: {
    variant: "offline",
    body: BODY.offline,
    meta: undefined,
    primaryLabel: "Retry",
    primaryTone: "quiet",
  },
  play: async ({ canvas }) => {
    await expect(canvas.queryByText("Retry"), "the decorative action is still drawn").toBeVisible();
    await expect(canvas.queryByRole("button")).toBeNull();
  },
});
