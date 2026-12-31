import type { RefObject } from "react";
import type { ButtonProps } from "../src/primitives/Button.js";

const buttonRef: RefObject<HTMLButtonElement | null> = { current: null };
const divRef: RefObject<HTMLDivElement | null> = { current: null };

// @ts-expect-error Actionable Button requires onClick or an explicit submit/reset form action.
const decorative: ButtonProps = { label: "Approved by Athena" };

// @ts-expect-error Explicit type="button" still requires onClick.
const typeButtonMissingClick: ButtonProps = { label: "Hoist sail", type: "button" };

// @ts-expect-error Disabled Button without an action is rejected.
const disabledMissingClick: ButtonProps = { label: "Sail for Ithaca", disabled: true };

// @ts-expect-error buttonRef is typed as HTMLButtonElement, not HTMLDivElement.
const wrongRef: ButtonProps = { label: "Compare drafts", onClick: () => {}, buttonRef: divRef };

const clickAction: ButtonProps = {
  label: "Compare drafts",
  onClick: () => {},
  buttonRef,
  "aria-expanded": true,
  "aria-controls": "draft-panel",
  "data-action": "compare",
};

const submitAction: ButtonProps = {
  label: "Save",
  type: "submit",
  form: "voyage-form",
  name: "intent",
  value: "save",
  "data-submit": "",
};

const resetAction: ButtonProps = {
  label: "Reset",
  type: "reset",
  form: "voyage-form",
};

void [
  decorative,
  typeButtonMissingClick,
  disabledMissingClick,
  wrongRef,
  clickAction,
  submitAction,
  resetAction,
];
