# Fresh canonical comparisons

[Preregistered scoring](https://github.com/schlessera/brain-kit/issues/1569#issuecomment-8166368761).
The 26 examples are a proposed holdout, pending a single cross-family label
check. Present the reviewer with the Phase 2 rules, inputs, labels and
reasons. Record disagreements and correct or drop disputed cases before
either measured arm. The old 0.8 no-go and post-hoc diagnostic stand.

Run `bun evals/1569-canonical-conflicts/run.ts` for the offline baseline.
It generates three isolated copies of each brain and uses the #843
extractor, conservative eligibility, arithmetic and scoring. No model is
called. The arithmetic scope, historical exclusions and third class are
evaluation conventions. The observation day is 2026-07-12.

Live collection is pending authorization and verified remaining allowance
under #838. Include all previous spending, retries and reviews. For each
case and repetition (zero-based), use `prepare` with a fresh opaque directory
outside the checkout. Only the installed skill, config and Markdown belong
there. Keep identifiers, answer keys and responses outside the brain.
Use the #843 current prompt, schema and read-only tools on claude-sonnet-5-5.
Check for any file changes including additions and removals. For the other
arm pass the returned requests to the shipped Jev client in order, sending
the second only on an explicit first yes. Empty requests use the deterministic
result. Do not retry invalid answers into successes.

Save each observation outside the brain as `<index>-<rep>.json` with the
observed current `model`, structured `answer` (null if invalid), `changedFiles`
array, `fallbacks` counts keyed by current and candidate, and `jev` array of
typed client responses. Pass their directory as the sole argument to the
same command to emit one compact results JSON. Keep raw responses external.
Check the preregistered vetoes and agreement before writing a decision.
