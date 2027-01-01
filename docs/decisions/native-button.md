# Native actionable `Button`

**2026-10-10 ([#1474](https://github.com/schlessera/brain-kit/issues/1474)).**
Supersedes one clause of
[D55](design-kit/components-and-interactions.md#2026-10-09--d55-native-icon-and-text-actions-1379)
(#1379): "`Button` retains its existing API and element." The rest of D55
(`IconButton`, `TextButton`, `DiscButton`, and the `raw-button` marker
vocabulary) stands unchanged.

## Decision

- **`Button` renders a native `<button>` with `type="button"` by default
  (ruling A).** Actionable `Button` (`Button`,
  `packages/ui-kit/src/primitives/Button.tsx`) replaces its `div[role="button"]`
  shell with a real `<button>` element, forwards `ref` as `HTMLButtonElement`,
  and retains `buttonRef?: Ref<HTMLButtonElement>` with both refs updated
  together. Explicit `type="submit"` and `type="reset"` participate in native
  form submission and reset; `Button` never infers `type` from surrounding
  markup.
- **Native keyboard activation replaces custom `onKeyDown`.** Removing the
  synthetic Enter/Space `onKeyDown` handler eliminates double activation and
  relies on the browser's single native button activation.
- **Inert `disabled` and focusable `ariaDisabled` stay distinct.** `disabled`
  sets HTML `disabled`, omits `aria-disabled`, removes the control from tab
  order, blocks pointer and keyboard activation, and keeps `.45` opacity.
  `ariaDisabled` sets `aria-disabled="true"` without HTML `disabled`, keeps
  focus and pointer reach so the caller's handler can explain why the action is
  blocked, and calls `event.preventDefault()` on submit/reset forms so an
  explanatory press never submits or resets the form. When both are set,
  `disabled` wins.
- **Supported HTML attributes forward with guard precedence.** `Button`
  forwards supported ARIA attributes, `data-*` attributes (never allowing
  callers to overwrite `data-bk-button`), `id`, `title`, `tabIndex` (ignored
  when `disabled`), `autoFocus`, and native form attributes (`form`, `name`,
  `value`, `formAction`, `formEncType`, `formMethod`, `formNoValidate`,
  `formTarget`). Kit `ariaLabel` and `ariaDescribedBy` win over raw
  `aria-label` and `aria-describedby`, and callers cannot bypass the disabled
  guard or replace the visual contract.
- **`Button` is actionable-only (ruling C).** Every `Button` must represent a
  real action: either an `onClick` handler (default `type="button"`) or an
  explicit `type="submit"` / `type="reset"`. Public TypeScript types
  (`ButtonProps`, `packages/ui-kit/src/primitives/Button.tsx`) express this as a
  discriminated union, and a runtime boundary check throws a descriptive error
  for invalid dynamic/JavaScript usage instead of silently rendering an inert
  `<button>` or falling back to a `<div>`.
- **Decorative button visuals stay private and noninteractive.** Purely
  decorative instances (including rows that already own the click target, such
  as `ListRow`, `packages/ui-kit/src/rows/ListRow.tsx`, and
  `GoogleApprovalList`, `packages/ui-kit/src/google/GoogleApprovalList.tsx`, or
  composite kit cards whose optional action callbacks are omitted) render
  noninteractive markup with identical pixels, no button role, no focus stop,
  and no activation handler through private internal helpers
  (`DecorativeButtonVisual`,
  `packages/ui-kit/src/internal/button-visual.tsx`; `OptionalActionButton`,
  `packages/ui-kit/src/internal/optional-action-button.tsx`). No new public
  decorative component or element-switching prop is introduced.
- **Exact visuals preserved in both themes.** Native `<button>` UA resets
  (`appearance: none`, `margin: 0`, `text-align: inherit`, `letter-spacing:
  inherit`) live on `[data-bk-button]` (`packages/ui-kit/src/components.css`)
  alongside `:not(:disabled)` hover/active guards so dark and light themes match
  the existing baselines without edits.

## Why

- **Native semantics and form participation.** A `div[role="button"]` omits
  native form association (`type="submit"`, `type="reset"`, `form`, `name`,
  `value`), native `disabled` inertness, and browser keyboard semantics, forcing
  duplicated key handling and fragile `[role="button"]` focus queries.
- **No silent fake controls.** Silently downgrading a handlerless `Button` to
  an inert `<button>` or `<div>` hides wiring mistakes and lets decorative boxes
  drift into pretending to be interactive controls.
- **Tight public surface.** Decorative button visuals appear only inside
  kit-owned composite rows and static demos; exporting a public decorative
  primitive or an `as` / element-switching prop would expand the public API for
  no external consumer need.

## Rejected

- **Keeping `div[role="button"]` indefinitely.** Preserved D55's freeze but
  left native form actions, real inert `disabled`, and `HTMLButtonElement`
  ref/accessibility semantics broken for every primary kit action.
- **Silent fallback to `<div>` or inert `<button>` when `onClick` is absent.**
  Violates actionable-only semantics and hides missing handlers in dynamic
  callers.
- **Adding a public `ButtonVisual` component or `as` prop.** Unnecessary public
  API surface when private internal helpers cover every kit-owned decorative
  site.
- **Inferring `type="submit"` inside `<form>`.** Unrequested form submission is
  a known footgun; callers opt in explicitly with `type="submit"` or
  `type="reset"`.

## Consequences

- **Two approved pre-1.0 breaking changes** ship together in a minor (`0.47.0`)
  under a `CONTRACT:` commit with updated `api-report/ui-kit.txt` and
  [package-api.md](../integration-contract/package-api.md#ui-kit-native-actionable-button-breaking-0470-1474):
  1. `Button` now renders `<button>` instead of `<div role="button">`,
     `buttonRef` and forwarded `ref` narrow from `HTMLDivElement` to
     `HTMLButtonElement`, inert `disabled` sets HTML `disabled` rather than
     `aria-disabled="true"`, and DOM/CSS selectors targeting `[role="button"]`
     must match native `<button>` elements.
  2. Handlerless `Button` usage without explicit `type="submit"` or
     `type="reset"` is rejected at compile time and at the component boundary;
     decorative visuals must use noninteractive markup.
- Other `div[role="button"]` kit controls (`ListRow`, `Disclosure`, `ActionCard`
  — #2586), password sign-in form migration (#2557), and unrelated work (#6859)
  remain out of scope for this ruling.
