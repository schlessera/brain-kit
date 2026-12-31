# Decision — the System page and the LIMITED chip

**2026-12-30, the maintainer's rulings on
[#3139](https://github.com/schlessera/brain-kit/issues/3139) (G1 A, G2, H1 A
and design revision 3).** Extends the Settings organisation in
[navigation.md](design-kit/navigation.md) (#1773, #1782, #4538) and shows the
report ruled in [local-capability-report.md](local-capability-report.md).

## The problem

The server reports what it can do for a brain, how strongly each protection
holds and how recent the evidence is. Nothing showed it. A contributor on an
ordinary filesystem met a refused Undo or worktree with no explanation, and
the worker limits sat inside the agent policy as if they were part of it.

## Decision

1. **System is a new Settings pane**, under This brain, after Storage. It
   is `wide`. Its order is Mode, What you can do, Protections, Resource
   limits, Check again: the effect on the person comes before the technical
   evidence. Defaults, entrances and the number-key order do not change, and
   there is no new destination, shortcut or act (D36, D37, D52).
2. **Three facts stay three facts.** Each row shows availability, protection
   and evidence in its own cell: a four-column table where the pane has 44rem,
   stacked labelled rows where it has not. The breakpoint is in rem, so
   enlarged text stacks a wide pane too.
3. **Unknown stays unknown.** A missing or unrecognised value reads "Unknown".
   It is never drawn as available, enforced or absent. A server without a
   report gets one sentence saying so, and no rows.
4. **LIMITED is the server's word.** The chip shows only when the report's
   `limited.active` is true, and its count is the report's list. The client
   never derives it from rows. It is static, and never says "local" or "DEV".
5. **Where LIMITED shows.** On a phone: a chip in the header of Chat, Sessions,
   Actions, Files and Graph, and a tag on More's Settings row and on the
   System row. On a desktop: one chip in the rail, on every destination. System
   itself has no chip.
6. **The rail chip is a notice, not a destination.** The kit's `SideRail`
   takes one `notice`, drawn directly above the last destination, which is
   Settings (G1). It stays in view while the rail scrolls, has its own tab stop
   and belongs to neither the tablist nor the acts toolbar.
7. **Links return to where they came from.** The chip opens System at its
   heading; a Details link opens it at the named row; the Devices & agents link
   opens it at Resource limits. Back returns to the opener and to that control.
   A row the report does not have lands on the heading and says so.
8. **System owns resource limits.** Agent policy keeps the policy, its
   enforcing version and the protected paths, and links to System. Storage
   keeps capacity and pressure history.
9. **Contextual notices are one sentence, at most one remedy and Details.** They
   show at the chat composer, voice, Undo and a refused source or worktree, and
   only when the report says the capability is unavailable. An
   agent account that was never set up keeps its existing prompt. A hosted
   server whose worker check fails keeps its own composer notice and _Fix the
   host_ link. A local server does not: it needs no sandbox, so there the
   report's reason and remedy are the answer.
10. **The report is evidence, not a gate.** No control is disabled because of
    it; the server still refuses. Check again repeats the server's probes and
    grants nothing. While it runs, and after it fails, the previous complete
    report stays visible with its age. A change of app, brain, account or
    sign-in clears the report at once and drops late answers.

## Rejected

- **A badge on the rail's Settings row** (G1 B). It costs no space, but it
  reads as something waiting in Settings.
- **A banner on every page.** The state is lasting, so a banner would train
  people to dismiss it.
- **Deriving LIMITED in the client.** Two implementations of one rule would
  disagree after the first change to either.
- **Limits on both pages.** Two lists of the same numbers can contradict each
  other during a check.

## How the chip stays above Settings and in view

Settings is the last row of the rail's scrolling destination list, and a
tablist may hold only tabs. So the notice follows the tablist in the document
and is only drawn between Files and Settings: the arrow keys walk the
destinations as before, and Tab goes destinations, LIMITED, acts, All commands.
With Settings itself focused, Tab therefore moves up one row to LIMITED. In a
short window the notice sticks to the edge of the list instead of scrolling
away, and a row that takes focus scrolls clear of it. Moving Settings into the
pinned footer would have put the pair lower, but would have changed the
established rail.

## Proof

`packages/ui-react/tests/capability-copy.test.ts` and
`packages/ui-react/tests/render/capability-system.test.tsx` hold the words, the
single source for LIMITED, and the clearing rules.
`packages/ui-react/tests/browser/capability-system.layout.tsx` holds focus,
Back, reach, wrapping at 320px and at 200% text, and that no control is gated.
There, by keyboard, a check runs, fails and recovers: unknown, configured and
missing facts keep their words, a failure dates every fact and is announced each
time, and the button keeps focus and stays in view. Another account, or a
sign-in that ends, clears the report, and an answer already on its way brings
none of it back. The notices beside a refused worktree, Undo and voice are
opened from their own controls. The touch projects of
`packages/ui-react/tests/browser/hit-reach.settings.pointer.tsx` press the
page's controls at 320px and 1280px, before, during and after a check.
Three reports were captured from the real server: hosted, untrusted local, and
trusted local on a host that refuses namespaces. The server's own tests compare
each with a live answer, row by row, except what the machine decides. Every other
report in these tests is a capture with a named change, and proves only the
client's rule. The hosted capture came from a server without network control, a
delegated cgroup or a reference pool, so it shows LIMITED. A hosted server with
all of them was not captured: that needs a real native manager. `packages/ui-kit/tests/visual/side-rail-targets.visual.tsx`
holds the notice's place, its visibility at every scroll position down to 190px
of height, and that it never covers the focused row.
