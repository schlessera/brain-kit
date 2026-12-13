# The chat policy panel groups other inputs by source per turn

**2026-12-13, maintainer ruling on [#5986](https://github.com/schlessera/brain-kit/issues/5986)
([decision](https://github.com/schlessera/brain-kit/issues/5986#issuecomment-7668769828)),
built by [#6025](https://github.com/schlessera/brain-kit/issues/6025).**
It supersedes one sentence of [chat-policy-overview.md](chat-policy-overview.md)
("Host list"): "An input that is not a network input is one row labelled by
its source (the epic's ruling 4)." Nothing else in that record changes.

## The problem

One row per input did not scale. Two real chats drew 23 rows reading "Gmail
content · 1 input" and 269 rows reading "Local search result · 1 input", and
nothing on a row told one input from another or said why it needed review.

## Decision

- **Grouping key: source, detector and turn.** An input with no verified host
  is drawn with every other input of its source and detector in its turn: one
  row with its count, its turn and the times it spans, for example "Gmail
  content · 23 inputs · turn 4 · 8:40–8:41 AM". Network inputs keep their
  host rows. Counts, filters, sort and paging cover these rows as they cover
  hosts.
- **The read needs no group key.** The safety read already carries each
  occurrence's `source`, `detector` and `turnId`; the client groups on them,
  and nothing new crosses the read boundary.
- **Each input stays reachable on its own.** A group's drill-in lists every
  input with its step as the transcript labels it (the tool and its main
  argument), "Show in chat" and its own Accept. The argument is drawn as
  untrusted text. One Accept for the whole group is drawn only where the host
  offers that decision ([#6023](https://github.com/schlessera/brain-kit/issues/6023)).
- **A row says why.** A search result's row names the source of its matches
  in words ("files in a workspace", "not proven inside the brain"), never only
  "Local search result".
- **Review opens the largest group** to review, not the first row.

## Rejected

- **A host-computed group id, with or without a label** (#5986's O2 and O3).
  The read already holds the key, and a label would move paths and account
  names across a boundary that withholds them.
- **Grouping by source alone.** It would merge unrelated turns into one row
  and one decision.
