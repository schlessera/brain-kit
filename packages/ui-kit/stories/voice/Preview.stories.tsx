import preview from "#.storybook/preview";
import { useId, useState } from "react";
import { expect, userEvent } from "storybook/test";
import {
  VoicePreviewButton,
  VoicePreviewPanel,
  type VoicePreviewState,
} from "../../src/voice/VoicePreview.js";
import { stage, wide } from "../_stage.js";
import { voiceA11y } from "./_checks.js";

const meta = preview.meta({
  title: "Voice/Persona preview",
  decorators: [stage],
  parameters: { stageWidth: 320 },
});
const generic = "The quick brown fox jumps over the lazy dog. One, two, three. Testing, testing.";
const services = [
  {
    id: "gemini-live",
    name: "Gemini Live",
    voices: [{ id: "Kore" }, { id: "Puck" }],
    defaultVoice: "Puck",
    personaInstructionBytes: 6000,
  },
  {
    id: "gpt-live",
    name: "GPT-Live",
    voices: [{ id: "marin" }],
    defaultVoice: "marin",
    personaInstructionBytes: 2000,
  },
];

function Preview(p: {
  saved?: string | null;
  count?: number;
  phrase?: string;
  state?: VoicePreviewState;
  stale?: boolean;
  running?: boolean;
  bytes?: number;
}) {
  const disclosureId = useId();
  const options = services.slice(0, p.count);
  const [selected, choose] = useState(p.saved === undefined ? "gemini-live" : p.saved);
  const [phrase, change] = useState(p.phrase ?? generic);
  const [playing, setPlaying] = useState<{ name: string; state: VoicePreviewState }>({
    name: "Penelope",
    state: p.state ?? { kind: "idle" },
  });
  const service = options.find((s) => s.id === selected) ?? null;
  const props = (name: string) => ({
    name,
    service,
    disclosureId,
    instructionBytes: p.bytes ?? 64,
    unavailable: p.running ? "End the live conversation to preview." : undefined,
    state: playing.name === name ? playing.state : undefined,
    onPreview: () => setPlaying({ name, state: { kind: "loading" } }),
    onStop: () => setPlaying({ name, state: { kind: "stopped" } }),
  });
  const button = (
    <VoicePreviewButton
      {...props("Penelope")}
      voice={p.stale ? "Aoede-old" : selected === "gemini-live" ? "Kore" : undefined}
      draft={
        p.phrase === undefined ? undefined : { phrase, defaultPhrase: generic, onChange: change }
      }
    />
  );
  return (
    <div className="bk-live-service-stack" style={{ width: "100%" }}>
      <VoicePreviewPanel
        disclosureId={disclosureId}
        services={options}
        selected={selected}
        onChoose={choose}
      />
      {p.phrase !== undefined ? (
        button
      ) : (
        <>
          <div className="bk-live-service-row">
            <strong>Standard · built in · generic phrase</strong>
            <VoicePreviewButton {...props("Standard")} instructionBytes={0} />
          </div>
          <div className="bk-live-service-row">
            <strong>Penelope</strong>
            {button}
          </div>
        </>
      )}
    </div>
  );
}

export const List = meta.story({
  render: () => <Preview />,
  play: async ({ canvas, canvasElement }) => {
    await voiceA11y(canvasElement);
    await expect(canvas.queryByRole("textbox")).toBeNull();
    const button = canvas.getByRole("button", { name: /Preview Penelope/ });
    await expect(button).toHaveAccessibleDescription(/Billed by Gemini Live.*Voice Kore/);
    button.focus();
    await userEvent.keyboard("{Enter}");
    await expect(canvas.getByText("Preparing preview…")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: /Preview Standard/ }));
    await expect(button).toHaveAccessibleName(/Preview Penelope/);
    await userEvent.click(canvas.getByRole("button", { name: "Stop preview" }));
    await expect(canvas.getByText("Preview stopped")).toBeVisible();
  },
});
export const Draft = meta.story({
  render: () => <Preview phrase={"é".repeat(250)} />,
  play: async ({ canvas, canvasElement }) => {
    await voiceA11y(canvasElement);
    const phrase = canvas.getByRole("textbox", { name: "Preview phrase" });
    const preview = canvas.getByRole("button", { name: "Preview draft" });
    await expect(preview).toBeEnabled();
    await userEvent.type(phrase, "a ");
    await expect(canvas.getByText("501 / 500 bytes")).toBeVisible();
    await expect(preview).toBeDisabled();
    await expect(preview).toHaveAccessibleDescription(/Shorten/);
    await userEvent.click(canvas.getByRole("button", { name: "Reset preview phrase" }));
    await expect(phrase).toHaveValue(generic);
    await expect(preview).toBeEnabled();
  },
});
export const MissingDefault = meta.story({
  render: () => <Preview saved={null} count={1} />,
  play: async ({ canvas }) => {
    const button = canvas.getByRole("button", { name: /Preview Standard/ });
    await expect(button).toBeDisabled();
    await userEvent.selectOptions(canvas.getByRole("combobox", { name: "Hear on" }), "gemini-live");
    await expect(button).toBeEnabled();
    await expect(button).toHaveAccessibleDescription(/Default voice \(Puck\)/);
  },
});

function States() {
  return (
    <>
      <Preview phrase={generic} />
      <Preview phrase=" " />
      <Preview phrase={"é".repeat(251)} />
      <Preview saved="unavailable" />
      <Preview count={0} />
      <Preview stale />
      <Preview running />
      <Preview bytes={6001} />
      <Preview state={{ kind: "loading" }} />
      <Preview state={{ kind: "playing", seconds: 3, level: 0.8 }} />
      <Preview state={{ kind: "ended" }} />
      <Preview state={{ kind: "stopped" }} />
      <Preview state={{ kind: "error", text: "Gemini Live refused the key." }} />
      <Preview state={{ kind: "rate-limited", retrySeconds: 24 }} />
      <Preview state={{ kind: "truncated" }} />
    </>
  );
}
export const AllStates = meta.story({
  render: () => <States />,
  play: async ({ canvasElement, canvas }) => {
    await voiceA11y(canvasElement);
    await expect(canvas.getByRole("alert")).toHaveTextContent("refused the key");
    await expect(canvas.getByText(/30-second limit/)).toBeVisible();
    await expect(canvas.getByText(/Try again in 24 s/)).toBeVisible();
  },
});
export const Desktop = meta.story({
  parameters: wide,
  render: () => <States />,
  play: async ({ canvasElement }) => voiceA11y(canvasElement),
});
