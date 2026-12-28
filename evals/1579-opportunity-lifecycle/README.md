# Fresh jobs lifecycle examples

The 15 Odysseus brains are new for #1579. Two are for tuning. The other
13 cover all five transitions, one cancellation with a second round still
active, missing facts, contradictory times, a duplicate priority, an
ambiguous team, negation and quoted instructions. The observation date is
2026-07-12. The proposed labels await a cross-family check. Record disputes
and correct or drop disputed cases before either measured arm.

Run `bun evals/1579-opportunity-lifecycle/run.ts` for a keyless diagnostic.
It uses the actual pipeline and lifecycle commands and the existing #845
scorer. Each repetition starts in a disposable copy. The explicit-input
column supplies the intended event and target directly for positive
examples, checks preview, apply and repeat apply, and skips abstentions.
It measures only the writer. Pipeline alone supplies no classification.
The columns have different denominators. Neither measures a model.

For the comparison, follow the #845 current-path setup with new isolated
brains, the installed skills and the unchanged prompt on claude-sonnet-5-5.
Give both arms only the initial files, message and confirmed facts, never
the case identifier, expected values or split. Keep the runner and answers
outside both brains. Do not expose the diagnostic runner's dependency link
to a model. Use the command's separate `--map` on jev-1.13.0 with no
confidence floor. A suggestion supplies only kind and opportunity. Use
confirmed facts for the writer and record an unsupported or ambiguous
projection as a clarification. Never silently retry a refusal as a different
event. Run the pipeline-only baseline on identical inputs.

Use three repetitions per arm, tuning first. Score the actual snapshots and
mappings with `score` in the #845 scorer. Report exact outcomes, destructive
vetoes, cancellations separately, agreement, invalid results, abstentions
and fallbacks. Any wrong-target edit or content loss vetoes adoption.
Preserve existing attempts and verify remaining issue and aggregate spend
including retries and review before any dispatch. Record the comparison
and cross-family review separately from this diagnostic.
