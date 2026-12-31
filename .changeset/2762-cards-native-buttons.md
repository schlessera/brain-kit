---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": patch
---

**Breaking (pre-1.0 minor, #2762):** An actionable `Surface` (`onClick` passed) without a `label` now renders a native `<button type="button">` as its root instead of `<div role="button">`. `SurfaceProps` is unchanged, but HTML button semantics restrict unlabelled actionable `Surface` children to phrasing content (no block/flow containers or nested interactive controls), derive its accessible name from its text content, and remount child React state if `onClick` toggles on an unlabelled `Surface`. Callers needing flow or interactive children must pass `label` (stretched title button) or compose an inert `Surface` holding an operable row. Development builds warn on flow or interactive descendants and empty accessible names.

Migrates `Surface` (labelled stretched title button, unlabelled whole button), `ActionCard` (stretched title button), `LinkPreviewCard` (whole button in preview mode), and `SearchResultCard` (whole button) to native `<button type="button">` controls and updates Activity inbox card keyboard focus selectors accordingly.
