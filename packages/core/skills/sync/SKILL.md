---
name: sync
description: Use when asked to sync, commit, push, or pull a brain, and for scheduled or unattended synchronization. Also use when an earlier sync left conflicts, a dirty working tree, or a stalled merge behind.
disable-model-invocation: true
compatibility: Requires git.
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


# Sync — Knowledge-Aware Brain Synchronization

`brain sync run` does the whole sync without you: it cleans and commits local changes, pulls,
merges conflicted notes by rule, pushes, and reindexes. **You handle only what it hands back:**
a conflict no rule can merge and a file it could not classify. Media is not yours to decide:
`run` leaves it untouched and counts it, and the person decides each file in hygiene review.
Brain files are knowledge, so nothing here may silently drop content.

## Autonomy — no plans, no approval

A sync is frequently unattended: on a schedule, from a container, or through an agent runner with
nobody watching. It must therefore complete on its own, and these rules override any default
cautiousness. They hold in an interactive session too — every decision below has a defined
conservative default, so there is nothing worth stopping to ask about. Media needs no decision
here either: committing a binary is permanent in git's history, so `run` never commits one, and
the person decides each file in hygiene review, not in a sync.

- **Never stop to plan.** Do not enter a plan-and-approve mode, write a plan document, or present
  a plan and wait for a go. There may be nobody to approve it — a sync that ends with "awaiting
  approval" is a failed sync.
- **Never ask questions.** No interactive prompts, no "should I…" in the output, and never one
  about a media file. Take the default, and note what was decided in the final report.
- **Conservative default everywhere:** when two resolution options exist, pick the one that keeps
  more content (union / keep-both over overwrite) and touches less state. Never delete, reset, or
  rewrite published history to make a problem go away. The CLI may replay
  unpublished local commits on `origin/main` under `sync.pull`; never resolve
  a stopped rebase by hand as part of this skill.
- **Truly unresolvable items** (binary conflicts, files over 100 KB, a stash entry `run` kept)
  are the only allowed leftovers besides media: leave them untouched and list them in the final
  report. Media stays untouched too, reported only as `report`'s count line. The only reasons to
  stop early are the ones `run` reports as `failed`.

## Step 1 — Run it

```bash
brain sync run --json
```

It prints one envelope: `{ status, reason?, steps, leftovers: { unresolved, unknown, media,
mediaPending, mediaSetAside }, judge, timings, report }`. `leftovers.media` lists the media
files with their sizes, for tools; `mediaPending` is the count `report` prints as
`Media awaiting review: N`, and `mediaSetAside` counts the files dismissed, snoozed or kept as
a permanent copy in review. Use `run`, never bare `brain sync`: bare sync is the workflow that
handed you this work, and it hands its leftovers to an agent.

`steps.pull` may report `rebased`, just like `merged` or `fast-forwarded`: remote
commits are integrated. The default `sync.pull: "rebase"` tries replaying only
unpublished commits; on any stop it aborts and falls back to the ordinary merge. It merges from the start when
both sides recorded mechanical-edit acknowledgements, so that none is lost.
Set `sync.pull: "merge"` for merge-only pulls. Existing merge/index state is
handled first, and an existing rebase is left for its owner. Conflicts this
workflow hands you are always merge conflicts: OURS is local and THEIRS remote.

- `status: "complete"` (exit 0) — pushed and reindexed. If `leftovers.unknown` is empty, print
  `report` and stop, whatever media it counts. Otherwise go to Step 3.
- `status: "needs-judgment"` (exit 3) — something only you can settle, listed in
  `leftovers.unresolved`: a conflict no rule could merge (the merge is still in progress and
  nothing was pushed), or a file holding conflict markers (left uncommitted; the rest may have
  been pushed, but never a commit that carries markers or an unmerged path). Go to Step 2.
- `status: "failed"` (exit 1) — a fetch failed, git would not merge (including a merge someone
  started by hand, which `run` never concludes), a commit or the `.gitignore` commit failed,
  post-sync failed or left the heads diverged or uncommitted dirt no leftover lists, a step threw,
  or the push was rejected three times; `reason`
  says which. Print `report`, run `git status` to show what blocks it, and stop. Do not retry,
  and do not commit, stash, abort or discard anything for the user.

What `run` already did, so you do not redo it: reconciled stash entries (dropped the ones the
tree already contains, popped clean autostashes), ignored artifacts and unmistakable secrets (`.env`,
`.env.*`, `*.key`, `*.pem`) in one `.gitignore` commit, bumped `updated` on edited notes, committed tracked changes grouped by
domain, pulled (unioning the derived caches and finishing any merge an earlier sync left
behind), merged every conflicted note by the strategy table below, pushed, and ran
`post-sync`. Each key under `steps` (`stash`, `assess`, `commit`, `pull`, `resolve`, `conclude`,
`push`, `postSync`) is an array of that verb's envelopes in run order, since a step can run
more than once. When a merge was pending at the start, `steps.assess[0]` is only
`{ skipped: "…" }`: the pull finished that merge first, and local work was committed after it.
A push with nothing to send is `{ status: "up-to-date" }`.

## Step 2 — Conflicts `run` could not merge

`leftovers.unresolved` lists each one as `{ path, strategy, reason }`. The reason says why:
`code-merge` (code, config, exact `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` basenames at any depth), a binary side, a side over 100 KB,
markdown that does not parse, or a file that holds conflict markers (never committed or pushed;
remove the markers, then run again). Every other conflicted file is already merged and staged.

```bash
brain sync conflicts --json
```

This prints BASE, OURS and THEIRS for every file still unmerged. For each one:

- **code-merge** — compare BASE→OURS and BASE→THEIRS, combine the changes that do not overlap,
  and use engineering judgment where they conflict in meaning. Write the result.
- **markdown that did not parse** — merge it by hand with the strategy its `strategy` field
  names (table below). Keep every fact from both sides.
- **binary or over 100 KB** — do not merge it. Leave it unmerged, report it, and stop: the
  push waits for a human.

Then `git add <file>` for each file you wrote, and finish the merge:

```bash
brain sync conclude --json
```

`outcome: "committed"` concludes a merge; `outcome: "unstaged"` means the conflict came from a
stash pop, whose resolution is now an ordinary working-tree change. Either way, go back to
Step 1 and run `brain sync run --json` again: it commits what is left, pushes and reindexes.
`outcome: "unresolved"` means a path is still unmerged — resolve it first.

## Step 3 — Leftover files

**UNKNOWN** (`leftovers.unknown`) — a file `assess` could not classify, and that the Jev judge
(when `TYPESAFE_API_KEY` is set) did not decide with enough confidence. A file whose name only
looks like a secret (`credentials*`, `*_token*`, `*_secret*`, `*.secret`) lands here too, never
sent to the judge and never ignored automatically. Read it.

- A real secret → append its exact path to `.gitignore`, commit `.gitignore` alone, and warn
  the user.

- Generated output, an export, a scratch log, test data → it is an artifact. Append its exact
  path to `.gitignore` and commit `.gitignore` alone:
  `git commit --only -m "Ignore generated artifacts and secrets" -- .gitignore`.
  Never delete the file.
- Something the owner wrote or deliberately kept → commit it:
  `git commit --only -m "Add <domain>: <title>" -- <path>`.

**MEDIA / LARGE** — a binary (image, PDF, audio, video, office file) or any file over
`media.maxTrackedBytes`. Git keeps every version forever, so it is never yours to decide, and
never a question: leave every media file untouched (not staged, not deleted, not ignored),
whether someone is there or not. `report` already counts them in one line,
`Media awaiting review: N`, with what is set aside and kept, and names no file; repeat that line,
and do not list the files. Each one is a finding in hygiene review (Actions), where the person
chooses, with a preview and an Undo:

- **Persist here** — track the file where it is, with an exact `media.track` entry (or a broader
  rule they approve with its matches); the next sync commits it.
- **Move to a final location…** — move it and update the notes that link to it; the next sync
  commits it there if that folder is tracked.
- **Keep a permanent copy…** — for a file a conversation linked in the scratch area: copy it to a
  tracked place, keeping the original where the conversation finds it.
- **Delete…** — remove it.
- **Leave pending** — skip it for the rest of this review; it still counts.

Git never persists a file `media.ignore` or `.gitignore` ignores, nor anything in the scratch
area: the next sync leaves them uncommitted. A `media.track` glob records a standing "track" and
a `media.ignore` glob a standing "ignore"; files they match never come back as media awaiting
review.

If you committed anything in this step, run `brain sync run --json` once more to push it and
reindex.

## Commit messages

`run` writes commit messages from a template: `<Verb> <domain>: <title>, <title> (+N more)`,
with one `- <status> <path>` line per file in the body. That is always acceptable. When there
are local changes and you want messages that say why, do this **before Step 1**, so the changes
are committed with your messages and `run` finds nothing left to commit:

```bash
plan="$(mktemp)"                           # outside the brain, so it is never committed
brain sync commit --plan > "$plan"          # prints the plan as JSON; changes nothing
# edit the subject and body of each commit in "$plan"
brain sync commit --plan-file "$plan"       # applies it; files are re-checked
```

The plan's files are re-validated against what `assess` classes as TRACK, so a plan cannot
commit a file the sync would not. Keep the grouping; change only the messages.

## How `run` merged each conflict

Report each resolution from `steps.resolve[].resolved[]`: its `path`, its `strategy`, and its
`notes` — one line per choice that was not a plain three-way merge. `extraFiles` names a
`-remote.md` copy keep-both wrote, and `deleted` says the merge removed the file. The derived
caches appear under `skipped`, because `pull` already merged them. `decisions` counts how many
passage choices Jev made and how many took the default. The strategy comes from what the file
*is*, first match wins:

| File kind | Strategy |
|---|---|
| sidecar caches (`.brain-cache/contexts.jsonl`, `.brain-cache/assets.jsonl`, and an older clone's root-level `.context-cache.jsonl` / `.asset-cache.jsonl`) | **cache-union** (done by `pull`) |
| not markdown, or exact `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` basename at any depth | **code-merge** (left to you) |
| a type with `mergeStrategy` in the taxonomy | that strategy |
| any `_index.md` | **table-union** |
| a document with a `Timeline` heading | **timeline-append** |
| any other `.md` | **synthesize** |

The core types set their own: `identity` is **latest-wins-additive**, `note` (the inbox) is
**keep-both**, `index` is **table-union**.

**Frontmatter (all `.md`):** a field only one side changed takes that side. Both changed:
`updated` = latest, `created` = earliest, `tags` = union, sorted, deduped, `status` = THEIRS when
OURS left it alone, anything else = OURS. A field only one side added is kept.
**synthesize** — sections and blocks merge three-way; a section either side added is kept. A
passage both sides changed is a judgment: Jev may call it the same fact (keep ours) or one side a
correction of the other (keep that side); otherwise both are kept, newer first. The output is
always verbatim blocks from the two sides, never new text.
**table-union** — rows keyed by their first cell; a row both sides changed goes to its later
`Updated` date, else to a judgment as above. OURS' header, OURS' rows in order, then THEIRS' new
rows.
**timeline-append** — timeline entries merged by date, exact duplicates dropped, both kept when
the same date has differing text; other sections as synthesize.
**keep-both** — if BASE differs from both, OURS stays in place and THEIRS is saved beside it as
`<name>-remote.md`; if only one side changed, that side.
**latest-wins-additive** — per section, the side with the later `updated`, plus any section
either side added.

## Report

Report tersely, from `report` and what you did after it: commits created (one line each),
conflicts resolved (strategy and a short description each, and which ones you merged by hand),
index status, final sync status, every leftover with its reason, and `report`'s
`Media awaiting review` line as it stands, without naming a media file.

## Notes

- **Never** use `git reset --hard`, `git checkout -- .`, `git stash clear`, or other destructive
  commands. If something goes wrong, stop and tell the user.
- A sync with nothing to do reports "Already in sync"; it makes no empty commits.
- `updated` reflects when content last meaningfully changed: `run` bumps it only for edited
  notes whose body changed, never for merge results. Do not bump it by hand for a merge.
- `brain sync` with no verb runs `brain sync run` itself, prints its report, and starts this
  skill only when the run needs judgment or left unknown files; media alone never starts it
  (the report counts it as `Media awaiting review: N` for hygiene review). You may therefore
  find local changes already committed and a merge already in progress; Step 1 picks up from
  there.

## CLI it relies on

- `brain sync run` — the whole sync, deterministically. Its steps also run on their own:
  `assess [--fix]`, `commit [--plan | --plan-file <path>]`, `stash [--dry-run]`, `pull`,
  `resolve`, `conclude`, `push`, `post-sync`.
- `brain sync conflicts` — BASE, OURS and THEIRS for each file still unmerged.
- `git` — `git add` after a hand merge, and `git commit --only` for a leftover you decided.
