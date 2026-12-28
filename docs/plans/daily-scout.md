# A daily scout for the voyage home

Proposal for [#3017](https://github.com/schlessera/brain-kit/issues/3017).
At 06:40 Odysseus has twenty minutes before the tide turns. An exhibit on
navigation can wait. A notice closing the east bar changes how he launches.
The scout should give him enough evidence to make that distinction himself.

## What the owner gets

Offer **one dated edition with zero to three items** per day in the schedule's
zone. Link it from the morning digest after the existing facts and schedule
([screen precedent](../../packages/ui-kit/stories/screens/MorningDigest.stories.tsx)).
Open the edition in authenticated Activity detail. The digest story illustrates
the placement, it does not establish a deployed route. A retry or second client
sees the same edition. Dismissing an item leaves its slot empty. Yesterday's
items never roll forward as an unread count.

Three gives the launch, a last safety check and one less urgent opportunity
room to coexist. One would lose the safety check, while five admits a false
positive in both leading lists below. This is a proposed attention budget.
The epic's eight useful items out of ten illustrates selectivity, without
establishing a quota or measuring actual actions.

A standing queue or a separate feed screen would make every missed day a debt.
Keep [Actions](../decisions/action-notifications.md) for actual decisions. An
optional completion notice follows the [schedule](../decisions/scheduled-tasks.md)
and reveals no item text. Leave [the mechanical briefing](../decisions/interpreted-briefing.md)
independent of network and inference. On a quiet day say “No new items”.
If a source failed, identify the gap even on an empty day. If judgment failed,
say the edition is unavailable. Neither failure proves the world was quiet.

Each item shows its source, what changed, the owner's reason to care and a
next step. **Open** follows the cited source on request. **Save** creates
a Markdown note with attribution. **Attach** saves or reuses the note and
links it to an owner-selected project. **Dismiss** records the item revision
in editable Markdown. Both save and dismiss suppress repeats after a reindex.
Offer **Less like this** separately to confirm an explicit topic exclusion.
A single dismissal says nothing about the whole subject. Index-only preferences
would disappear with a rebuild. Opens and silence convey no preference.

For an eligible discussion, **Draft reply** would pass a private opportunity
to [channels](https://github.com/schlessera/brain-kit/issues/3018) on request.
Proposed handoff data are the original public reference and revision,
attributed excerpt, destination, optional draft text and a stable opportunity
ID. Keep private focus and project notes out. A duplicate request reopens the
draft. Channels checks current platform permission and owns any subsequent
Action and effect approval. Keep the option unavailable until both epics agree
and a permitted route exists. The scout has no publishing capability.

## From evidence to three items

1. **Code** reads only approved sources under their terms and the
   [robots policy](../decisions/scraping-politeness.md). Preserve source,
   retrieval time, original identity and revision. Treat fetched text as
   [untrusted](../decisions/governed-writable-workers.md#untrusted-input-g6)
   even from a credible publisher. It cannot grant permissions or call tools.
2. **Code** normalises identifiers, collapses syndicated copies of the same
   revision and checks retained notes, dismissals and exclusions before scoring.
   Keep the original attribution. Prefer exact evidence over fuzzy title
   merging, which can hide a correction. The jobs module illustrates that
   trade-off (`computeFingerprint`, `packages/module-jobs/src/dedup.ts`).
3. **Judgment** compares remaining evidence with current focus, active projects,
   open questions and known facts. Ask what is new, what it changes, why this
   source can support it and what the owner could do. A paraphrase adds nothing.
   A quoted warning in a drill is different from a live closure. Withhold an
   unsupported or uncertain match. Return the item ID, supporting references,
   reason, suggested next step and urgency band. No effects or tools.
4. **Code** rejects unknown IDs, missing support and invalid responses, orders
   accepted items by urgency then stable identity, and stops at three. Never
   fill missing places from unjudged items. Render original source details and
   counts directly. The comparison below tests ranking strategies for step 3,
   without exercising live acquisition, semantic validation or delivery.

## A reproducible comparison

[The fixture](../../experiments/daily-scout/day.ts) fixes the morning of
2026-07-12 on Ogygia. It supplies the small brain, fourteen observations,
a separate reasoned scoring key and twelve separate training phrases.
Worth showing means a credible new fact or opportunity relevant to the voyage
with a concrete next step. Four qualify. All arms first drop B (saved),
E (syndicated copy of D), F (dismissed) and I (unverified). The fixture
supplies original bulletin IDs in arrival order and a source allowlist.
These stand in for identity and provenance checks.

[The comparison](../../experiments/daily-scout/compare.ts) ranks positive
scores, breaking ties by observation ID. Precision at k is the number of
worthwhile items in the first k divided by k. Empty slots earn no credit.
The first three columns show sensitivity to the cap on the same day.

| Method | P@1 | P@3 | P@5 | First five IDs in order |
| --- | --- | --- | --- | --- |
| Distinct focus keyword hits | 0/1 | 1/3 | 2/5 | A H D G L |
| Local naive Bayes | 1/1 | 3/3 | 4/5 | D C K G H |
| Scripted agent judgments | 1/1 | 3/3 | 4/5 | D C G L K |

The keyword baseline adapts the literal matching idea from
[`scoreJob`](../../packages/module-jobs/src/score.ts) to voyage terms.
An exhibit and a drill beat a real diversion. The cheap classifier uses
multinomial word counts with equal priors, add-one smoothing and positive
log odds. It learns from six useful and six irrelevant examples. It rates
the pilots' request K above the landing marker G. The deterministic agent
stub replays authored urgency bands and reasons. It prefers G, then mistakes
a restatement of the sailing directions L for news. Only the scorer reads
the day labels.

**Carry the local classifier forward as the baseline.** It matched the
scripted shortlist's precision without inference. It also missed the open
landing question at three. Test contextual judgment against that failure
before committing to a provider. The [job-fit](../decisions/job-fit.md)
and [triage](../decisions/triage-classifier.md) results motivate testing
context and abstention, but neither establishes scout accuracy. One authored
day, overlapping vocabulary and a hand-written stub give no estimate of
model performance, reader behaviour or cost. A deployment choice would need
fresh, independently labelled days including quiet days, corrections and
conflicting reports. Compare actual usefulness and coverage as well as P@3.

```sh
bun experiments/daily-scout/compare.ts
bun run test experiments/daily-scout/compare.test.ts
```

## The classifier's edition

The three items are D, C and K in rank order. On a phone, More opens the
item's remaining actions. The final menu shows the proposed handoff.

**320 px**

```text
This morning       12 Jul 2026
Scout                    06:40

1  East bar closed until noon
   Harbour
   For the 07:00 launch, use
   the west channel.
   [Open] [Save] [More]

2  Wet flax slips
   Sail loft
   Before launch, check the
   steering oar lashing.
   [Open] [Save] [More]

3  Pilots ask for drift reports
   Pilots
   Sailing alone? Log drift on
   first watch. Reply tomorrow.
   [Open] [Save] [More]
   +-------------------------+
   | Attach to project       |
   | Draft reply             |
   | Dismiss                 |
   | Less like this          |
   +-------------------------+
```

**Desktop**

```text
This morning  /  Scout                                 12 Jul 2026   06:40

1  East bar closed until noon     Harbour
   Use the west channel for the 07:00 launch.     Open  Save  Attach  Dismiss

2  Wet flax slips                 Sail loft
   Check the steering oar lashing before launch. Open  Save  Attach  Dismiss

3  Pilots ask for drift reports   Pilots
   Log drift on your first solo watch. Reply tomorrow.
                                     Open  Save  Attach  Draft reply  Dismiss
```

## Whose interests count

For [#6633](https://github.com/schlessera/brain-kit/issues/6633), combine
**owner-selected context with explicit corrections**. Inferring from every
frequent tag would make Troy a priority long after departure. Requiring a
separate document for every interest would make Odysseus copy his sailing
plan whenever it changes. Instead, ask which existing documents and open
questions to follow and let the owner keep exceptions in editable Markdown.
The file names and taxonomy belong to the owner.

Resolve the configured focus as the [briefing](../../packages/core/src/cli/commands/briefing.ts)
does. Its `focusWarnings` identifies stale evidence. The index can suggest
neighbours (`focusLinkedDocuments`, `packages/core/src/lib/briefing-reads.ts`),
but a link supplies neither the current status nor permission to read the
target. Check the actual, approved files. At setup, show the candidate paths,
which passages would be used, the inference audience and what to change.
A new link outside the approved scope waits for fresh consent.

| Owner evidence on 12 July | Proposed consequence |
| --- | --- |
| Focus lists a 07:00 departure and the active voyage asks about landfall. | D changes the departure route. G answers the question. Cite the passage that made each relevant. |
| Focus is missing, overdue or superseded by a later correction. | Omit that signal and explain the gap. A separately authorised, current voyage question can still support G. With no valid scope, ask for a selection before fetching. |
| The raft build is complete. | Ignore J's timber advice. C still matters to the independent launch check. |
| The owner follows pilot requests but explicitly mutes requests for drift reports. | The narrower exclusion suppresses K. Even an explicit include cannot cancel a matching exclusion until the owner removes it. Show both rules for correction. |
| Preference records are unreadable or ambiguous. | Withhold affected matches. If the affected scope is unknown, pause the scout and show the reason. Never infer consent from a missing record. |

An owner saving D keeps the attributed fact and its revision. On the next
run another copy E drops out. Dismissing K hides that request, while a
separate confirmed exclusion hides other drift requests too. Removing the
exclusion restores eligibility for new requests, leaving K dismissed. A
revised notice reopening the bar is eligible on its changed evidence. L's
new revision repeats saved advice and should still lose on novelty. Rebuild
the lookup from the retained notes and corrections after discarding the
index. This trace specifies the intended judgment. The stub's L error shows
why revision matching alone cannot deliver it.

Keep matching local where possible. Send a source only a reviewed public
request, never a project title or an automatically extracted question.
Remote judgment would need a separately disclosed inference audience and
a bounded selection of approved passages. Retain the source's untrusted
provenance on a save. Quoted text, model output and imported metadata cannot
author preference rules or widen access. Any new selection applies on a
subsequent run, preserving [provider history](../decisions/provider-history.md).
