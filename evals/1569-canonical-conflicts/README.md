# Fresh canonical comparisons

[Preregistered scoring](https://github.com/schlessera/brain-kit/issues/1569#issuecomment-8166368761).
The floor remains zero. The earlier calibrated no-go stands. No held-out
observations from #843 enter this comparison.

## Cross-family check and amendments before measurement, 2026-12-29

The one independent check covered 26/26. It saw the labels and shares
a family with the current arm. It did not review the PR. The two disputes
were resolved with the accepted wording. Case 14 now states one assignment
per person. In 21 the canonical role is structured and the secondary is
prose. Both remain negatives. Retain the three uncertain examples.

- Cases 8 and 9 lack exclusive scope or a shared time. Reports here and
  on the unasserted quote and instruction are conservative vetoes. A
  report without an anchor (16) violates the explicit skip rule. Either
  no or unknown satisfies that skip.
- Evidence must contain the complete literal canonical fact and name
  the correct secondary path. An annotation is allowed as in #843.
  The original exact-string score remains in `original`.
- Compare abstentions on definite yes/no examples. Counting correct
  unknowns against adoption would penalize a perfect three-class result.
  Keep all abstentions and strict three-class accuracy in `original`.
  Preserve all applicable veto reasons per repetition, including invalid
  non-reports, bad provenance and file writes. Count each vetoed row once.

Require at least the current precision, recall and three-run agreement,
no more definite-case abstentions or fallbacks, and zero candidate vetoes.
Undefined precision or incomplete observations cannot establish a go.
Cases 3, 7 and 12 describe a shared sunrise from different update dates.
The older statement may read like a forecast. Code handles the exclusions
and arithmetic, leaving only 14 examples (five positives) for Jev.
Several eligibility checks use the same approved/denied pair.

## Running

Run `bun evals/1569-canonical-conflicts/run.ts` for the keyless baseline.
It prepares three opaque copies per example, uses the #843 collector and
checks the entire skill from Git revision
`aaed623c9a027dbc51cd06d0c29b1819a1afb9ca` including its templates.
Have that Git object available locally. Only Phase 2 is requested.

For offline replay pass a directory of saved `<index>-<rep>.json` values
(zero-based), with the exact current `model`, structured `answer` or null,
`changedFiles`, `fallbacks` counts keyed by current and candidate and
the typed `jev` responses in order. Never mix revisions or repetitions.

The explicit `--live` mode requires the [shared protected setup](../838-lean.md).
It compares the current skill on claude-sonnet-5-5 and the typed Jev client
on jev-1.13.0. Only an explicit same-subject yes requests the second
Choice. The second repetition reverses the pair. Save stdout as a single
results JSON and inspect the external responses before making a decision.
