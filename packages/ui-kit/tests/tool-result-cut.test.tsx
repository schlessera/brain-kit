/**
 * `ToolResultCut` (#4652) as markup: the words for each kind of cut, the
 * note's role and name, and that it is static and takes no tab stop. What
 * only a browser can answer (the 320px layout, both themes, focus walking past
 * it, the a11y gate) is the stories' in
 * `stories/conversation/ToolResultCut.stories.tsx`.
 */
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { ToolResultCut } from "../src/conversation/ToolResultCut.js";
import { ToolResultCut as Exported } from "../src/index.js";

function draw(element: ReactElement): Document {
  const { document } = new Window();
  document.body.innerHTML = renderToStaticMarkup(element);
  return document as unknown as Document;
}

const note = (doc: Document) => doc.querySelector<HTMLElement>("[role='note']")!;

describe("a result the history withheld", () => {
  test("says it is too large to show here, why it is missing, and where it still is", () => {
    const doc = draw(<ToolResultCut source="GitHub" />);
    expect(note(doc).textContent, "KIT_CUT_WITHHELD_WORDS").toBe(
      "This GitHub result is too large to show here: reloading the chat left it out. Brain received all of it when the tool ran.",
    );
    expect(note(doc).getAttribute("aria-label"), "KIT_CUT_NAME").toBe(
      "GitHub result too large to show here",
    );
    expect(note(doc).getAttribute("data-tool-result-cut")).toBe("none");
  });

  test("without a source it names the result alone", () => {
    const doc = draw(<ToolResultCut />);
    expect(note(doc).textContent).toStartWith("This result is too large to show here:");
    expect(note(doc).getAttribute("aria-label")).toBe("Result too large to show here");
  });

  test("promises no place to open it: no link, no button, no tab stop, no live region", () => {
    for (const element of [
      <ToolResultCut key="g" source="Gmail" />,
      <ToolResultCut key="s" kept="start" />,
    ]) {
      const doc = draw(element);
      expect(
        doc.querySelectorAll("a, button, input, select, textarea, [tabindex]"),
        "KIT_CUT_NO_TAB_STOP",
      ).toHaveLength(0);
      expect(doc.querySelector("[role='status'], [aria-live]"), "KIT_CUT_NOT_LIVE").toBeNull();
      expect(
        note(doc).querySelector("svg")?.closest("[aria-hidden='true']"),
        "the glyph is decoration",
      ).not.toBeNull();
    }
  });
});

describe("a plain-text result the history cut", () => {
  test("points at its start above, and says the rest was cut", () => {
    const doc = draw(<ToolResultCut kept="start" />);
    expect(note(doc).textContent, "KIT_CUT_START_WORDS").toBe(
      "This result is too large to show here in full: reloading the chat kept only its start, shown above. Brain received all of it when the tool ran.",
    );
    expect(note(doc).getAttribute("data-tool-result-cut")).toBe("start");
  });
});

test("the package exports the component", () => {
  expect(Exported).toBe(ToolResultCut);
});
