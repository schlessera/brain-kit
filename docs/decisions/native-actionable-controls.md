# Native actionable controls (D55 companion)

**Date:** 2026-10-24 (rulings on #2586 and #2762)
**Status:** Decided
**Companion to:** [D55 in design-kit/components-and-interactions.md](design-kit/components-and-interactions.md)

## Context

D55 established native `<button type="button">` for icon and text actions while
retaining `role="button"` on custom kit primitives, rows and surfaces.
Maintainer review of #2586 ruled that actionable rows, cards and Composer
controls must also be native `<button type="button">` elements: no own
`tabIndex` (except roving lists), no manual `Enter`/`Space` handler, no nested
interactive descendants, and disabled actionable controls remain focusable,
announced (`aria-disabled`), and ignore activation.

Migrating `Surface` (`packages/ui-kit/src/primitives/Surface.tsx`) raised an
API-semantics choice for the unlabelled actionable case (`onClick` without
`label`), where no visible title slot exists to carry a stretched title button.

## Decision

1. **Labelled actionable cards use a stretched title button.** `Surface` with
   `label` and `onClick`, and `ActionCard` (`packages/ui-kit/src/decisions/ActionCard.tsx`)
   with `onClick`, keep an inert `<div>` card shell and render their title as a
   native `<button type="button">` whose `::after` pseudo-element spans the
   card box (`.bk-stretched-card` / `.bk-stretched-trigger`,
   `packages/ui-kit/src/components.css`). Inner interactive descendants sit at
   `position: relative; z-index: 2` above the overlay, so links and action
   buttons inside the card stay reachable without nested `<button>` elements.
2. **Whole-button cards render a native `<button type="button">` with phrasing
   content.** `LinkPreviewCard` (`packages/ui-kit/src/blocks/LinkPreviewCard.tsx`,
   non-URL preview mode), `SearchResultCard`
   (`packages/ui-kit/src/evidence/SearchResultCard.tsx`), and unlabelled
   actionable `Surface` render `<button type="button">` as their root with
   phrasing descendants only.
3. **Unlabelled actionable `Surface` keeps its existing prop shape (Option A,
   #2762 ruling).** No new `ariaLabel` or wrapper prop is added to
   `SurfaceProps`. An unlabelled actionable `Surface` derives its accessible
   name from its text content and restricts `children` to phrasing content.
   Callers that need flow or interactive children must pass `label` (stretched
   title button) or compose an inert `Surface` holding an operable row.
   Toggling `onClick` on an unlabelled `Surface` swaps its root between `<div>`
   and `<button>`, which remounts child React state.
4. **Development diagnostics, no production throw.** `useWholeButtonDiagnostic`
   (`packages/ui-kit/src/internal/native-button-dev.ts`) emits a one-time
   development warning when a whole-button card receives interactive or flow
   descendants, or when an unlabelled actionable `Surface` has an empty
   accessible name. Production builds neither throw nor filter children.
5. **Contract classification.** Narrowing unlabelled actionable `Surface`
   children to phrasing content is a breaking documented-semantics change
   shipped in a pre-1.0 minor with the `CONTRACT:` prefix, updated
   [integration contract](../integration-contract/package-api.md#unlabelled-actionable-surface-phrasing-only-content),
   and a minor changeset naming the break.

## Alternatives rejected

- **Requiring a new label prop on actionable `Surface`:** rejected because it
  widens `SurfaceProps` for a narrow case that already has a valid phrasing
  button representation.
- **Throwing or stripping flow children in production:** rejected because an
  unexpected caller passing a `<div>` should not crash a live screen; dev
  diagnostics catch violations during development and testing.
- **Keeping `<div role="button">` on unlabelled `Surface`:** rejected because
  the #2586 ruling eliminates custom `role="button"` card shells across the kit.
