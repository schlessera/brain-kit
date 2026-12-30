/** Prop-to-markup truth table; native actions/theme/axe remain in EmptyState stories. */
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Window } from "happy-dom";
import { EmptyState, type EmptyStateProps } from "../src/conversation/EmptyState.js";
import type { EmptyVariant } from "../src/types.js";

function mount(props: EmptyStateProps) {
  const window = new Window();
  const host = window.document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<EmptyState {...props} />);
  const state = host.firstElementChild!;
  expect(state.querySelector("svg"), "the state glyph is still rendered").not.toBeNull();
  expect(state.querySelector('[role="heading"]'), "the actual state heading exists").not.toBeNull();
  return state;
}

const variants: [EmptyVariant, string][] = [
  ["caught_up", "Nothing is waiting on you"],
  ["no-results", "Nothing in the corpus about that"],
  ["offline", "No reach to the host"],
  ["first-run", "Nothing indexed yet"],
  ["quiet", "Quiet hours"],
];

for (const [variant, title] of variants) {
  test(`${variant}: omitted body and metadata add nothing below the title`, () => {
    const state = mount({ variant });
    expect(state.textContent).toBe(title);
    // The glyph and the title.
    expect(state.children).toHaveLength(2);
  });
  test(`${variant}: explicit body and evidence are retained verbatim`, () => {
    const body = "The omens are read at dawn.";
    const meta = "3 omens indexed · no work queued";
    const state = mount({ variant, body, meta });
    expect(state.children).toHaveLength(4);
    expect(state.children[2]!.textContent).toBe(body);
    expect(state.children[3]!.textContent).toBe(meta);
    expect(state.querySelector('[role="heading"]')!.textContent).toBe(title);
  });
  test(`${variant}: explicit empty body and metadata suppress both lines`, () => {
    const state = mount({ variant, body: "", meta: "" });
    expect(state.textContent).toBe(title);
    expect(state.children).toHaveLength(2);
  });
}
test("without a variant the glyph stands alone and claims no state", () => {
  const state = mount({});
  expect(state.textContent).toBe("");
});
