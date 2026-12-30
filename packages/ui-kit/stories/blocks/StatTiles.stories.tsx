import preview from "#.storybook/preview";
import { expect } from "storybook/test";

import { digestStats } from "../../fixtures/events.js";
import { answerStats } from "../../fixtures/search.js";
import { StatTiles, type StatTile } from "../../src/blocks/StatTiles.js";
import { stage, wide } from "../_stage.js";

/** The design's four-tile row, one tile per accent. */
const FOUR: StatTile[] = [
  { label: "unfiled", value: "3", icon: "filer", tone: "teal" },
  { label: "deadlines < 14d", value: "1", icon: "deadline", tone: "gold", meta: "Launch the raft" },
  { label: "failed runs", value: "1", icon: "failed", tone: "red", meta: "wind service" },
  { label: "spend today", value: "$1.90", icon: "wallet", tone: "ink", meta: "of $5 cap" },
];

const meta = preview.meta({
  title: "Blocks/StatTiles",
  component: StatTiles,
  decorators: [stage],
  args: { tiles: digestStats },
  argTypes: { minTile: { control: { type: "number", min: 90, max: 220, step: 1 } } },
});

/**
 * Numbers that answer a question at a glance. Display serif, so they read
 * as an answer rather than as a dashboard, and only the numbers that imply
 * something to do about them are coloured.
 */
export const Default = meta.story({});

export const Four = Default.extend({ args: { tiles: FOUR } });

/** With no tiles there is nothing to report, so nothing is drawn. */
export const NoTiles = meta.story({
  render: () => <StatTiles />,
  play: async ({ canvasElement }) => {
    await expect(canvasElement).toHaveTextContent("");
  },
});

/** Three, above a structured answer. Three is the shape at a phone width; D22
 * allows a fourth past 1100px. */
export const Three = Default.extend({ args: { tiles: answerStats } });

export const Two = Default.extend({ args: { tiles: digestStats.slice(0, 2) } });

/**
 * An UNTONED value is primary ink — an unremarkable number is still a number
 * you read — and `neutral` is the grey accent, for a value that is machine
 * meta rather than an answer (D33). Side by side with an amber tile, the
 * difference is the whole reason the component reads as prose.
 */
export const UntonedIsInk = Default.extend({
  args: {
    tiles: [
      { label: "days out", value: "3,652", icon: "history" },
      { label: "run", value: "#4c1", icon: "activity", tone: "neutral" },
      { label: "waiting on you", value: "3", icon: "approval", tone: "amber" },
    ],
  },
});

/** The wider prose measure retains D22's three-column cap. */
export const Wide = Default.extend({ parameters: wide });

/** D22 allows all four tiles on a row past 1100px. */
export const FourDesktop = Four.extend({ parameters: { stageWidth: 1280 } });
