import { test, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StartCard } from "../src/voice/StartCard.js";
test("Start discloses a one-conversation thinking override only when given", () => {
  const ordinary = renderToStaticMarkup(<StartCard service="Gemini Live" />);
  expect(ordinary).not.toContain("Thinking");
  const override = renderToStaticMarkup(
    <StartCard
      service="Gemini (thinking)"
      thinking={{ level: "high", defaultLevel: "medium", source: "saved" }}
      onChangeThinking={() => {}}
    />,
  );
  expect(override).toContain("high thinking,");
  expect(override).toContain("High · this conversation");
  expect(override).toContain("Change thinking for this conversation, now High");
});
