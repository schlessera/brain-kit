# Answer blocks (#922)

The server's classification pass (D42,
[the decision](../../docs/decisions/design-kit/answer-blocks.md)) reads the
tables, numbered lists, timed lists, quotes and key/value lines a model typed
and decides whether each becomes an answer block. This set says what the right
answer to each of its questions is, so that classifiers can be compared on it.

**No model has been measured on this set.** One author wrote the texts and the
labels together. A reviewer from a different model family then answered the
questions of the first version without seeing the labels, and all 313 answers
matched
([the record](https://github.com/schlessera/brain-kit/issues/922#issuecomment-8237548602)).
That checks the labels, not a model. A case that changes needs a new blind
reading.

Later versions replaced 23 cases that repeated a tuning case or its form. Three more
blind readings covered them, 14, then 6, then 3, and matched every answer. Another
review then found two repeats in how a case shows its answer, a mark in the header
and a stage at the end of each line.

A last reading covered those two, `held-03` and `held-23`, and matched their 5 answers.
Every case has now been read blind in its present wording.

## What is in it

| | Tuning | Held-out |
| --- | ---: | ---: |
| Candidates | 30 | 80 |
| Independent groups | 28 | 68 |
| Should become a block | 23 | 58 |
| Should stay markdown | 7 | 22 |

Each kind the detector knows has 6 tuning and 16 held-out candidates. Every
question in the catalogue has a labelled answer in both splits, and so does
every option of `shape`, `variant`, `tone`, `contact_kind` and `value_tone`.
In the held-out split 24 candidates belong to minimal pairs (the same subject
as a comparison and as records, as past events and as a plan), 11 mix
languages and 10 sit inside long prose. The prose is there for the detector: the
request carries the candidate alone. It is two passages, each around five held-out
cases, and one of them is also around `tuning-18`.

The splits share no candidate and no group. No held-out case was found to repeat the
subject and template of a tuning case together, or the wording that decides its
label. That is a judgment, not a proof: earlier versions made a stronger claim and a
closer reading found repeats. A translation counts as a repeat.

Some things are in both splits. A subject can recur with other evidence, such as
packing or a storm. So can the number of lines, and a common layout such as a table
with the options as columns. What a question asks for recurs too: both splits have a
recipe, a callout with a bold label and a list with one stage in progress, because
the criteria name them. A test pins the overlaps that were found. It cannot see a
new one, so read a new case against both splits.

Each case in `cases.json` holds:

- `text`: the markdown as a model would type it. Requests are built from it by
  `planClassification` (`packages/ui-sdk/src/classification/request.ts`), so
  they are the ones production sends, and `requestSha256` pins them.
- `labels`: one for each question the text raises. `null` marks a question
  whose premise is false, such as the tone of a passage that is not a quote.
  It is counted as moot and never scored.
- `group`, `traits` and `why`.

Tune wording or confidence lines on the tuning split only. The matrix sends both
splits and scores them apart. Each answer keeps its confidence, so a candidate
line can be fitted to the tuning answers without another call. Freeze it before
reading the held-out scores: `--score <file> tuning` prints the tuning split
alone.

## What it can tell apart

Two classifiers answer the same cases, and the exact two-sided sign test
compares them (alpha 0.05, power 0.8). The smallest difference it detects
depends on how many cases the better one loses:

| Independent items | 0% lost | 2.5% lost | 5% lost |
| --- | ---: | ---: | ---: |
| 68 groups | 11.4 points | 15.6 points | 18.4 points |

It counts groups, not the 80 candidates: the two halves of a minimal pair are
not independent. Read strictly, the callouts `held-50`, `62` and `64` are one item
and so are the glossaries `held-78` and `80`. That leaves 65 groups, and the limits
become 11.9, 16.1 and 19.0 points.

The last reader named more likenesses: tables with the options as columns, two lists of
stages, two tables that recommend bronze, two lists quoted in another language and two
voyages to Pylos. None repeats a tuning case. They share a layout, a subject or what the
question asks, so they stay separate. Joining all of them to those above leaves 60
groups, and limits of 12.9, 17.2 and 20.1 points.

`held-03` and `held-05` are the closest. `held-05` has a verdict row that ranks every
option. `held-03` states a preference inside a cell about weight, and `held-04` is the
same table without it. They are also the only held-out cases in which `recommended`
names an option. Both name the bronze column and neither marks it in the header, as
`tuning-03` does. So the split shows little about that question.

Fewer than 6 one-sided flips is never a difference. This holds for outcomes per
candidate, such as `shape` or the whole outcome. Questions asked of fewer
candidates detect far less: `variant`, `tone` and `contact_kind` have 10, 11
and 4 scored answers. Read those as descriptions, not as comparisons. The 54
`value_tone` answers come from 16 candidates and are not independent either.

`bun scripts/measure/detectable-difference.ts <items>` reproduces the figures.

## Scores

`score.ts` applies the shipped transforms and confidence lines
(`CONFIDENCE`, `packages/ui-sdk/src/classification/catalogue.ts`).

- **Per question**: correct answers of those labelled, and the same among
  answers at or above the question's line. `criteria_first` is read at its
  line, as the surface reads it. The slots of `value_tone_*` are pooled.
- **Swap precision**: drawn blocks of the labelled kind, of all drawn. A
  contact must also name the labelled subject.
- **Coverage**: candidates drawn, of all; and rightly drawn, of those that
  should be.
- **Wrong swaps**: blocks drawn where the labels keep the markdown or want
  another kind. Listed by case.
- **Whole outcome exact**: the block with its tones and marks is the labelled
  one, or the markdown was rightly left alone.

An unanswered case stays in every denominator.

## Running it

```sh
bun evals/922-answer-blocks/run.ts                 # list the set
bun evals/922-answer-blocks/run.ts --score <file>  # score a report or measurement
bun evals/922-answer-blocks/run.ts --blind         # texts and questions for a second labeller
```

All of these are keyless. A comparison runs through the shared
[matrix](../README.md#model-matrix) with `"issue": 922`. `--dry-run` answers
from the labels under the model name `label-stub`: it proves the requests and
the scorer, and its perfect score is not evidence about any model.
`--live-scenario` needs separate authorization.

After a deliberate change to the detector or the catalogue, check that the
labels still answer the new questions, then run `--refresh` and put the digest
it prints in `manifest.json`. The importer in `evals/results.ts` has no #922
adapter yet. The first measurement to be registered needs one.
