import type { ReactElement, ReactNode } from "react";

import preview from "#.storybook/preview";
import { expect, fn } from "storybook/test";
import { ChatProfileGroup, type ChatCodeFacts } from "../../src/chrome/ChatProfileGroup.js";
import { Composer } from "../../src/chrome/Composer.js";
import { ReadOnlyNotice } from "../../src/chrome/ReadOnlyNotice.js";
import { stage } from "../_stage.js";

/**
 * Whether a chat may change repositories, or only read them (#4296).
 *
 * The choice sits beside the chat's profile, applies from the next message and
 * never turns itself off. The composer's model chip carries "changes code"
 * only while the choice is on. A tool that failed because something was
 * read-only offers the switch once, under the tool.
 */
const meta = preview.meta({
  title: "Chrome/Repository access",
  component: ChatProfileGroup,
  decorators: [stage],
  parameters: { stageWidth: 390 },
});

const group = (code: Partial<ChatCodeFacts>, running = false, reason?: string) => (
  <ChatProfileGroup
    chat={{
      profile: "governed",
      disabledReason: reason,
      running,
      limits: [{ name: "Per-turn scope", value: "200 tool calls" }],
      onProfile: fn(),
      code: { mode: "read", disabledReason: reason, onMode: fn(), ...code },
    }}
  />
);
const composer = (suffix?: string, reason?: string) => (
  <Composer
    provider="Claude Opus 5.6"
    providerDetail="high"
    providerSuffix={suffix}
    onProvider={fn()}
    state={reason ? "offline" : "ready"}
    blockedWhy={reason}
    value="Mend the loom's tension rig"
    onChange={fn()}
    onSend={fn()}
    onAttach={fn()}
  />
);

/** Every state the maintainer signs off, and the visual baselines capture. */
const STATES: Record<string, ReactNode> = {
  "picker-read": group({}),
  "picker-change": group({ mode: "change" }),
  "picker-saving": group({ saving: true }),
  "picker-error": group({ error: "Couldn't save. Try again." }),
  "picker-running-read": group({ mode: "change", runningMode: "read" }, true),
  "picker-running-change": group({ mode: "read", runningMode: "change" }, true),
  "picker-voice": group({}, false, "Voice uses this brain's policy"),
  "picker-policy": group({}, false, "Set by this brain's policy."),
  "picker-offline": group({}, false, "Needs the host."),
  "trigger-read": composer(),
  "trigger-change": composer("changes code"),
  "trigger-change-offline": composer("changes code", "needs the host · your draft is kept"),
  "notice-offered": <ReadOnlyNotice state="offered" onAllow={fn()} />,
  "notice-allowed": <ReadOnlyNotice state="allowed" onSettings={fn()} />,
  "notice-reason": <ReadOnlyNotice state="offered" reason="Set by this brain's policy." />,
};

export const AllStates = meta.story({
  // A gallery repeats each region; an app draws one.
  parameters: {
    stageWidth: 720,
    a11y: { config: { rules: [{ id: "landmark-unique", enabled: false }] } },
  },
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

export const ReadOnly = meta.story({
  render: () => STATES["picker-read"] as ReactElement,
  play: async ({ canvas }) => {
    await expect(canvas.getByRole("group", { name: "Repositories in this chat" })).toBeVisible();
    await expect(canvas.getByRole("radio", { name: /^Read only/ })).toBeChecked();
    await expect(canvas.getByText("Applies from your next message.")).toBeVisible();
    await expect(canvas.queryByText(/\.gitignore/)).toBeNull();
  },
});

const change = fn();
/** Arrow keys choose within the group, Tab leaves it, and the choice waits for the host. */
export const Keyboard = meta.story({
  render: () => group({ onMode: change }),
  play: async ({ canvas, userEvent }) => {
    canvas.getByRole("radio", { name: /^Governed/ }).focus();
    await userEvent.tab();
    await expect(canvas.getByRole("radio", { name: /^Read only/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect(change).toHaveBeenCalledWith("change");
    await expect(canvas.getByRole("radio", { name: /^Read only/ })).toBeChecked();
    for (const radio of canvas.getAllByRole("radio"))
      await expect(radio.closest("label")!.getBoundingClientRect().height).toBeGreaterThanOrEqual(
        44,
      );
  },
});

/** What a turn that runs keeps, by name when that is certain, and never as if it had changed. */
export const WhileATurnRuns = meta.story({
  parameters: { a11y: { config: { rules: [{ id: "landmark-unique", enabled: false }] } } },
  render: () => (
    <>
      {group({ mode: "change", runningMode: "read" }, true)}
      {group({ mode: "change" }, true)}
    </>
  ),
  play: async ({ canvas }) => {
    await expect(
      canvas.getByText("This turn stays read only. The change applies to your next message."),
    ).toBeVisible();
    await expect(
      canvas.getByText(
        "This turn keeps the access it started with. The change applies to your next message.",
      ),
    ).toBeVisible();
    // The extra line promises no more than the record holds.
    for (const limit of [
      /one diff per turn: tracked and new files/,
      /not the steps in between or files your \.gitignore skips/,
      /Other files each keep their own history/,
      /A record can be partial/,
    ])
      await expect(canvas.getAllByText(limit)).toHaveLength(2);
  },
});

/** The suffix is part of the chip's name, and is whole at 320px whatever the row holds. */
export const TriggerNarrow = meta.story({
  parameters: { stageWidth: 292 },
  render: () => (
    <>
      {composer("changes code")}
      {composer("changes code", "needs the host · your draft is kept")}
    </>
  ),
  play: async ({ canvas, canvasElement }) => {
    const chips = canvas.getAllByRole("button", {
      name: "Model — Claude Opus 5.6 · effort high for the next message · changes code",
    });
    await expect(chips).toHaveLength(2);
    const heights = new Set<number>();
    for (const chip of chips) {
      const [model, suffix] = [...chip.children] as HTMLElement[];
      await expect(suffix!.getBoundingClientRect().top, "under the model name").toBeGreaterThan(
        model!.getBoundingClientRect().top,
      );
      await expect(suffix!.scrollWidth, "never cut").toBeLessThanOrEqual(suffix!.offsetWidth);
      await expect(suffix!.getBoundingClientRect().right).toBeLessThanOrEqual(
        chip.getBoundingClientRect().right,
      );
      heights.add(chip.closest<HTMLElement>("[data-composer-hint]")!.offsetHeight);
    }
    await expect(heights.size, "a reason never changes the row's height").toBe(1);
    await expect(canvasElement.scrollWidth).toBeLessThanOrEqual(canvasElement.clientWidth);
  },
});

const allow = fn();
export const NoticeOffered = meta.story({
  render: () => <ReadOnlyNotice state="offered" onAllow={allow} />,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getAllByRole("button")).toHaveLength(1);
    await userEvent.click(canvas.getByRole("button", { name: "Allow changes" }));
    await expect(allow).toHaveBeenCalled();
    await expect(canvas.getByRole("status")).toBeEmptyDOMElement();
  },
});

const settings = fn();
export const NoticeAllowed = meta.story({
  render: () => <ReadOnlyNotice state="allowed" onSettings={settings} />,
  play: async ({ canvas, userEvent }) => {
    await expect(canvas.getByRole("status")).toHaveTextContent(
      "Changes allowed from your next message.",
    );
    await expect(canvas.queryByRole("button", { name: "Allow changes" })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: "Change in chat settings" }));
    await expect(settings).toHaveBeenCalled();
  },
});

/** Where the choice is not this chat's to make, the reason stands instead of the button. */
export const NoticeWithReason = meta.story({
  render: () => STATES["notice-reason"] as ReactElement,
  play: async ({ canvas }) => {
    await expect(canvas.getByText("Set by this brain's policy.")).toBeVisible();
    await expect(canvas.queryByRole("button")).toBeNull();
    await expect(canvas.queryByText(/allow changes/i)).toBeNull();
  },
});
