---
name: content-hygiene
description: Use for a recurring sweep over a brain's content, including scheduled and unattended runs — checking for stale, contradictory, or silently edited documents. Safe to run repeatedly — it fixes only what is mechanically certain and logs the rest as deduplicated issues for a human to judge.
---

## Hosted turns and terminal use

In a hosted turn, use `brain_add`, `brain_update`, and `brain_archive`
(Claude: `mcp__brain-ui__brain_add`, `mcp__brain-ui__brain_update`, and
`mcp__brain-ui__brain_archive`) for capture, append/frontmatter updates and
archiving. Read `brain_read_base` (`mcp__brain-ui__brain_read_base` on Claude)
before updating or archiving and pass its `expectedBaseHash`. Archive retains
its existing confirmation; voice cannot archive or grant by speech.

For another permitted Markdown change, use `write_file`, `edit_file`, or
`apply_staged_changes` (Claude: the corresponding `mcp__brain-ui__` name),
naming exact files, proposed content and base hashes. Never submit a command
for server replay. For note assimilation, capture the reviewed content with
`brain_add` and archive the source only after capture succeeds and the existing
archive approval permits it. The server indexes successful applications.

The CLI examples below are for a writable terminal brain. A CLI write in a
read-only hosted worker refuses visibly; it is not staged or replayed. Operations
on configuration, skills, assets, git or other unsupported file kinds require a
writable terminal. Do not substitute a shell write when a hosted tool refuses.


# Content Hygiene

Systematic, idempotent scan over the brain. Detects stale and conflicting content, auto-fixes
only when the truth is mechanically clear, and logs everything else into `context/hygiene/` with
stable IDs so re-runs never duplicate and never drift.

**This skill orchestrates; the CLI detects and keeps the log.** `brain hygiene reconcile` refreshes
the index, runs every mechanical detection (`brain audit`'s checks, `brain validate`'s corpus
checks, silent edits, the index table diff), joins reports of one problem into one finding with its
stable ID, applies the open/snoozed/dismissed/resolved state machine and writes `context/hygiene/`
without churn. The agent does what needs judgment: canonical conflicts, and
whether a canonical fragment can be replaced safely.

## Input

None. Optional flag in the user message: `--dry-run` (detect and report; no brain content is
written: no fixes, and nothing under `context/hygiene/`. The index is still refreshed, and the
candidate file goes to the scratch area, `.brain/scratch/`, as on any run).

Work the phases in order. Be conservative: if a fix is not clearly warranted, log it instead.

## Phase 1 — Detect

```bash
brain hygiene reconcile --dry-run --json
brain hygiene list --json
```

The first refreshes the index and reports every mechanically detected issue under `detected`
(`id`, `category`, `path`, `message`), writing no log file. The second is the log as it stands, by
state. If either fails, stop and report.

## Phase 2 — Canonical-source conflicts

Read the canonical files and propagation rules **from config** — do not hardcode paths:

```bash
brain config check
```

Use `taxonomy.canonical` (e.g. `identity`, `currentFocus`) as the canonical anchors and
`taxonomy.propagation` (source → derivative globs) for derivation drift. **If a canonical entry is
unset, skip that check** — a fresh brain may declare none, and that is normal, not an error.

**Keyed facts are checked by the CLI.** For every fact in `taxonomy.facts`, `brain audit --json`
already reports each document that restates it with another value, as a `fact-drift` issue
(`message: "<key>: found <x>, canonical <y>"`). Take those issues as they are: log each one, do not
re-derive them, and do not rewrite the text. A historical piece that is right to state an old value
lists the key under `facts_ignore:` in its frontmatter.

The judgment pass below is only for canonical files whose frontmatter has **no** `facts:` map.
For each such file:
1. Extract short structured anchor facts: dates (`YYYY-MM-DD` or `Month YYYY`), role/title strings,
   named statuses, employer/organization names.
2. Search secondary files (all `.md` outside the inbox, archived content, and `context/hygiene/`)
   for the same subject with a diverging value.
3. Only emit a `conflict` when: the diverging text is a short structured fact (not prose), both
   files cover the same subject, and the canonical was updated **after** the secondary file.

Be conservative: when the recency gap is small (<7 days) or the texts are paraphrases rather than
contradictions, log nothing.

Collect each conflict as a candidate for Phase 4:
`{ "category": "conflict", "path": "<the secondary file>", "evidence": "<the canonical fact text>",
"message": "<what diverges, and from which canonical file>" }`.

## Phase 3 — Apply moderate auto-fixes

Run the mechanical preview even when Phase 1 reported no issues. It checks reversed dates
and hand-authored index rows where only Status diverges besides the freshness date.

```bash
brain hygiene mechanical --dry-run --json
```

With a user dry run, stop at the preview. Otherwise, when there are proposals, use
`brain hygiene mechanical --apply --expect-preview <previewToken> --json` with that
preview's token in a writable terminal brain. Keep only proposals whose paths appear in
`applied` as Phase 4 fixes. Include the returned `manual` findings in Phase 4.
Report a refusal or interrupted batch, including any paths already applied, and stop.
Never perform these date or table repairs by hand, including unsupported rows,
wiki links or generated tables. A hosted refusal does not authorize another write path.

**Canonical conflict, gap >30 days, structured fact** — replace the contradicting fragment in
the older file with the canonical version verbatim and bump that file's `updated` to today. Only
when the diverging text is ≤2 lines and the canonical text is obviously substitutable in
context. Skip the inbox directory, archived paths, `status: archived`, `context/hygiene/` and
generated regions. Record each such fix as `{ "path", "fix" }`. If unsure, log instead.

**Log-only (never auto-fix):** staleness past threshold, TODO/VERIFY markers, broken links, propagation/derivative
drift, `fact-drift` from `brain audit` (never rewrite the restated value), silent edits, orphans, type/directory mismatches, conflicts with no canonical or a recency
gap <30 days, and anything ambiguous.

With `--dry-run`, apply none.

## Phase 4 — Record the log

First drop from the Phase 2 conflicts every one a Phase 3 fix cleared, and any other that no
longer holds when you re-read both files: the CLI cannot detect a conflict itself, so a conflict
it is handed stays open. Then write two JSON arrays (`[]` when empty):

- `.brain/scratch/hygiene-extra.json`: the conflicts still present and the mechanical preview’s unhandled `manual` entries.
- `.brain/scratch/hygiene-fixed.json`: the Phase 3 fixes, e.g.
  `[{ "path": "work/_index.md", "fix": "Alpha row status active → paused" }]`.

```bash
brain hygiene reconcile --extra .brain/scratch/hygiene-extra.json \
  --fixed .brain/scratch/hygiene-fixed.json --json
```

With `--dry-run`, there are no fixes: pass `--dry-run` and leave out `--fixed`. It computes the
same and writes no log file.

This detects again, so issues your fixes cleared are resolved, and then matches everything
against the log by ID:

| Existing state | Detected now? | Action |
|---|---|---|
| (none) | yes | add to open |
| open | yes | update last seen, keep in open |
| open | no | move to resolved (`resolved-by: auto-disappeared`) |
| snoozed (not due) | yes, evidence changed | move to open (`invalidated: …`) |
| snoozed (not due) | otherwise | leave snoozed |
| snoozed (due) | yes | move back to open |
| snoozed (due) | no | move to resolved (`auto-disappeared`) |
| dismissed | yes, evidence changed | move to open (`invalidated: …`) |
| dismissed | yes, unchanged | leave dismissed |
| dismissed | no | move to resolved (`auto-disappeared`) |
| resolved | yes | re-open (`reopened: today (was resolved-by: <prev>)`) |
| resolved | no | leave resolved |

Only the owner dismisses or snoozes, through `brain hygiene dismiss` / `snooze`, which record
the evidence fingerprint the decision applies to. Never dismiss or snooze on the owner's behalf in
this skill, and never move an entry to `resolved.md` to hide it: reconcile reopens anything still
detected.

It writes a file only when its content changes, and `last-run.md` only when an issue changed
state or `--fixed` names a fix (it lists them under "Auto-fixes applied this run"), so a run that
changes nothing leaves no diff. It keeps `resolved.md` to the newest 200 entries, and any section
of the log it does not own (your own notes) as written. The log's own files are never detected as
issues. If a check cannot run (a module's check throws, or `fact-drift` cannot read a canonical
file), `failedChecks` names it and no entry is resolved unless it was detected again; report it. If a log file cannot be parsed safely (its
frontmatter is broken, say), reconcile exits non-zero and writes nothing: stop and report.

**Stable IDs** are `{category}-{shortpath}-{hash4}`: `shortpath` is the last two path segments,
extension dropped, lowercased, with every run of characters outside `a-z0-9_-` (`/` and `.`
included) turned into one `-`; `hash4` is the first 4 hex characters of a SHA-1 over
`{category}|{path}|{evidence}`. The evidence is the smallest stable piece for the category:
staleness → the document's type; conflict → the canonical fact text you gave; index-lag → the
row's first cell (the whole-file audit finding: the index path); propagation, silent-edit,
orphan and stale-draft → the file path; todo and verify → empty (one per document and kind,
so a marker added or resolved keeps the ID); broken-link → the link target, one finding whether
audit, validation or both report it; required-field → the field name (validation's other
categories are listed in `docs/decisions/hygiene-review.md`); type-mismatch → the type
name; budget → the canonical key; past-date → the date and the line's text; fact-drift →
`{key}={found}`, so the ID holds while the document keeps the same wrong value; repeated-text →
the paragraph's excerpt; module-hygiene → the module's name; mechanical-review → the refusal reason
(used only when no existing detector covers the problem, such as unrepairable
reversed dates or combined date-and-table edits; lagging rows reuse
`index-lag` with the row's first cell, and validation-covered frontmatter,
missing `created`/`updated` and invalid `status` issues reuse `frontmatter`,
`required-field` and `invalid-field` so `--extra` joins them into one finding
and respects dismissals); review-overdue and tag-noise →
empty; any other category (a module's) → its message.

## Phase 5 — Report

Print a terse summary from the Phase 4 output and your fixes:

```
content-hygiene complete
  auto-fixed: N   new open: {opened}   reopened: {reopened}
  resolved: {resolved} (auto-disappeared)   still open: {stillOpen}   snoozed: {snoozed}
```

If nothing changed (`changedFiles` empty and no fixes), print one line:
`content-hygiene: no changes (N issues still open)`. If `--dry-run`, prefix `[DRY-RUN]` and add
`(no content written)`.

## Notes

- **Conservative by default** — when ambiguous, log instead of fix.
- **Derivative regeneration is never automated** — findings that require content changes remain logged for review.
- Enabled `hygiene.propagation` adds a CLI-owned freshness prepass to normal
  reconciliation: complete sources plus their diff, the owner's confidence
  floor and optional veto-only cross-checks. A matching separate Markdown
  receipt can clear a still-current finding without changing document dates.
  Missing context, unknown judgments and every failed gate remain for review.
  The skill never enables this setting or relaxes its policy on the owner's behalf.
- **No interactive prompts** — runs to completion without user input, so it can be scheduled.
- **Respects manual moves** — if the user moves an issue between files or edits `until:` dates by
  hand, `brain hygiene reconcile` matches by ID and keeps those decisions.
- **`updated` discipline** — bumped only on files whose content actually changed; the skill must
  not churn timestamps just by running.
- **Failure mode** — if any command fails (e.g. `brain hygiene reconcile` exits non-zero), stop and
  report; never write partial state.
- The deterministic `brain audit --fix` suggestion report is separate and is **not** invoked here.
  It calls no provider, applies nothing, and its repair metadata grants no execution permission.

## CLI it relies on

- `brain hygiene reconcile [--extra <file.json>] [--fixed <file.json>] [--dry-run] --json` —
  refresh the index, detect, and reconcile the log.
- `brain hygiene list [--state open|snoozed|dismissed|resolved] --json` — the log as it stands.
- `brain hygiene dismiss|snooze <id> --expect-fingerprint <fp> …` — the owner's dispositions; not
  called by this skill.
- `brain config check` — read `taxonomy.canonical` and `taxonomy.propagation`.
