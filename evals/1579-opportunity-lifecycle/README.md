# Fresh jobs lifecycle comparison

These 15 fictional checkpoints were authored after #845. The observation
date is 2026-07-12. IDs 0–1 are tuning, 2–14 held out. No confidence
floor is selected. Three repetitions of one example are correlated.

## Cross-family check before measurement, 2026-12-29

The one independent check saw all proposed labels. The reviewer shares
a family with the current arm. The check covered the labels, not the PR.

- Disputes 6 and 8 use the exact accepted messages confirming focus
  removal and retirement of the booked call and other deadlines. In 11
  a numeric +02:00 conflicts with Athens in July (+03:00). The previous
  Z timestamp had a valid interpretation as a UTC instant.
- Uncertainties 0 and 10 explicitly request focus removal. In 4 and 5
  Stores remains next, with interviewing explicit in 5. For 9 the focus
  must mention the offer and express uncertainty about the next step
  (unknown, awaiting, clarification or equivalent forms in the #845 scorer).
  The duplicate focus in 12 is a command safety check, reported separately.
- Related links start present because the skill requires them on creation
  and all examples already have prep. Unchanged cases retain their focus.
  A clarification can still identify a known opportunity.

## Frozen comparison rule

Require all three repetitions per example and arm. Report tuning separately.
The primary comparison covers 12 held-out examples (36 observations per arm).
Also report all 13, the duplicate priority alone, the five uncertain
held-out examples and the two positive cancellations. Compare final
mapping, complete field/write checks and agreement over mapping, validity,
checks, vetoes and projected fields. A go requires at least the current
arm's primary exact count and agreement, at least its exact cancellations,
no more invalid responses or abstentions on actionable inputs and **zero
candidate destructive vetoes across all held-out cases**. Otherwise no-go.
No provider fallback is permitted. Preserve raw suggestions, clarification
reasons, invalid answers, abstentions, denials and vetoes.

Keep #845's original exact count alongside the stricter score. A retired
round must disappear from the active calls, with its prior description
preserved. Losing it, losing unrelated focus lines, editing an unrelated
file, writing on an ambiguous target (including the pipeline), wrong-target
edits and owner-content loss are vetoes. A call left unchanged is a miss
without a loss veto. A no-op requires unchanged content including the
pipeline. Report links excluded, none/unclear merged and both together as
sensitivities. None waives a veto. Exclude runner dot-directories and
disposable databases from content snapshots and separately guard hidden
files in the measured brain.

All initial bookings use the command's managed call format. The shipped
skill can produce free-form `## The call` sections, which the command
refuses. The offline refusal test exercises that boundary outside the
comparison. There is only one held-out scheduled, rebooked and closed
example each. Results cannot establish arbitrary Markdown coverage.

## Running

Run `bun evals/1579-opportunity-lifecycle/run.ts` for the offline diagnostic.
The pipeline baseline has no mapping. The explicit writer column supplies
the intended mapping only for positive examples and checks preview, apply
and repeat apply. These columns have different denominators. Neither
measures a model.

For `--live` use the [shared protected setup](../838-lean.md) and have
Git revision `aaed623c9a027dbc51cd06d0c29b1819a1afb9ca` locally.
The restricted claude-sonnet-5-5 brain has the pinned interview-scheduled
and research-opportunity skills. Each arm starts from identical content.
The candidate captures the actual `--map` request with network disabled
for that step. The outer runner submits those two choices to jev-1.13.0.
Only explicit facts and the returned kind and target enter the product
writer in a disposable copy. A refusal yields clarification and keeps its
reason. No suggestion authorizes a real operation. Keep scoring data and
the diagnostic runner's dependency link out of the model brain. Save one
screened comparison JSON from stdout and review the external evidence.
