---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

**Breaking (#1474):** `Button` in `@schlessera/brain-ui-kit` now renders a native `<button>` (`type="button"` by default) and requires an action on every call, superseding D55's leave-Button-unchanged clause while keeping both dark and light theme visuals unchanged.

Two approved pre-1.0 compatibility breaks ship together:

1. **Native `<button>` element, refs and attributes:** `Button` renders `<button>` instead of `<div role="button">`, forwards `ref` as `HTMLButtonElement`, and narrows `buttonRef` from `Ref<HTMLDivElement>` to `Ref<HTMLButtonElement>` (updating both refs). Explicit `type="submit"` and `type="reset"` participate in native form submission and reset, and supported ARIA, `data-*` (preserving `data-bk-button`), `id`, `title`, `tabIndex`, `autoFocus` and form attributes forward with guard precedence. Inert `disabled` sets HTML `disabled` and omits `aria-disabled`; focusable explanatory `ariaDisabled` sets `aria-disabled="true"` without HTML `disabled`, prevents default form submit/reset, and still invokes `onClick` (`disabled` wins when both are set). Custom Enter/Space `onKeyDown` synthesis is removed so native activation fires once.
   - **Migration:** update `buttonRef` / `ref` types to `HTMLButtonElement`, update DOM/CSS selectors and tests matching `[role="button"]` to match native `<button>`, and check native `disabled` rather than `aria-disabled="true"` on inert disabled `Button`s.
2. **Actionable-only `Button` contract:** `ButtonProps` now requires `onClick` (for default `type="button"`) or explicit `type="submit"` / `type="reset"`, and a runtime component-boundary check throws for invalid dynamic/JavaScript usage instead of silently rendering an inert button or fallback `<div>`. No new public decorative component or element-switching prop is added.
   - **Migration:** supply `onClick` or explicit `type="submit"` / `type="reset"` on interactive controls, or use noninteractive markup for purely decorative button visuals.

`@schlessera/brain-ui-react` updates its `Button` refs and focus/DOM selectors to match native `<button>`.
