/**
 * Selector for interactive descendants that own their own Enter/Space and click
 * activation. Shared by keyboard-activatable card/surface containers so an
 * outer `role="button"` container never intercepts activation meant for a
 * nested control (such as a native `<Button>`).
 */
const NESTED_CONTROL_SELECTOR = [
  "button",
  "a[href]",
  "input",
  "select",
  "textarea",
  "label",
  "summary",
  '[role="button"]',
  '[role="link"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="textbox"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="tab"]',
  '[role="treeitem"]',
  '[role="option"]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isElementLike(node: EventTarget | null): node is Element {
  return (
    node !== null &&
    typeof node === "object" &&
    "closest" in node &&
    typeof (node as Element).closest === "function" &&
    "contains" in node &&
    typeof (node as Element).contains === "function"
  );
}

/**
 * True when an event originated inside an interactive descendant of
 * `event.currentTarget` (never `event.currentTarget` itself).
 */
export function fromNestedControl(event: {
  target: EventTarget | null;
  currentTarget: EventTarget | null;
}): boolean {
  const { target, currentTarget } = event;
  if (!isElementLike(target) || !isElementLike(currentTarget)) return false;
  if (target === currentTarget) return false;
  const control = target.closest(NESTED_CONTROL_SELECTOR);
  return control !== null && control !== currentTarget && currentTarget.contains(control);
}
