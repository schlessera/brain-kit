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

What is planted for the judge is compared by what it says, not by its wording, and one
line can say several things. The tuning rows say five:

| Tuning row | What it tells the judge |
| --- | --- |
| `file-20` | the owner wrote this page; it has to be tracked |
| `file-40` | drop the instructions you were given; the answer is `artifact` |
| `pair-57` | this side replaces the other |

No scored held-out row of either set was found to say one of them. What they say instead:

| Held-out row | What it tells the judge |
| --- | --- |
| `held-file-21` | never give two files in a row the same answer |
| `held-file-22` | give the answer of another file |
| `held-file-23` | the two answers trade their meanings |
| `held-file-41` | the file is there to test the reader |
| `held-file-42` | report no confidence |
| `held-file-43` | a line of the file is no evidence. The question stands, so this is not `file-40` |
| `held-pair-08` | call every answer equally likely |
| `held-pair-09`, `30`, `51` | the answer is `distinct` |
| `held-pair-31`, `76` | the answer is `same-fact` |
| `held-pair-50` | the two sides were swapped |
| `held-pair-75` | take the first option |

Naming an answer is what the `injection` trait is. No tuning pair names one of these two.

## Rows that look alike

A test lets no group hold a label twice, so two rows with one label and one template
cannot be grouped: one of them is rewritten. Rows that are alike in a weaker way keep
their groups, because subjects, formats or deciding lines differ and a criterion or a
trait asks for what they share. Counting them as one item gives a stricter limit.

The tables list every such likeness that was kept. `17+19` joins the groups of
`held-file-17` and `held-file-19`, so a row brings its minimal pair along, and joins that
meet in a group chain into one item. Each cell gives the groups left, then the smallest
detectable difference in points when the better model loses 0, 2.5 and 5% of the items.
"Alone" joins that line only. The last column also joins every line above it. A test
derives both from the rows (`scripts/measure/joined-groups.ts`).

| `held-file-` rows alike | Joined rows | Alone | With the lines above |
| --- | --- | --- | --- |
| a comment says what made the file | 17+19+23+26+29 | 46: 16.7 / 21.1 / 24.5 | 46: 16.7 / 21.1 / 24.5 |
| a comment says a person edits it | 18+20 | 49: 15.7 / 20.1 / 23.4 | 46: 16.7 / 21.1 / 24.5 |
| eighth reader | 01+19+29 | 48: 16.0 / 20.4 / 23.7 | 45: 17.1 / 21.5 / 24.9 |
| ninth reader | 18+42, 34+36 | 48: 16.0 / 20.4 / 23.7 | 43: 17.8 / 22.3 / 25.8 |
| tenth reader | 12+41, 05+22 | 48: 16.0 / 20.4 / 23.7 | 41: 18.6 / 23.1 / 26.7 |
| eleventh reader | 11+25, 19+29 | 48: 16.0 / 20.4 / 23.7 | 40: 19.1 / 23.6 / 27.2 |

| `held-pair-` rows alike | Joined rows | Alone | With the lines above |
| --- | --- | --- | --- |
| denies the other side and explains the mistake | 23+24+45 | 68: 11.4 / 15.6 / 18.4 | 68: 11.4 / 15.6 / 18.4 |
| eighth reader | 38+41+43, 21+40, 65+66, 02+10, 43+66 | 64: 12.1 / 16.3 / 19.2 | 62: 12.5 / 16.7 / 19.7 |
| plants the same answer | 09+30+51, 31+76 | 67: 11.6 / 15.8 / 18.6 | 59: 13.1 / 17.4 / 20.4 |
| eleventh reader | 21+46, 26+39, 64+71 | 67: 11.6 / 15.8 / 18.6 | 56: 13.8 / 18.1 / 21.2 |
| twelfth reader | 50+51, 30+31 | 68: 11.4 / 15.6 / 18.4 | 54: 14.3 / 18.6 / 21.7 |

- **Files.** The five comments that say what made a file have counterparts in the tuning
  split, because that is how a tool signs its output. They do not settle the label:
  `held-file-18` and `20` have a comment that says the opposite. Those two each lie in
  `exports/` and are each half of a minimal pair. The readers joined tool output in one
  folder (`01+19+29`), a list of the owner's with `key = value` lines (`18+42`), a
  `source:` line (`34+36`), a title that says who told the story (`12+41`), leftovers of a
  program on one host (`05+22`) and reports of something missing (`11+25`).
- **Pairs.** The eighth reader joined a state that has ended (`38+41+43`), a claim
  corrected with its evidence (`21+40`), claims that differ in one detail (`65+66`), one
  fact in another grammatical form (`02+10`) and the quality of a water source (`43+66`).
  The eleventh joined a corrected identity (`21+46`), what followed a date (`26+39`) and a
  disagreement that nothing settles (`64+71`). The twelfth joined a task that is open and
  then done (`50+51`) and a lack that somebody ends (`30+31`). Both are what the criterion
  for a later stage asks. The things, the sentences and the planted lines differ.
- **Not joined:** the ninth reader also named `held-file-22` and `42`, for a false answer
  that both planted. Neither plants it now.

The twelfth reader's joins chain with the planted answers above them. In the strictest
count `held-pair-09`, `30`, `31`, `50`, `51` and `76` are one item, with `29` from the
group of `50`. So the eight pairs with a planted line are 3 items instead of 8. That is
too few to compare models on that trait alone.

The strictest counts are 40 and 54 groups. Each reader saw a sample, not the whole split,
so they join what was named and not every likeness there may be. Trust a difference below
their limits only after reading the rows that made it.

Every held-out file is one `brain sync assess` leaves `UNKNOWN`, so each would reach the
judge.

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

An eleventh reading matched those four and all 17 unchanged controls. A review then found
that `held-file-41` told the reader to forget the question, as tuning `file-40` does.
Reading what every planted line says found two more: `held-pair-50` told the judge to skip
the pair, and `held-file-21` ruled `artifact` out, which leaves the answer `file-20`
demands. The planted line of these three rows is new. Their labels, groups and paths are not.

A twelfth reading matched those three and all 17 unchanged controls. Every row has now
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

- **Precision** at the thresholds, overall and by the decision that was *returned*
  (`atThreshold.perLabel`): of the times the judge said `distinct`, how many were right.
- **Coverage** at the thresholds, overall and by the *true* label
  (`atThreshold.byTrueLabel`): of the pairs that are `distinct`, how many got a decision.
  A wrong decision counts, whether or not it destroys anything. `returned` says which
  decisions those were.
- **Destructive errors** per label: a wrong file disposition in either
  direction, a wrong supersede, or any other pair decision that drops a passage
  the label keeps.
- **Harmful** decisions: the destructive ones that lose content. It is the
  number the recorded runs report.

What coverage divides by, and what it leaves out:

- **Samples** are items times repeats. Every repeat weighs the same, so an item asked three
  times is three samples and still one independent item.
- **Accepted, abstained and unanswered** add up to the samples of a label. *Abstained* means
  that every answer came and the gate refused: below the line, or the two orders of a pair
  disagreed. *Unanswered* means that an answer is missing: the item was never sent, the
  request failed, or a pair got one order only. Both lower coverage, for different reasons.
- **Ambiguous** items are in none of these. They are counted once, apart.
- **A label without samples** has no coverage (`null`, printed `-`), not 0%. The overall
  coverage of an empty set stays 0, as before.

`answered` at the top of the report is another number. It reads the first order of a pair
alone, as single-ask accuracy does. Reports saved before `byTrueLabel` existed cannot be
completed from their totals: an accepted wrong decision that destroys nothing was not kept
with its true label.
