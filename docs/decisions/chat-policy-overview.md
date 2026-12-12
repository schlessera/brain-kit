# Decision — the chat policy panel's overview anatomy

**2026-12-12, the maintainer's approved design for
[epic #5914](https://github.com/schlessera/brain-kit/issues/5914), built in the
kit by [#5978](https://github.com/schlessera/brain-kit/issues/5978).**
Supersedes the panel anatomy P1–P6 of
[D59, "The panel"](design-kit/components-and-interactions.md#2026-11-29--d59-the-chat-policy-disc-and-panel-5092).
The rest of D59 still binds: the disc (D1–D6), its states S1–S6 and the D22
label rule, the shell (a bottom sheet below 480px, a popover from 480px,
Escape and an outside press close it, focus returns to the disc), "Show in
chat" and the geometry.

## The problem

The panel P1–P6 drew prose in slots. In the reported case 30 of 34 inputs
could never be accepted, so the chat could never return to normal, yet the
panel did not say so and "Start a new chat" sat at the bottom. The same three
sentences repeated for every occurrence of one host, the restriction effects
were three long sentences, and the limits eight paragraphs of numbers.

## Decision

The overview is, top to bottom:

1. **State band.** It names the state and offers **at most one** action.
   Solid amber for review and restricted, an amber tint while recording, grey
   for unknown, teal for normal; each state keeps its own glyph and its words.
   The action is "Review" when every input can be cleared, "New chat" only
   when something in the chat can never be cleared, and "Refresh" only when a
   fresh read can help (unknown, unavailable). Recording, reading,
   disconnected and normal offer none. A structural reason nothing accepted
   can lift (recording failed, a coverage gap, capacity) is a red line under
   the band. The close control sits in the band. Unknown never takes the
   normal band's tone or words.
2. **Restriction tooltip.** "What's limited?" in the band opens the
   restriction effects as short lines, plus the lines that apply (a voice
   turn, Gmail allowances, Strict), and "Exact rules ›" for the long-form
   text. It opens on hover, on focus and on tap; Escape closes it and leaves
   the panel open. It replaces P2, the permanent "While restricted" section.
3. **Count filters.** A total, which is a label, and up to four single-select
   filters in equal cells: to review, blocked, cleared, rules. They are a
   toolbar of `aria-pressed` buttons with a quiet resting outline; the active
   one is filled. A zero count is hidden, except the active filter's, which
   stays at 0 so the list does not jump. A line under the list names the
   active filter and offers "Show all".
4. **Host list.** One row per host with a glyph, a mono label and a meta line
   in words ("26 times · last 08:31"). A row opens its detail view, or carries
   one trailing action on a receipt: Undo on a saved rule, Check on one not
   confirmed. An input that is not a network input is one row labelled by its
   source (the epic's ruling 4). Long lists show "Show 20 more hosts (N
   left)". Rows opened from a step mark are highlighted. Offline, the last
   read is dimmed and read-only. These replace P3's per-input rows and P4's
   collapsed accepted line.
5. **Spend.** Turn, chat and today (UTC), each a figure with a thin bar and its
   warn and stop marks: gold past warn and red at stop, with the words
   ("warned at $2k", "stopped at $200"). Unknown spend is "—" and "not
   reported", never $0. The figures come from the latest turn budget receipt,
   so the summary carries its "as of" time and a note on what the receipt
   does not meter (the epic's Q4). The header link "Governed · Limits ›"
   opens the chat's profile and limits as an inner view (Q6), replacing P5's
   place in the panel body.

"New chat" moves from P6's footer into the band.

Every glyph and colour comes with a word, in the drawn text or the accessible
name. Count cells, host rows, Undo, Check and the tooltip trigger reach 44px
under a coarse pointer. The recording glyph is static under reduced motion.

## What the kit draws, and what it does not

The kit draws each part from plain values and reports intent through
callbacks (`PolicyBand`, `PolicyLimitsTip`, `PolicyFilters`, `PolicyHostRow`,
`PolicyHostList` and `PolicySpend`, all in
`packages/ui-kit/src/chrome/ChatPolicyOverview.tsx`). The band's action words
follow from the state (`policyBandAction`), so a consumer cannot draw a second
action or one where the state has none. `ChatPolicyPanel` draws the band in
place of its header when given `band`, then `filters`, `list` and `spend`;
every slot it took before still draws as it did.

Grouping, sorting, filtering, paging and every store, hook and host call
belong to the consumer (#5983). The host detail view, the rule screen and the
navigation between views are the second kit issue
([#5982](https://github.com/schlessera/brain-kit/issues/5982)).

## What this does not change

- The per-host "Accept N" and its record are
  [#5979](https://github.com/schlessera/brain-kit/issues/5979)'s, under the
  epic's Q1 ruling. Nothing here offers an accept.
- No `ChatPolicyPanelProps` slot is removed or renamed.

## Rejected

- **"Keep going here" as an action.** It does nothing; closing the panel is
  the same.
- **Tabs** for review, history and limits.
- **A permanent "While restricted" section.** It is the tooltip.
