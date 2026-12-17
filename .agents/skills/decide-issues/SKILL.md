---
name: decide-issues
description: Take the maintainer through every open brain-kit issue labelled needs decision - prepare each open question with its context, viable options, pros, cons and a recommendation, ask them interactively, record the rulings on the issues, and update needs and readiness labels. Use for a decision pass, not for triage, implementation or creating this skill.
---

# Decide brain-kit issues

Settle the open questions on issues in `schlessera/brain-kit` that carry
`needs: decision`, by asking the maintainer one question at a time and
recording each answer on its issue. A decision request authorizes, for the
issues the maintainer rules on: a decision comment, folding the ruling into
the body, and label changes. Loading this skill does not start a pass. Do not
claim issues, change assignments, implement anything, push code, open PRs or
invoke `work-issue` or `triage-issues`. **Never answer a question yourself**:
a ruling exists only once the maintainer has picked it in this session.

Requires this checkout, authenticated `gh`, Bun and git, and an interactive
question tool (`AskUserQuestion` in Claude Code). Without one, stop after
preparation and report the prepared questions instead of guessing answers.
Read [the GitHub skill](../github/SKILL.md) ("Keeping an issue true" and
"Handing work to a human"), `AGENTS.md`, `ROADMAP.md`'s "What binds future
work" and `docs/process/github.md`. Use the maintainer's explicit instructions
when they differ from these defaults.

## The pass at a glance

1. `bun scripts/github/issue-queue.ts snapshot --needs decision`, and fetch
   remote main ([Establish the pass](#establish-the-pass)).
2. **Prepare every issue first**, in number order, without asking anything
   ([Prepare each question](#prepare-each-question)).
3. Ask the prepared questions, one issue at a time
   ([Ask interactively](#ask-interactively)).
4. After each issue's answers, record them and update its labels
   ([Record the rulings](#record-the-rulings)) before moving to the next.
5. `bun scripts/github/issue-queue.ts check`, then report.

Preparing everything before the first question keeps the maintainer's time on
choices, not on waiting, and shows up front how many questions the pass holds.

## Establish the pass

```sh
bun scripts/github/issue-queue.ts snapshot --needs decision
```

It prints one line: every open issue (epics included, pull requests excluded)
that carries `needs: decision`. Honor a requested subset. Fetch remote main and
record the inspected SHA; read source at that SHA. Preserve the user's dirty
checkout. New arrivals wait for another pass.

For each issue, `bun scripts/github/issue-queue.ts show <n> --thread <file>`
writes the body and every comment to a file; read it once. `show` also gives
the labels, blockers, open pull requests and `updatedAt`.

## Prepare each question

For each issue, read the body, **all comments**, its parent epic, linked
issues and PRs, the decision records it names and the code it cites.

1. **Find the open questions.** They are usually in a "Question", "Open
   questions for the maintainer" or `needs: decision` section of the body or of
   the latest comments. Skip any that a later `**Decision (maintainer, …):**`
   comment, a merged decision record or a closed dependency already answers;
   if every question is already answered, the issue only needs its ruling
   folded in and its labels updated ([Record the rulings](#record-the-rulings)),
   which you still confirm with the maintainer as a one-line question.
   If the label has no question behind it at all, write the question the issue
   is actually stuck on and say so when asking.
2. **Check the facts.** Verify the `file:line` citations and any claim an
   option depends on against the source at the recorded SHA. A question whose
   premise is false is reported with the correction, not asked as written.
3. **Identify the viable options.** Start from the options the issue lists and
   add an obviously missing one only when it is concrete. Drop an option that
   contradicts a binding decision in `ROADMAP.md` or `docs/decisions/`, breaks
   a hard rule in `AGENTS.md` (provider history, contract stability, no new
   seams, Markdown as source of truth) or cannot be built, and note why it was
   dropped. Never present a dropped option as viable. "Decline the issue" or
   "a documented no" is a viable option when it is a real outcome.
4. **For each viable option**, write what it means concretely, its pros, its
   cons (cost, risk, contract impact, follow-up work), and what the issue's
   acceptance criteria become if it is chosen.
5. **Recommend one option** and say why in one or two sentences. Keep the
   recommendation apart from the options: it is advice, not approval.
6. **Order dependent questions.** When one answer changes another question's
   options, ask the first one alone and prepare the second after its answer.

Keep a short working file per issue (outside the repo) with the prepared
questions, so a resumed session can continue without re-reading everything.

## Ask interactively

Go issue by issue. For each issue:

1. **Show the context first.** Send the maintainer a short block they read in
   full before the question appears: the issue link and title, what is already
   decided, what the question is stuck on, the evidence (with file anchors and
   the SHA), any dropped option with its reason, and the recommendation. Use
   the host's mid-turn message tool where there is one (for example
   `send_to_user`); the question dialog may be all the maintainer sees.
2. **Ask with the question tool.** One call per issue carries up to four
   independent questions; split larger sets over several calls. For each
   question:
   - The question text stands alone: it names the issue number and the choice
     in one or two sentences.
   - A header of at most 12 characters, such as `#5691 stop`.
   - Two to four options. The recommended one comes first, with
     ` (Recommended)` at the end of its label. Each option's description
     carries its meaning and its main pro and con; put the full pros, cons and
     resulting acceptance criteria in the option's preview when the tool
     supports one.
   - More than four viable options: ask the strongest four, and name the rest
     in the context block so the maintainer can pick one through "Other".
   - Questions where several answers combine use multi-select.
3. **Interpret the answer.** A chosen option is the ruling. A free-text answer
   is the ruling in the maintainer's words: if it is ambiguous, or conflicts
   with a binding decision, say so and ask a follow-up before recording.
   "Defer", "skip" or no answer records nothing and leaves the question open.
4. **Ask the follow-up questions** that the answer unlocked, prepared fresh
   from the chosen option.

Do not batch the whole pass into one dialog, and do not move to the next issue
before this issue's rulings are recorded.

## Record the rulings

Re-read the issue with `bun scripts/github/issue-queue.ts show <n>` before
writing. If it changed since preparation, reconcile the new facts and, if they
change a question, ask it again.

1. **Comment** once per issue with every ruling from this session:
   `**Decision (maintainer, <YYYY-MM-DD>):**`, then for each question the
   option chosen, the maintainer's own words when they gave any, what it
   implies, and the options that were rejected. Name questions that are still
   open and why.
2. **Fold the ruling into the body**: point the Selected/Scope section and the
   acceptance criteria at the chosen branch, remove text that only described
   rejected options, and end with a dated line saying what changed. Write
   acceptance criteria and verification from the ruling where they were "to
   be written"; when the ruling leaves them genuinely unwritable, that gap is
   another `needs:` label, not readiness.
3. A ruling that binds later work, not only this issue, also needs a
   `docs/decisions/` record. Do not write it in this pass: file it as its own
   issue through the GitHub skill and link it from the comment.
4. Screen every body and comment with the GitHub skill's leakage gate and use
   `--body-file`, never an interpolated body.
5. **Labels**, applied with the `updatedAt` from the fresh `show`:

   ```sh
   bun scripts/github/issue-queue.ts labels <n> --remove "needs: decision" --add "agent-ready" --updated-at <updatedAt>
   ```

   | After this session | Labels |
   | --- | --- |
   | A question is still open | Keep `needs: decision`; no `agent-ready`. |
   | All answered, another `needs:` label remains | Remove `needs: decision`; no `agent-ready`. |
   | All answered, no `needs:` left, epic | Remove `needs: decision`; never `agent-ready`. |
   | All answered, no `needs:` left, ordinary issue | Remove `needs: decision`; add `agent-ready`, also beside `blocked`. |

   A ruling can also settle another prerequisite (a `needs: design` question
   the maintainer answered in passing); remove that label only when the body
   now holds its answer. A ruling that creates new human or design work adds
   the honest `needs:` label instead. `applied: false` means nothing was
   written: read the issue again and reconcile.

Then read the labels back and confirm they match the table.

## Report

Stop after the snapshot. Report the issues decided, with the ruling in one
line each and a link; the issues made `agent-ready`; questions deferred or
still open and why; decision-record issues filed; and any failed write as
unfinished work. Do not proceed into implementation.
