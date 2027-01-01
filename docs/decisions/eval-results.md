# Retaining and selecting scenario results

On 2026-10-11 the maintainer settled how the
[eval lab](https://github.com/schlessera/brain-kit/issues/1603) should retain
ongoing observations. The [2026-10-09 archive ruling](measurement-archive.md)
covers historical bundles and finished spikes. Its rules for active fixtures,
executable inputs and regression goldens still apply. This decision adds a
rule for evidence that developers still compare and rescore.

## Keep the compatible set

[Placement C](https://github.com/schlessera/brain-kit/issues/1604#issuecomment-6110271115)
keeps structured runs beside their scenario on main. Local inspection, charts
and mechanical rescoring must work without fetching an archive. Keep **every**
immutable run for the same configuration. A new measurement adds information
about variation even when the headline score stays the same.

When a configuration or scenario revision is superseded, append the original
structured bundle, manifest, provenance and checksums to
`archive/measurements`. Before removing anything from main, verify publication
and retrieve and check the bytes at the exact archive commit. If this fails,
keep the local evidence. Pin the reference to that commit, never a branch tip.
Historical decisions still cite their original evidence. The archive is
append-only. Moving bytes reduces checkout size and leaves Git history intact.

[Transcript rule A](https://github.com/schlessera/brain-kit/issues/1604#issuecomment-6110296865)
keeps raw model and tool transcripts out of both branches. Retain the structured
outputs, write observations, judgments, labels, scores and provenance needed
to inspect and mechanically rescore a run. Exact conversation replay and full
diagnostic traces are outside this promise.

## Select one run without losing the others

[Current selection A](https://github.com/schlessera/brain-kit/issues/1604#issuecomment-6110358771)
refines placement C. Within a compatible set, select the latest complete,
validated run automatically by completion time, breaking ties by stable run
ID. Neither filesystem times nor import order nor a manual promotion can
decide this. Partial and invalid runs are ineligible.

Compatibility includes scenario revision, cases and split, rubric, protocol,
model and version, effort, material source and runtime differences and every
other evaluation-affecting parameter. A shared model name and effort alone
cannot establish it. Leave unknown legacy identity unknown and separate.

The [2026-10-13 display ruling](https://github.com/schlessera/brain-kit/issues/1609#issuecomment-6141451312)
uses a median dot, whiskers at the observed minimum and maximum, units and
independent run count. One run gets a point alone. There is no threshold for
switching to a box plot. The range describes observed variation and carries
no confidence claim. Repetitions inside a run do not increase the run count.
