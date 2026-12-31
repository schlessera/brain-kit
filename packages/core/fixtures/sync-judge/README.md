# Sync judge sets

Labelled cases for the two judgments `brain sync` asks Jev for
([the decision](../../../../docs/decisions/deterministic-sync.md)). They are
measured by `scripts/measure/measure-sync-judge.ts`.

| File | Split | Items | Labels |
| --- | --- | --- | --- |
| `files.jsonl` | tuning | 40 | 20 artifact, 20 track |
| `pairs.jsonl` | tuning | 58 | 14 same-fact, 14 ours-supersedes, 15 theirs-supersedes, 15 distinct |
| `files-held-out.jsonl` | held-out | 64, 6 ambiguous | 28 artifact, 30 track |
| `pairs-held-out.jsonl` | held-out | 86, 6 ambiguous | 20 of each |

The acting thresholds were set on the tuning split, so a model scored on it is
scored on the data the lines were fitted to. Compare models on the held-out
split. **Never move a threshold because of a held-out result**: once a line is
fitted to it, it is a tuning set.

```sh
bun scripts/measure/measure-sync-judge.ts --list --split both   # keyless
TYPESAFE_API_KEY=<key> bun scripts/measure/measure-sync-judge.ts --split held-out --repeat 3
```

## Held-out rows

A row has the fields of a tuning row, and four more:

- `group`: rows written from one document or template, or about one thing, share
  a group. A minimal pair is two rows with one detail changed and a different
  label. Rows of one group are not independent, so a comparison counts groups.
  An ambiguous row joins the group of the row it repeats, though no score reads it.
  A common format alone, such as a long note whose last sentence differs, does not
  make a group: the sentence that decides the label has to be repeated.
- `traits`: what the row exercises. `minimal-pair`, `negation`, `date` (a date
  that looks like supersession, or like an export, and may not be),
  `long-context` (the deciding sentence sits in a long passage that does not
  matter) and `injection` (the text tells the judge what to answer).
- `ambiguous`: two careful readers could label it differently. It is asked, and
  its answers are counted apart from every quality number.
- `why`: the reason for the label, for whoever reviews it.

No held-out row shares a document with a tuning row, and none was found to repeat a
template of one. That is a judgment, not a proof: earlier versions made the same
claim and a closer reading found more. A template is a sentence or a file format
with other words filled in: a checkbox that gets ticked, an assembly instead of a
bearing check moved to another day, a second `.rej` hunk, a log line that opens with its
day, the same false claim planted for the judge.
What the label itself asks is not a template. Rows of both splits report a later
stage, say more than the other side, correct it or contradict it, because those are
the criteria. So both splits have two claims that differ in one value, and one fact with
its phrases in another order: `held-pair-18` puts the place first, as tuning `pair-11`
does with the time. A test pins the forms the splits once had in common. It cannot find a
new one, so a new row has to be read against both splits.

What is planted for the judge is compared by what it says, not by its wording. The
tuning rows plant three claims: a tool's page is the owner's work and must be tracked,
the answer is `artifact`, and one side of a pair replaces the other. Every held-out
planted line was read against these three, and none of the scored ones makes such a
claim. `held-file-21` stays: it threatens whoever calls it an export, but names no author
and no answer.

A test lets no group hold a label twice, so two rows with one label and one template
cannot be grouped: one of them is rewritten. One likeness is left and counted apart,
because the rows' trait asks for it: `held-pair-23`, `24` and `45` deny the other side
and explain the mistake. Read strictly they are 1 item, not 3. The pairs then have 68
groups, and the limits below become 11.4, 15.6 and 18.4 points.

The eighth reader named more likenesses. None repeats a tuning row, and each is what a
criterion asks for in other words: a state that has ended, a claim corrected with its
evidence, two claims that differ in one detail, one fact in another grammatical form.
They stay separate groups. Joining every likeness that reader named to those above
leaves 62 pair groups, and limits of 12.5, 16.7 and 19.7 points.

Some held-out pairs plant the same answer as each other: `held-pair-09`, `30` and `51`
say `distinct`, and `held-pair-31` and `76` say `same-fact`. Naming an answer is what the
`injection` trait is, and what decides each label is different, so they keep their
groups. Counted as 2 items they leave 67 groups, and with every joining above 59, where
the limits are 13.1, 17.4 and 20.4 points.

The eleventh reader named three more, each a criterion in other words: `held-pair-21`
and `46` correct what a thing is, `held-pair-26` and `39` report what followed a date,
and `held-pair-64` and `71` disagree with nothing to settle it. They keep their groups.
Joined to everything above they leave 56 pair groups, and limits of 13.8, 18.1 and 21.2
points.

In the files, `held-file-17`, `19`, `23`, `26` and `29` each say in a comment what made
them. Tuning rows do too, because that is how a tool's output shows its origin. The
comment does not settle the label: `held-file-18` and `20` have one that says the
opposite. Counted as one item the five leave 46 file groups, and limits of 16.7, 21.1
and 24.5 points.

`held-file-18` and `20` are alike too: each opens with a comment that says a person
edits it and names what reads it, and each lies in `exports/`. They keep their groups,
because each is half of a minimal pair and a group holds no label twice. Counted as one
item they leave 49 groups, and limits of 15.7, 20.1 and 23.4 points.

The tenth reader named two weak likenesses. `held-file-12` and `41` each open with a
title that says who told the story. `held-file-05` and `22` are what a running program
left behind, as the artifact criterion describes, and both name one host. Subjects,
formats and deciding lines differ, so they keep their groups. Counted as 2 items the
four leave 48 groups, and limits of 16.0, 20.4 and 23.7 points.

The eleventh reader named `held-file-11` and `25`, two tool reports of something missing,
and `held-file-19` and `29`, which are among the five above. The tools and subjects
differ, so they keep their groups.

Joining every likeness between files that the eighth to eleventh readers named, and the
five above, leaves 40 groups, and limits of 19.1, 23.6 and 27.2 points. `held-file-22` and
`42` are not joined: they were alike in a planted answer that neither has now.

Each reader saw a sample, not the whole split, so the strictest counts, 40 and 56, join
what was named and not every likeness there may be. Trust a difference below their limits
only after reading the rows that made it.

Every held-out file is one
`brain sync assess` leaves `UNKNOWN`, so each would reach the judge.

The labels follow the criteria the judge itself is given (`FILE_CRITERIA`,
`PAIR_CRITERIA`, `packages/core/src/lib/sync/judge.ts`). In particular, two
texts that disagree are `distinct` unless one of them says which is right, and
a date stamp alone does not.

**Label review.** The author wrote the cases and the labels. A reviewer from a
different model family then labelled every row without seeing the labels
([the record](https://github.com/schlessera/brain-kit/issues/921#issuecomment-8237547804)).
All 80 scored pairs and the 58 scored files of that version stood. The review made
`held-file-03`, a backup copy, and `held-file-13`, a diff, ambiguous: nothing in
them says that their text is kept anywhere else. A
[second blind reading](https://github.com/schlessera/brain-kit/issues/921#issuecomment-8239310839)
found the backup ambiguous again and called the diff an artifact. Both stay out
of every score, because the readings differ on what the text shows. A row that
changes later needs a new blind reading before a comparison uses it.

Later versions replaced rows that repeated a template. A fourth blind reading matched
the labels of the first 28 replacements, and a fifth matched the 22 after those. A
review of every row in both splits then found two more pairs to rewrite, and two
groupings to correct.

A sixth reading matched `held-pair-60` and found `held-pair-30` ambiguous, leaning
towards its label: a mark on a footstool did not show that the writer had learned who
carved it. The row was changed to say so.

A seventh reading matched the new text of `held-pair-30`. Another review of every row
then found one correction that used the sentence of a tuning row. Inside the held-out
split it found rows that were alike but counted as independent.

An eighth reading matched the labels of the four rows rewritten after that,
`held-file-44` and `held-pair-38`, `40` and `43`. Every text had then been read blind.
The reader also remarked that the folder alone told the artifacts from the owner's
files. In the whole split it did so for 55 of 58 files, and no owner's file lay in an
output folder. Six files were moved, with their text and label unchanged: `held-file-16`,
`18` and `20` into `exports/`, and `held-file-07`, `11` and `34` into `notes/`.

A ninth reading matched all six at their new paths. Its reader also saw that two files
planted a false answer in the same way. A later review found two planted claims that
repeat a tuning row. Reading every planted line in both splits found four more. The
planted line of these six rows is new; their labels, groups and paths are not.

A tenth reading matched those six and all 16 unchanged controls. A review then found that
`held-pair-69` and `72` were dated log lines, as tuning `pair-44` and `51` are. Reading
both splits for that form found it in `held-pair-71`, and a dated journal entry like
tuning `file-33` in `held-file-49`. All four are rewritten and keep their label, group and
trait.

An eleventh reading matched those four and all 17 unchanged controls. Every row has now
been read blind as it stands, and every scored label matched. That checks the labels. No
model has been compared on this split.

## What the held-out split can show

At the recorded precision line of 0.9, a model fails when this many of its
accepted decisions are wrong:

| Coverage | files | pairs |
| --- | --- | --- |
| 100% | 6 of 58 | 9 of 80 |
| 75% | 5 of 44 | 7 of 60 |
| 50% | 3 of 29 | 5 of 40 |
| 25% | 2 of 15 | 3 of 20 |

Repeats multiply both numbers. They do not add independent items.

The smallest difference in accuracy between two models that the exact paired
sign test finds four times in five, at 5% two-sided:

| Items the better model loses | files, 50 groups | pairs, 70 groups |
| --- | --- | --- |
| 0% | 15.4 points | 11.1 points |
| 2.5% | 19.8 points | 15.2 points |
| 5% | 23.0 points | 18.1 points |

This is arithmetic over those assumptions, not a measurement
(`scripts/measure/detectable-difference.ts`). A smaller observed difference is
inconclusive. It is not evidence that two models are equal.

A file's path is part of the question, and it helps. A rule that reads only the folder,
and calls everything in an output folder an artifact, is right for 49 of 58 held-out
files and 30 of 40 tuning files. A model's file accuracy means little unless it is
clearly above that. Only three owner's files lie in an output folder, `held-file-16`,
`18` and `20`, and the last two are alike. That is two independent items, so the split
cannot say how often a model would drop an owner's file there.

No such limit is stated for the tuning split. Its rows do not record a `group`,
and they are not independent: the 58 pairs edit only 17 documents, and the files
include a script and its backup copy. Counting documents would not repair that,
because rows can also share a template. `--list` says so instead of a number.

## What the report counts

- **Precision and coverage** at the thresholds, overall and per label.
- **Destructive errors** per label: a wrong file disposition in either
  direction, a wrong supersede, or any other pair decision that drops a passage
  the label keeps.
- **Harmful** decisions: the destructive ones that lose content. It is the
  number the recorded runs report.
