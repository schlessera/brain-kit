# A changed sandbox note carries only its changed lines

**2026-12-18, [#6506](https://github.com/schlessera/brain-kit/issues/6506)**, follow-up D6 (cut C7) of the
[#5697 spike](https://github.com/schlessera/brain-kit/issues/5697#issuecomment-7798957628). Partly supersedes
[session-prompt-context.md](session-prompt-context.md): under it, a changed host fact is restated whole in the new
tail. For the `sandbox` fact alone, a change now carries only the lines that changed. The rest of that ruling (an
exact retained append, changed facts only in newly appended user content, replay by ownership) still binds, as does
[provider-history.md](provider-history.md).

## The problem

The `sandbox` fact is the worker's whole sandbox note, 5–10 KB. When any input to it changes (taint, the change
journal, the code-changes switch, a reference view, a worktree generation, the turn-temp allowance), the whole note
was resent. In #5697's keyless capture every such change altered 1–3 lines (60–269 bytes) and resent 8,637–8,926
bytes. The note also stated the turn's hard timeout in minutes, which the `timeout` fact states too, so a budget
change resent both.

## Decision

1. **Changed lines only.** When the `sandbox` value differs from the last acknowledged one, the new tail carries:

   ```text
   sandbox: Only these lines changed; every other line of the last sandbox fact still applies.
   Withdrawn, no longer applies:
   <each line of the acknowledged note that is no longer in the current one>
   Added or changed:
   <each line of the current note that was not in the acknowledged one>
   ```

   A changed line is withdrawn in its old wording and added in its new. Lines compare as a multiset, in no order: each
   line of the note is a self-contained statement, so where an added line sits in the note carries no meaning the
   model needs. A blank line states nothing and is never listed; a change of blank lines alone sends no `sandbox`
   line at all.

2. **Against the acknowledged note.** The diff is taken against `delivered`, the whole value the last acknowledged
   turn carried, never against what an unacknowledged turn sent. After a missed acknowledgement the next change is
   stated against the same base, so the tail together with the acknowledged note always states the current note.
   `delivered` keeps the whole value, never the diff.
3. **Whole when that is shorter, or when nothing was delivered.** A first delivery, a value after a withdrawal ("No
   current host notice"), and a change whose listing would be no shorter than the whole note go whole, as before.
4. **The hard timeout in one fact.** An interactive turn with a budget states it only in `timeout`. The sandbox note
   names that fact ("The independent host hard timeout, stated in the `timeout` host fact, includes paused time …")
   and leaves the minutes out, so a budget change resends `timeout` alone. A restricted autonomous turn has no host
   facts and keeps the minutes in its note.

The mechanism is generic and opt-in: `prepare` (`sessionPromptContext`,
`packages/ui-sdk/src/server/session-prompt-context.ts`) diffs by line only the keys a backend names in
`turn.byLine`. The Claude backend names `sandbox` (`assemblePromptContext`,
`packages/ui-backend-claude/src/sdk-options.ts`). Pi names none and is unchanged.

## Why this fits the append-only rule

Every byte is still new tail content on the new user message. Nothing earlier is edited; the system append, tools and
earlier messages stay byte-identical, which the provider-history guards check. The diff is computed host-side from
internal state the model never sees.

## Measured

`FIRST_REQUEST_SURFACE_REPORT` from `packages/ui-backend-claude/tests/first-request-surface.test.ts`, the `variants`
chat, `sandbox` fact bytes before and after:

| Change                      | Before                     | After                      |
| --------------------------- | -------------------------- | -------------------------- |
| Session tainted             | 10,045                     | 160                        |
| Change journal unavailable  | 9,800                      | 691                        |
| Code-changes switch         | 9,756                      | 712                        |
| Turn budget 30 → 60 minutes | 9,756 (plus `timeout`, 92) | none (`timeout` alone, 92) |

Each in-process production-only input (reference views, worktree generations, provider masks and retained folders,
separate uid, turn-temp allowance, user history restoration) also sends only its changed lines. The strict fallback
for an unavailable governed profile rewrites most of the note; its listing (3,714 bytes) is still shorter than the
whole note (6,692), so it goes as lines too.

## Rejected

- **Diffing every fact.** The other facts are one line or a short JSON object; a diff would be no shorter. Out of
  #6506's scope.
- **Ordered hunks with context lines.** They locate each change in the note but cost bytes for an order the model
  does not use.
- **Diffing against the last sent note.** A missed acknowledgement would leave the model with a base it may never
  have received.
