# Native actionable controls (D55 companion)

**Date:** 2026-10-24 (rulings on #2586 and #2762; completed in #2764)
**Status:** Decided
**Companion to:** [D55 in design-kit/components-and-interactions.md](design-kit/components-and-interactions.md)

## D55 addendum

> **D55 addendum: actionable rows, cards and Composer controls are native.**
> Every actionable control in the kit renders `<button type="button">`;
> `div`/`span role="button"` is not used. Leaf controls are buttons. A card
> that holds its own actions (`Surface`, `ActionCard`) uses a stretched title
> button. A card whose whole face is one action and holds only phrasing
> content (`LinkPreviewCard`, `SearchResultCard`, unlabelled actionable
> `Surface`) is a button. A button never contains interactive content, and
> development diagnostics enforce it. Disabled actionable controls stay
> focusable, announced (`aria-disabled`), and inert on activation.

The `row` and `surface` raw-button reasons in D55 are dropped for new controls:
actionable rows and surfaces are native controls rather than justified raw
buttons.

## Scope boundary: approved five groups vs surviving exceptions

This companion covers the five approved `#2586` groups (`#2759`, `#2760`,
`#2761`, `#2762`, `#2764`) listed below. Controls outside `#2586` remain
tracked separately:

- **Migrated separately:** kit `Button` ([native-button.md](native-button.md),
  `#1474`).
- **Out-of-scope kit patterns:** `Disclosure` (`#2584`), `ItemCard` (D57), and
  `FeedbackRow` removal (`#4700`).
- **Surviving post-ruling kit row (`#6894`):** `ApprovalRow` in
  `packages/ui-kit/src/google/GoogleApprovalList.tsx` still handles activation
  on a `div` with `role="button"`; its migration is tracked in `#6894` rather
  than `#2586`.
- **Surviving `row` / `surface` raw-button markers and lint codes (`#6895`):**
  existing `raw-button: row` and `raw-button: surface` annotations in
  `packages/ui-react/src` and the accepted `row`/`surface` codes in the lint
  gate (`scanSource`, `scripts/checks/check-raw-buttons.ts`) remain until
  `#6895` retires them.

## Context

D55 established native `<button type="button">` for `IconButton` and
`TextButton` while retaining `role="button"` on custom kit primitives, rows
and surfaces. Maintainer review of #2586 ruled that actionable rows, cards,
Composer controls and the zoomable image must also render native
`<button type="button">` elements without own `tabIndex` (unless roving) and
without hand-written `Enter`/`Space` handlers.

The 2026-10-24 attribution correction on #2586 clarified the disabled rule:
disabled actionable controls share #1474's focusable and `aria-disabled`
announcement behaviour, but intentionally **ignore activation** ("inert on
activation") rather than forwarding taps to `onClick`, because these controls
display their disabled reason inline (`why` / `blockedWhy`).

## Decision across the five groups

1. **Composer (#2759):** `Composer` (`packages/ui-kit/src/chrome/Composer.tsx`)
   renders all six controls (stop disc, send disc, voice hold-to-talk mic,
   provider chip, attach/mic icon button, and attachment/recall remove) as
   native `<button type="button">`. Unavailable send/mic controls stay
   focusable, announce `aria-disabled` with `aria-describedby`, and ignore
   activation.
2. **Retained conversation controls (#2760):** `SuggestionChips`
   (`packages/ui-kit/src/conversation/SuggestionChips.tsx`), `StreamingAnswer`
   (`packages/ui-kit/src/conversation/StreamingAnswer.tsx`), `RelatedFiles`
   (`packages/ui-kit/src/conversation/RelatedFiles.tsx`), `InlineToast`
   (`packages/ui-kit/src/conversation/InlineToast.tsx`), and `AttachmentRow`
   (`packages/ui-kit/src/conversation/AttachmentRow.tsx`) render native
   `<button type="button">` controls with phrasing descendants. Disabled
   suggestion chips remain focusable, announce `aria-disabled`, and ignore
   activation. `FeedbackRow` is excluded (#4700 owns its removal).
3. **Rows and Placeholder (#2761):** `ListRow`
   (`packages/ui-kit/src/rows/ListRow.tsx`, standard row and pill),
   `QueueItemRow` (`packages/ui-kit/src/rows/QueueItemRow.tsx`), and
   `Placeholder` (`packages/ui-kit/src/states/Placeholder.tsx`) render native
   `<button type="button">` controls, preserving roving `tabStop` on `ListRow`.
   Decorative trailing `Toggle` and `actionLabel` inside an actionable `ListRow`
   render presentation-only without nested interactive controls, and
   `useListRowTrailingDiagnostic`
   (`packages/ui-kit/src/internal/native-button-dev.ts`) warns in development if
   interactive trailing content is passed.
4. **Cards (#2762):**
   - **Stretched title button:** labelled actionable `Surface`
     (`packages/ui-kit/src/primitives/Surface.tsx`) and actionable `ActionCard`
     (`packages/ui-kit/src/decisions/ActionCard.tsx`) keep an inert `<div>`
     card shell and render their title as `<button type="button">` with a
     `::after` overlay spanning the card (`.bk-stretched-card` /
     `.bk-stretched-trigger`, `packages/ui-kit/src/components.css`). Inner
     interactive controls and scrollable/selectable `<pre>` blocks sit at
     `position: relative; z-index: 2` above the overlay.
   - **Whole-button cards:** `LinkPreviewCard`
     (`packages/ui-kit/src/blocks/LinkPreviewCard.tsx`, non-URL preview mode),
     `SearchResultCard` (`packages/ui-kit/src/evidence/SearchResultCard.tsx`),
     and unlabelled actionable `Surface` render `<button type="button">` as
     their root with phrasing descendants only.
   - **Unlabelled actionable `Surface` (Option A, #2762 ruling):** `SurfaceProps`
     is unchanged; accessible name comes from text content; `children` must be
     phrasing content; toggling `onClick` swaps the root between `<div>` and
     `<button>`, remounting child React state. `useWholeButtonDiagnostic`
     (`packages/ui-kit/src/internal/native-button-dev.ts`) warns in development
     on interactive/flow descendants or an empty accessible name; production
     neither throws nor filters. Narrowing unlabelled actionable `Surface`
     children is a breaking documented-semantics change shipped in a pre-1.0
     minor ([package API](../integration-contract/package-api.md#unlabelled-actionable-surface-phrasing-only-content)).
5. **Zoomable image (#2764):** `ZoomableImage`
   (`packages/ui-react/src/components/images/zoomable-image.tsx`) wraps its
   `<img>` in a native `<button type="button">` and removes `role`, `tabIndex`,
   and keydown handlers from the `<img>`, keeping the hover expand `IconButton`
   as a sibling outside the image button. Activation on the image button and
   expand button contains bubbling and default anchor navigation so zooming an
   image nested inside a live Markdown link (`FileLink`, `DirLink`, or
   `ProseLink`) does not simultaneously activate the enclosing link, while
   expired scratch links (`ExpiredFileLink`,
   `packages/ui-react/src/components/chat/brain-markdown-links.tsx`) continue
   to render a plain `<img>`.

## Alternatives rejected

- **Adding a required label prop to actionable `Surface`:** widens
  `SurfaceProps` for a case with a valid phrasing button representation.
- **Throwing or filtering flow children in production:** risks crashing live
  screens when development warnings surface misuse during authoring and tests.
- **Keeping `div`/`span role="button"` or `img role="button"`:** duplicates
  native keyboard semantics, invites double activation, and violates the #2586
  ruling.
