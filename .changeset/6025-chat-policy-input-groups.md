---
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

Group the chat policy panel's inputs that are not network inputs by source,
detector and turn (#6025). One row now reads, for example, "Gmail content ·
23 inputs · turn 4 · 8:40–8:41 AM", where each input used to be a row of its
own; network inputs keep their host rows. Counts, filters, sort and paging
cover these rows as they cover hosts, and the band's Review opens the largest
group to review. A search result's row names the source of its matches in
words ("Search result · files in a workspace", "… · not proven inside the
brain"), never only "Local search result". A group's drill-in lists every
input with the step that read it, as the transcript labels it (the tool and
its main argument, such as the search pattern and path or the Gmail call),
"Show in chat" and its own Accept. In the kit, `PolicyOccurrence` gains
`step` (the tool, and its argument drawn verbatim as `UntrustedText` code)
and `accept` (an Accept beside Show), with stories and baselines for both
drill-in states.
