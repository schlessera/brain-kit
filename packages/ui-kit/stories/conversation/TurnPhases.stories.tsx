import type { ReactElement, ReactNode } from "react";

import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";
import { Composer } from "../../src/chrome/Composer.js";
import { StreamingAnswer } from "../../src/conversation/StreamingAnswer.js";
import { Icon } from "../../src/primitives/Icon.js";
import { color, font } from "../../src/tokens.js";
import { stage } from "../_stage.js";

/**
 * What the host is doing with a turn, in the person's words (#4311).
 *
 * Before any content the waiting row's word changes and the turn's one clock
 * runs on. After a tool, and after a complete answer, the same row stands
 * under the content without a clock or a stop. The host app announces the
 * phases itself, less often than they change, so the row here is not live.
 */
const meta = preview.meta({
  title: "Conversation/Turn phases",
  component: StreamingAnswer,
  decorators: [stage],
});

const waiting = (word: string | undefined, elapsed?: string) => (
  <StreamingAnswer
    phase="thinking"
    phaseLabel={word}
    elapsed={elapsed}
    lines={2}
    stoppable={false}
    live={false}
  />
);
const after = (word: string) => (
  <StreamingAnswer phaseLabel={word} bars={false} stoppable={false} live={false} />
);
const column = (...children: ReactNode[]) => (
  <div style={{ display: "flex", flexDirection: "column", gap: 12, width: "100%" }}>
    {children.map((child, index) => (
      <div key={index}>{child}</div>
    ))}
  </div>
);
const answer = (
  <p style={{ margin: 0, font: `400 13.5px/1.7 ${font.body}`, color: color.ink }}>
    The shroud is woven by day, and undone again at night.
  </p>
);
/** Stands in for the host's finished tool row. */
const edited = (
  <div
    style={{
      display: "flex",
      alignItems: "center",
      gap: 8,
      font: `500 11px/1.3 ${font.mono}`,
      color: color.inkDim,
    }}
  >
    <Icon icon="finished" size={12} />
    <span style={{ overflowWrap: "anywhere" }}>Edit src/odyssey/loom.ts</span>
  </div>
);
const composer = (props: { hint?: string; blockedWhy?: string }) => (
  <Composer
    value="And who saw Penelope at the loom?"
    onChange={fn()}
    onSend={fn()}
    onAttach={fn()}
    state={props.blockedWhy ? "offline" : "ready"}
    {...props}
  />
);

const HELD = "Sends when Brain has finished the last message.";

/** Every state the maintainer signs off, and the visual baselines capture. */
const STATES: Record<string, ReactNode> = {
  preparing: waiting("getting ready", "2s"),
  starting: waiting("starting the agent", "4s"),
  model: waiting("reading the conversation", "6s"),
  unknown: waiting(undefined, "6s"),
  "no-host-start": waiting("getting ready"),
  recording: column(edited, after("recording changes")),
  "finishing-queue": column(
    answer,
    after("finishing up"),
    composer({ hint: "enter to queue a follow-up" }),
  ),
  "finishing-disabled": column(answer, after("finishing up"), composer({ blockedWhy: HELD })),
  idle: column(answer, composer({})),
};

export const AllStates = meta.story({
  parameters: { stageWidth: 720 },
  render: () => (
    <>
      {Object.entries(STATES).map(([name, node]) => (
        <div key={name} data-state={name} style={{ width: "100%", minWidth: 0 }}>
          {node}
        </div>
      ))}
    </>
  ),
});

/** The word is text beside a decorative dot, and this row leaves announcing to its host. */
export const BeforeContent = meta.story({
  render: () => STATES.model as ReactElement,
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText("reading the conversation")).toBeVisible();
    await expect(canvas.getByText("6s")).toBeVisible();
    await expect(canvasElement.querySelector("[aria-live]")).toBeNull();
    await expect(canvas.queryByText("Stop")).toBeNull();
  },
});

export const AfterATool = meta.story({
  render: () => STATES.recording as ReactElement,
  play: async ({ canvas, canvasElement }) => {
    await expect(canvas.getByText("recording changes")).toBeVisible();
    await expect(canvasElement.querySelector("[data-stream-elapsed]")).toBeNull();
  },
});

/** The draft stays editable, and a pointer or a screen reader finds out why Send waits. */
export const FinishingWithoutAQueue = meta.story({
  render: () => STATES["finishing-disabled"] as ReactElement,
  play: async ({ canvas }) => {
    const send = canvas.getByRole("button", { name: /^Send/ });
    await expect(send).toHaveAttribute("aria-disabled", "true");
    await expect(send).toHaveAccessibleDescription(HELD);
    await expect(send).toHaveAttribute("title", HELD);
    await expect(getComputedStyle(send).pointerEvents, "its tooltip can show").not.toBe("none");
    await expect(canvas.getByRole("textbox")).toBeEnabled();
    await expect(canvas.queryByRole("button", { name: /stop/i })).toBeNull();
  },
});
