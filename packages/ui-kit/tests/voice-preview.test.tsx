import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { VoicePreviewButton } from "../src/voice/VoicePreview.js";

const service = {
  id: "gemini-live",
  name: "Gemini Live",
  voices: [{ id: "Kore" }],
  defaultVoice: "Kore",
  personaInstructionBytes: 6000,
};
function draft(phrase: string, voice = "Kore", instructionBytes = 6000) {
  return renderToStaticMarkup(
    <VoicePreviewButton
      name="Penelope"
      disclosureId="disclosure"
      service={service}
      voice={voice}
      instructionBytes={instructionBytes}
      draft={{ phrase, defaultPhrase: "Ithaca", onChange: () => {} }}
      onPreview={() => {}}
      onStop={() => {}}
    />,
  );
}

test("trimmed 500 UTF-8 bytes fit, one more disables draft playback", () => {
  const exact = "é".repeat(250);
  expect(draft(" " + exact + " ")).not.toContain("disabled");
  expect(draft(exact + "a")).toContain("disabled");
  expect(draft(" ")).toContain("Using the default phrase");
});
test("stale voices and provider-specific instruction limits prevent preview", () => {
  expect(draft("Ithaca", "Aoede-old")).toContain("isn’t offered");
  expect(draft("Ithaca", "Kore", 6001)).toContain("6001 / 6000 bytes");
  expect(draft("Ithaca", "Kore", 6001)).toContain("disabled");
});
