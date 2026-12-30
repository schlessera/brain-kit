import preview from "#.storybook/preview";
import { useState } from "react";
import { expect, userEvent } from "storybook/test";
import {
  ThinkingLevelSettings,
  LiveServiceSettings,
  type ThinkingLevel,
} from "../../src/voice/LiveServiceSettings.js";
import { StartCard } from "../../src/voice/StartCard.js";
import { stage, wide } from "../_stage.js";
import { voiceA11y } from "./_checks.js";

const meta = preview.meta({
  title: "Voice/Thinking",
  decorators: [stage],
  parameters: { stageWidth: 320 },
});
const service = "Gemini (thinking)";

function Start(p: { missing?: boolean; host?: boolean }) {
  const [selected, select] = useState<string | null>(p.missing ? null : service);
  const [level, setLevel] = useState<ThinkingLevel>("medium");
  return (
    <StartCard
      service={selected}
      onChangeService={() => {
        select(selected === service ? "Gemini Live" : service);
        setLevel("medium");
      }}
      thinking={
        selected === service
          ? { level, defaultLevel: "medium", source: p.host ? "host" : "saved" }
          : undefined
      }
      onChangeThinking={setLevel}
      personas={[
        { id: "standard", name: "Standard" },
        { id: "penelope", name: "Penelope", voice: "voice Kore" },
        { id: "eumaeus", name: "Eumaeus", voice: "voice Puck" },
      ]}
      selectedPersona="standard"
      notice={selected ? undefined : { kind: "block", text: "Your saved service isn’t available." }}
      onCancel={() => {}}
      shared={["Audio and this chat’s text go to the selected service."]}
    />
  );
}

async function targets(root: HTMLElement) {
  await voiceA11y(root);
  for (const label of root.querySelectorAll("label")) {
    await expect(label.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
  }
}

export const Collapsed = meta.story({
  render: () => <Start />,
  play: async ({ canvasElement, canvas }) => {
    await targets(canvasElement);
    await expect(
      canvas.getByRole("button", { name: "Start" }).getBoundingClientRect().bottom,
    ).toBeLessThan(640);
  },
});
export const Expanded = meta.story({
  render: () => <Start />,
  play: async ({ canvasElement, canvas }) => {
    await userEvent.click(canvas.getByRole("button", { name: /Change thinking/ }));
    await targets(canvasElement);
    await expect(
      canvas.getByRole("radiogroup", { name: "Thinking for this conversation" }),
    ).toBeVisible();
    await expect(canvas.getByRole("radio", { name: /Medium/ })).toHaveFocus();
  },
});
export const Override = meta.story({
  render: () => <Start />,
  play: async ({ canvas, canvasElement }) => {
    const change = canvas.getByRole("button", { name: /Change thinking/ });
    await userEvent.click(change);
    await userEvent.keyboard("{ArrowDown}");
    await expect(canvas.getByRole("radio", { name: /High/ })).toBeChecked();
    await userEvent.keyboard("{Escape}");
    await expect(change).toHaveFocus();
    await expect(canvas.getByText("High · this conversation")).toBeVisible();
    await expect(canvas.getByRole("status")).toHaveTextContent(/saved default stays Medium/);
    await userEvent.click(change);
    await userEvent.click(canvas.getByRole("button", { name: "Done" }));
    await expect(change).toHaveFocus();
    await targets(canvasElement);
  },
});
export const Unavailable = meta.story({
  render: () => <Start missing host />,
  play: async ({ canvas }) => {
    await expect(canvas.queryByRole("button", { name: /Change thinking/ })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: /Choose a service/ }));
    await expect(canvas.getByText("Medium (host default)")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /Change thinking/ }));
    await userEvent.click(canvas.getByRole("radio", { name: /Low/ }));
    await userEvent.click(canvas.getByRole("button", { name: "Done" }));
    await userEvent.click(canvas.getByRole("button", { name: /Change service/ }));
    await expect(canvas.queryByRole("button", { name: /Change thinking/ })).toBeNull();
    await userEvent.click(canvas.getByRole("button", { name: /Change service/ }));
    await expect(canvas.getByText("Medium (host default)")).toBeVisible();
  },
});

function Settings() {
  const [saved, choose] = useState<ThinkingLevel>("low");
  return (
    <>
      <LiveServiceSettings
        services={[
          { id: "ordinary", name: "Gemini Live" },
          { id: "thinking", name: service },
        ]}
        checked="ordinary"
        saved="ordinary"
      />
      <ThinkingLevelSettings checked={saved} saved={saved} inUse="high" onChoose={choose} />
    </>
  );
}
export const SettingsPane = meta.story({
  render: () => <Settings />,
  play: async ({ canvasElement, canvas }) => {
    const low = canvas.getByRole("radio", { name: /Low/ });
    low.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect(canvas.getByRole("radio", { name: /Medium/ })).toBeChecked();
    await expect(canvas.getByText("in use now")).toBeVisible();
    await targets(canvasElement);
  },
});
function States() {
  return (
    <>
      <ThinkingLevelSettings checked="medium" />
      <ThinkingLevelSettings checked="high" saved="low" status={{ kind: "saving" }} />
      <ThinkingLevelSettings checked="low" saved="low" status={{ kind: "stale" }} />
      <ThinkingLevelSettings
        checked="high"
        saved="high"
        status={{ kind: "failed", text: "Couldn’t save the thinking level." }}
        onRetry={() => {}}
      />
      <ThinkingLevelSettings checked="medium" readOnly />
      <ThinkingLevelSettings checked="medium" loading />
      <ThinkingLevelSettings checked="medium" loadError onReload={() => {}} />
      <ThinkingLevelSettings checked="high" saved="high" unavailable />
    </>
  );
}
export const SaveStates = meta.story({
  render: () => <States />,
  play: async ({ canvas, canvasElement }) => {
    await targets(canvasElement);
    await expect(canvas.getAllByRole("button", { name: "Try again" })).toHaveLength(2);
    await expect(canvas.getByText("Not on this host now.")).toBeVisible();
    await expect(canvas.getByText("Only the owner can change this.")).toBeVisible();
  },
});
export const Desktop = meta.story({
  parameters: wide,
  render: () => (
    <>
      <Start />
      <Settings />
      <States />
    </>
  ),
  play: async ({ canvasElement }) => targets(canvasElement),
});
