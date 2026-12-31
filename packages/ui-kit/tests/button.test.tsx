/**
 * Native `<button>` contract for `Button` (#1474):
 * - native `<button>` root with default `type="button"`, explicit `submit`/`reset`
 * - forwarded `ref` and preserved `buttonRef` both typed as `HTMLButtonElement`
 * - supported ARIA, `data-*` and form attribute forwarding with guard precedence
 * - real inert `disabled` vs focusable explanatory `ariaDisabled`, `disabled` wins
 * - actionable-only boundary rejection for dynamic handlerless usage
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, Component, createElement, createRef, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { Button, type ButtonProps } from "../src/primitives/Button.js";

const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let root: Root | undefined;
let host: HTMLDivElement;

beforeAll(() => {
  win = new Window();
  for (const [key, value] of Object.entries({
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  win.document.body.innerHTML = "";
});

afterAll(() => {
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function render(node: ReactNode) {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  act(() => root!.render(node));
}

class ErrorCatcher extends Component<
  { onError: (error: Error) => void; children: ReactNode },
  { caught: boolean }
> {
  state = { caught: false };
  static getDerivedStateFromError() {
    return { caught: true };
  }
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  render() {
    return this.state.caught ? null : this.props.children;
  }
}

function captureBoundaryError(node: ReactNode): Error | null {
  if (root) {
    act(() => root!.unmount());
    root = undefined;
  }
  win.document.body.innerHTML = "";
  let caught: Error | null = null;
  const origError = console.error;
  console.error = () => {};
  try {
    render(<ErrorCatcher onError={(err) => (caught = err)}>{node}</ErrorCatcher>);
  } finally {
    console.error = origError;
  }
  return caught;
}

describe("Button native semantics (#1474)", () => {
  test("renders a native button with default type=button and no redundant role", () => {
    let clicks = 0;
    render(<Button label="Hoist sail" onClick={() => clicks++} />);
    const button = host.querySelector("button");
    expect(button, "NATIVE_BUTTON_ELEMENT").not.toBeNull();
    expect(button!.tagName).toBe("BUTTON");
    expect(button!.getAttribute("type")).toBe("button");
    expect(button!.getAttribute("role")).toBeNull();
    expect(button!.hasAttribute("data-bk-button")).toBe(true);
    expect(button!.className).toBe("bk-control");

    act(() => button!.click());
    expect(clicks).toBe(1);
  });

  test("forwards ref and preserves buttonRef as the same HTMLButtonElement", () => {
    const fwdRef = createRef<HTMLButtonElement>();
    const legacyRef = createRef<HTMLButtonElement>();
    render(<Button ref={fwdRef} buttonRef={legacyRef} label="Compare drafts" onClick={() => {}} />);
    const button = host.querySelector("button");
    expect(button).not.toBeNull();
    expect(fwdRef.current, "FORWARDED_REF_IS_BUTTON").toBe(button);
    expect(legacyRef.current, "BUTTON_REF_IS_BUTTON").toBe(button);
    expect(fwdRef.current instanceof win.HTMLButtonElement).toBe(true);

    act(() => root!.unmount());
    root = undefined;
    expect(fwdRef.current).toBeNull();
    expect(legacyRef.current).toBeNull();
  });

  test("forwards supported ARIA, data-* and form attributes without allowing guard override", () => {
    render(
      <Button
        label="Details"
        type="submit"
        id="sail-submit"
        title="Launch the raft"
        form="voyage-form"
        name="route"
        value="ithaca"
        formNoValidate
        aria-expanded={true}
        aria-haspopup="dialog"
        aria-controls="voyage-panel"
        aria-pressed={false}
        aria-label="Fallback label"
        ariaLabel="Primary kit label"
        aria-describedby="fallback-desc"
        ariaDescribedBy="primary-desc"
        data-action="launch"
        data-bk-button="hijacked"
      />,
    );
    const button = host.querySelector("button")!;
    expect(button).not.toBeNull();
    expect(button.getAttribute("type")).toBe("submit");
    expect(button.getAttribute("id")).toBe("sail-submit");
    expect(button.getAttribute("title")).toBe("Launch the raft");
    expect(button.getAttribute("form")).toBe("voyage-form");
    expect(button.getAttribute("name")).toBe("route");
    expect(button.getAttribute("value")).toBe("ithaca");
    expect(button.hasAttribute("formnovalidate")).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    expect(button.getAttribute("aria-controls")).toBe("voyage-panel");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.getAttribute("aria-label"), "KIT_ARIA_LABEL_PRECEDENCE").toBe(
      "Primary kit label",
    );
    expect(button.getAttribute("aria-describedby"), "KIT_ARIA_DESCRIBEDBY_PRECEDENCE").toBe(
      "primary-desc",
    );
    expect(button.getAttribute("data-action")).toBe("launch");
    expect(button.getAttribute("data-bk-button"), "DATA_BK_BUTTON_OWNED").toBe("");
  });

  test("falls back to standard aria-label and aria-describedby when kit aliases are omitted", () => {
    render(
      <Button
        label="Details"
        onClick={() => {}}
        aria-label="Native aria label"
        aria-describedby="native-desc"
      />,
    );
    const button = host.querySelector("button")!;
    expect(button.getAttribute("aria-label")).toBe("Native aria label");
    expect(button.getAttribute("aria-describedby")).toBe("native-desc");
  });

  test("disabled is natively inert, ariaDisabled stays tappable, and disabled wins when both are set", () => {
    let disabledClicks = 0;
    let ariaClicks = 0;
    let bothClicks = 0;
    render(
      <div>
        <Button
          label="Inert"
          disabled
          tabIndex={0}
          onClick={() => disabledClicks++}
          data-case="disabled"
        />
        <Button
          label="Explain"
          ariaDisabled
          onClick={() => ariaClicks++}
          data-case="aria-disabled"
        />
        <Button label="Both" disabled ariaDisabled onClick={() => bothClicks++} data-case="both" />
      </div>,
    );

    const inert = host.querySelector<HTMLButtonElement>('button[data-case="disabled"]')!;
    expect(inert.disabled, "NATIVE_DISABLED_SET").toBe(true);
    expect(inert.getAttribute("aria-disabled"), "NO_REDUNDANT_ARIA_DISABLED").toBeNull();
    expect(inert.getAttribute("tabindex"), "DISABLED_IGNORES_TABINDEX").toBeNull();
    act(() => inert.click());
    expect(disabledClicks).toBe(0);

    const explain = host.querySelector<HTMLButtonElement>('button[data-case="aria-disabled"]')!;
    expect(explain.disabled, "ARIA_DISABLED_NOT_NATIVE_DISABLED").toBe(false);
    expect(explain.getAttribute("aria-disabled")).toBe("true");
    act(() => explain.click());
    expect(ariaClicks).toBe(1);

    const both = host.querySelector<HTMLButtonElement>('button[data-case="both"]')!;
    expect(both.disabled, "DISABLED_WINS_OVER_ARIA_DISABLED").toBe(true);
    expect(both.getAttribute("aria-disabled")).toBeNull();
    act(() => both.click());
    expect(bothClicks).toBe(0);
  });

  test("rejects dynamic handlerless usage and invalid types at the component boundary", () => {
    const missingAction = captureBoundaryError(
      createElement(Button, { label: "Decorative" } as unknown as ButtonProps),
    );
    expect(missingAction, "HANDLERLESS_REJECTED").not.toBeNull();
    expect(missingAction!.message).toContain("onClick");
    expect(missingAction!.message).toContain("submit");
    expect(host.querySelector("button, [role='button'], [data-bk-button]")).toBeNull();

    const explicitButtonNoHandler = captureBoundaryError(
      createElement(Button, { label: "Dead", type: "button" } as unknown as ButtonProps),
    );
    expect(explicitButtonNoHandler, "TYPE_BUTTON_NO_HANDLER_REJECTED").not.toBeNull();

    const disabledNoHandler = captureBoundaryError(
      createElement(Button, { label: "Disabled", disabled: true } as unknown as ButtonProps),
    );
    expect(disabledNoHandler, "DISABLED_NO_HANDLER_REJECTED").not.toBeNull();

    const invalidType = captureBoundaryError(
      createElement(Button, {
        label: "Bad type",
        type: "link",
        onClick: () => {},
      } as unknown as ButtonProps),
    );
    expect(invalidType, "INVALID_TYPE_REJECTED").not.toBeNull();
    expect(invalidType!.message).toContain("type");
  });

  test("accepts explicit submit and reset form actions without onClick", () => {
    render(
      <form>
        <Button label="Submit" type="submit" />
        <Button label="Reset" type="reset" />
      </form>,
    );
    const buttons = host.querySelectorAll("button");
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.getAttribute("type")).toBe("submit");
    expect(buttons[1]!.getAttribute("type")).toBe("reset");
  });
});
