# Omitted data renders empty in the UI kit

**Decided 2026-10-22 by the maintainer** (option A on
[#2537](https://github.com/schlessera/brain-kit/issues/2537)), with a
[later ruling on `Receipt`](https://github.com/schlessera/brain-kit/issues/4094#issuecomment-6920371150),
implemented in #2537. Supersedes the runtime-fallback half of D26 and D29 in
[the design-kit record](design-kit/components-and-interactions.md). Their rule
for stories and fixtures stands.

## The question

The kit was ported with the design's demo data as runtime fallbacks, so each
component could be compared with its source without any props. A caller that
left a prop out then published that data as its own. A mask result and a file's
frontmatter each showed a grant scope that nobody had given.

## The decision

1. **An omitted data prop draws nothing.** No name, row, count, time or state is
   supplied for it, one prop at a time or with no props at all.
2. **Optional props stay optional.** No prop became required.
3. **There is no placeholder in its place:** no new sentence, illustration or
   demo mode. A component whose data is all absent may be an empty box.
4. **Demo data is passed in**, by stories, fixtures and parity runs.

## What counts as data

The test is whether the value states something about the caller's world.

| Kept as a default | Withdrawn |
| --- | --- |
| control words: "Allow", "Deny", "Undo", "Submit", key legends, placeholders | names, paths, tasks, questions, rows, tiles, pins |
| the title and glyph of a state the caller chose, such as `variant="quiet"` | the reason for it: counts, times, "Permission denied on the host." |
| the generic word for a loading, empty or error view | an unasked state: an agent run with no `state` is not "running" |
| sizes, tones, icons, the selected index | a spend, a score, "2m ago" |

The issue listed 22 components. The same defect in components its search missed
is fixed under the same ruling, because the ruling covers omitted data rather
than a list.

## Consequences

- `packages/ui-kit/tests/omitted-data.test.tsx` holds each component to it.
- A parity run must give the story the design page's own values. The kit no
  longer matches a design page that is showing its fallbacks.
- A blank passed only to suppress a demo value is no longer needed. It still
  works: `""` and `[]` draw what leaving the prop out draws. `AskUserCard` keeps
  one distinction: an empty `answer` is a given answer that says nothing.
