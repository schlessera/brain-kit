# Session evidence file

A session evidence file holds what this server still retains about one chat
session: its native transcript and its Activity records. It is for debugging
and review. It is not a replay, and it does not claim that the session's
content is free of secrets.

The file is newline-delimited JSON (`application/x-ndjson`), written in one
pass over each source. The same stored bytes always give the same file.

## What the file holds

The first line is the header:

```json
{"format":"brain-session-evidence","version":1,"exclusions":1,"sessionId":"…","backend":"claude","sources":[{"source":"transcript","kind":"claude-jsonl","role":"primary"},{"source":"activity","role":"secondary"}]}
```

`version` covers the record shapes and `exclusions` the exclusion rules. Every
line after it is one record with a `seq` that starts at 1 and has no gaps. The
order is:

1. the transcript, in stored order
2. each Activity run: its spans, each followed by its events
3. a `turn_rollup` for each run whose detail was pruned
4. `branches`, for Pi sessions only
5. `coverage`, always the last line

| Record | Meaning |
| --- | --- |
| `session` | The Pi session header. Its working directory is left out. |
| `user_message`, `assistant_text` | Text as stored. |
| `tool_call`, `tool_result` | Joined by `callId`, never merged. |
| `response` | One model response: model, stop reason and usage. |
| `failure` | A model request that failed, with the message the runtime stored. |
| `shell` | A command the user ran in Pi. |
| `summary`, `compaction` | A summary is marked `writtenBy: "model"`. It is not evidence of the turns it describes. |
| `runtime` | A change of model or thinking level. |
| `context_edit` | Which entry Pi removed from the model's context. |
| `reasoning_omitted`, `omitted` | Something was here and is left out, with the reason and, where known, its size. |
| `activity_span`, `activity_event`, `turn_rollup` | Activity's own account. It can repeat what the transcript says and never replaces it. |

`sourceId` and `parentId` are the stored ids, whatever their length. Parent
links let a reader rebuild branches: for a Pi session, `branches.activeSeqs`
lists the ranges of `seq` on the active branch. Membership is matched by a
128-bit digest of each id. When it cannot be worked out, `branches.status` is
`unknown` with a reason (`index-limit`, `duplicate-id` or `cycle`) and every
record is still in the file.

An Activity value is written as stored. When its stored type is not the one its
column declares, it is wrapped as `{"storedAs":"blob","value":"…"}` (a blob is
base64) and counted in `coverage.activity.typeAnomalies`. Stored text that is
not valid UTF-8 is wrapped as
`{"storedAs":"text","encoding":"base64","value":"…"}`. A transcript line that
is not valid UTF-8 JSON is not written; it is counted as a `record-unsupported`
gap.

## What is left out

Exclusion rules, version 1:

1. **Credential fields.** The value of an object key that names a credential,
   such as `token`, `password`, `authorization` or `apiKey`, becomes
   `{"excluded":"credential-field"}` at any depth. The key stays.
2. **Credential and settings files.** The result of any tool call that names one
   becomes `{"excluded":"config-path","bytes":n}`. These are `.env`, `.env.*`,
   `*.key`, `*.pem`, `auth.json`, `credentials*`, `.credentials*`,
   `.claude.json`, `.mcp.json`, `brain.config.*`, anything under `.claude/` or
   `.pi/`, and the [settings places of this host](#settings-places). Names are
   compared without regard to case or to how an accented letter is composed. The
   arguments that count are `path`, `paths`, `file_path`, `filePath`,
   `notebook_path` and `uri`, at any depth. A `file:` address counts as the path
   it stands for.
3. **Results that cannot be checked.** A result becomes
   `{"excluded":"unverifiable-call","bytes":n}` when its call is missing or was
   cut off, has a tool name longer than 256 characters, names more than 64
   paths, or names a path longer than 4 KiB. Tools that return file content
   must also show which file it was:
   - A file reader (`read_file`, `brain_read`, `brain_read_base`,
     `brain_read_many`, `Read`, any other `read_*`, `LSP`) must name a path.
     `read_attachment` names only an id, so its result is always left out.
   - A search that returns lines (`grep`, or `Grep` with `output_mode: content`)
     can quote any file below its path, so its result is always left out. `Grep`
     that lists only names or counts is kept.
   - An edit or write must name a path, because its answer can quote the file.

   Activity keeps the first 4 KiB of a call's input, so a longer one is cut off
   there even when the transcript has it whole. Then Activity's copy of the
   result is left out and the transcript's can stay. Two kinds of call need not
   be whole: `Bash`, which takes a command and no path, and the runtimes' own
   edits, once their one path was seen. The file prefers leaving out a
   harmless result to exporting an unchecked one.
4. **Runtime configuration entries** are counted, without content.
5. **Recorded thinking** is counted and its position kept. The text is never
   written.
6. **Images and other binary attachments** are counted with their size.
7. **Principals.** Activity's account columns are never read into the file.

### Settings places

The server works these out when it starts. For a folder, everything in it
counts. A place reached through a link counts under both paths.

| Place | Where |
| --- | --- |
| Web-search settings | `web-search.json` in `PI_CODING_AGENT_DIR`, `XDG_CONFIG_HOME/pi` or `~/.pi` |
| Pi's home | the folder `PI_CODING_AGENT_DIR` names, and `~/.pi` |
| Claude's home | the folder `CLAUDE_CONFIG_DIR` names, and `~/.claude` |
| Claude's managed settings | `/etc/claude-code` |
| The inbox token | the file `BRAIN_UI_INBOX_POKE_TOKEN_FILE` names |
| Module settings | the brain's `settings/` folder, whose values override `brain.config.*` |
| Credential homes | the folders `BRAIN_UI_GOOGLE_HOME` and `BRAIN_UI_SECRETS_HOME` name, and `~/.local/share/brain/google` |
| Copies made for a turn | the module settings in a worker's data tree, a worker's own Claude and Pi folders, its `XDG_CONFIG_HOME`, and the web-search process's folder |

Claude's home also holds its auto-memory and saved tool output, so results that
read those are left out too. A saved output can repeat a file rule 2 withheld.

A relative path starts from the brain. One that climbs out of it with `..`
counts when it could enter a settings folder, because a turn can run in a copy
of the brain elsewhere. For a settings file, any path that could end at it counts.

What these rules do not cover:

- A link inside the brain that leads to a settings file under another name. Paths
  are compared as they are written; the export opens none of them.
- A shell command can print a secret, for example `env` or `cat .env`. Rules 2
  and 3 look at named paths, not at commands.
- A brain search or briefing can quote an indexed document, whatever its name.
- A later message or tool result can repeat what an earlier one held.
- The input of a write or edit is exported, also for a file that rule 2 names.
- Text the host added to a user message is part of that message and is exported.

## Coverage

`coverage.retained` is `all-supported` only when nothing was left out and no
gap was found. Otherwise it is `partial`, and the rest of the record says why:

- `omissions` counts what was left out, by reason.
- `gaps` counts records that could not be read (`record-unsupported`), Pi
  parents that are missing (`broken-parent`) and Activity detail the server
  already pruned (`activity-pruned`). `gaps.list` holds the first 1,000
  positions; `listComplete` says whether that is all of them.
- `cutoff.storedBytes` is where the transcript ended when the read began.
  Later messages are not in the file.
- `trailingPartial` is true when the last line was still being written.
- `subordinateFiles` counts transcripts of subagents that the session owns and
  the file does not hold.
- `concurrentEdits` is always `not-detected`: a change to bytes that were
  already read is not noticed. Broken Claude parent links are not checked.

## Limits

A preparation runs under four limits, and exceeding one refuses the whole export.
Nothing is shortened to fit.

| Limit | Default | Refusal |
| --- | --- | --- |
| The finished file | 128 MiB | `output-too-large` |
| Bytes inspected: the decompressed transcript plus Activity values | 256 MiB | `source-too-large` |
| One stored record: a transcript line, an Activity row or an event | 16 MiB | `record-too-large` |
| Pi entries whose branch can be worked out | 200,000 | none; `branches.status` is `unknown` |

Other refusals: `source-unsupported` (the backend cannot supply this session's
transcript), `source-changed` (it changed while it was read; try again),
`activity-snapshot-unavailable`, `activity-changed`, `artifact-capacity` and
`activity-size-unenforceable`, which the next section explains.

These limits bound what the export keeps in memory by design: at most one
transcript line, or one Activity value in 1 MiB pieces, at a time. They are not
a promise about the process's resident memory.

## Preparing, storing and fetching

The server prepares the whole file, reads it back to check it, and only then
offers it. What is offered never changes.

- **One preparation at a time.** A second request is refused with
  `preparation-busy` before anything is read. Nothing is queued. A cancelled
  preparation keeps the slot until it has really stopped.
- **Storage.** Finished files and the one being prepared share 512 MiB in the
  private directory `<DB_PATH>.exports`. A preparation first reserves the
  largest file it may write (128 MiB and 64 KiB for bookkeeping), which leaves
  room for **three** exports of that size, finished and preparing together. A
  finished file then counts with the disk it really uses. The index of tool
  calls a preparation needs is granted from the same 512 MiB while it runs.
  Without room the request is refused with `artifact-capacity`; `freesAt` says
  when the next stored export expires. An export that has not expired is never
  removed to make room.
- **Lifetime.** One hour from the end of the check. Fetching an export does not
  extend it. A new request then gets `expired`.
- **Fetches.** Two at a time, shared by every way of fetching; a third is
  refused with `transfer-busy`. One that started before the export expired may
  finish, within one hour of its start. `sent` means the server handed over
  every byte. It does not show that the other side saved them. Any other end is
  `incomplete`, with the bytes sent.
- **Who.** Over HTTP, only the owner in person, for a chat of their own. An
  agent can only export the session its bridge is bound to. This is checked at
  the request, while preparing, before the file is offered and for every chunk
  sent. When the right ends, so does the export.
- **Deleting the chat** removes its exports.

Every server process on one database shares the store and these limits.
A process that dies leaves nothing behind that is offered: the next one marks
its preparation `interrupted` and frees the disk. A process that is only slow
or stopped keeps its work. A file that cannot be deleted stays counted and is
tried again every minute. The store is disposable; with the server stopped, the
directory can be deleted.

A download loses the export only when the stored file is gone or is not the one
that was checked. A file that cannot be opened or read for now, for example
while the server has no file handle left, answers `store-unavailable` with
reason `io`, and the export stays ready until it expires.

Refusals here: `preparation-busy`, `artifact-capacity`, `transfer-busy`,
`expired`, `cancelled`, `revoked`, `not-permitted`, `interrupted`,
`storage-full` (the disk itself), `artifact-lost` (the stored file is gone or
changed) and `store-unavailable`, whose `reason` is `closing`,
`no-database-file`, `unsafe-directory`, `busy`, `damaged` or `io`.

[Hosting](hosting/README.md#session-evidence-export) shows how to change the
limits.

## Exporting from the chat app

- **A session's menu** in the session list has **Export session evidence…** for
  every session, whether or not it is the chat in view.
- **The desktop command palette** has **Export this session**, for the chat in
  view. Without one it says to open a session first.

Both open one sheet that names the session it is about. Closing the sheet does
not stop a preparation; opening it again shows where it is. The gauge shows how
much of the source limit was read. It is not a percentage of the work. The
sheet shows counts, never content from the file. It can say that the server
sent the file, not that your browser saved it.

## Exporting from the agent

New interactive sessions have two tools
([contract](integration-contract/mcp.md#session-export-tools-additive-0470-2778)).
Neither takes a session: both act on the conversation they are called in.

- `session_export` prepares the file, exactly as the app does, and shows you a
  card to download it from. The agent gets the size, checksum, coverage and an
  export id. It gets no content and no path.
- `session_export_fetch` copies that file into the turn's temporary files,
  under `/tmp/brain-exports/`, when the agent has to read it. The space is
  checked first, the copy uses one of the two fetches, and its path is given
  only after the copied bytes were read back and match.

A copy counts against the turn's
[temporary files](hosting/agent-workers.md#turn-temp-allowance-and-the-turn_temp-tool)
and is gone when the turn ends. A link to it in an answer never copies it into
the brain. This rule follows the directory: an agent that copies the file
elsewhere in `/tmp` itself and links that has made an ordinary file.

An export made by the agent holds everything this document describes, including
results of tools that the current chat provider would not be shown again. The
owner's own agent can export the owner's chat. A delegated agent's account can
export only its own chats, and only through these tools.

Refusals of a copy, besides those above: `no-worker` (the turn has no temporary
files), `worker-capacity` (it does not fit; nothing was copied), `unknown-export`
(this conversation has no export with that id) and `incomplete` (the copy could
not be finished and checked). A partial copy that could not be removed is
reported as `residual`, never as a finished one.

When someone asks for a transcript, the agent is told to use these tools and
never to write one from memory and call it the original. On
`activity-size-unenforceable` it says that the server needs attention, and
stops.

## When an export is refused

A refusal makes no file and shortens nothing. `retry` says whether asking again
can succeed with nothing else changed. The app and the agent's tools give the
same names.

| Refusal | What to do |
| --- | --- |
| `source-unsupported` | Nothing here helps: this server cannot read a stored transcript for the session. |
| `source-changed`, `activity-changed` | Wait until the session's running turn has ended, then try again. |
| `activity-snapshot-unavailable` | Try again in a moment. If it stays, the operator checks that the server can still read its database. |
| `source-too-large`, `record-too-large`, `output-too-large` | The answer names the limit. The operator can raise it in the [server's configuration](hosting/README.md#session-evidence-export). |
| `artifact-capacity` | Wait until `freesAt`, or discard a finished export of yours. The operator can raise `poolBytes`. |
| `activity-size-unenforceable` | The server needs a newer SQLite. Trying again does not help. The operator follows [Hosting](hosting/README.md#session-evidence-export). |
| `preparation-busy` | Another session is being prepared. Try again when it has ended. |
| `transfer-busy` | The file is still ready. Try again when another fetch has ended. |
| `expired`, `artifact-lost` | Prepare a new export. It holds the records as they are then. |
| `cancelled`, `interrupted` | Prepare it again. |
| `revoked`, `not-permitted` | The login may not export this chat. Sign in as the owner of the chat. |
| `storage-full` | The operator frees disk space for the server. |
| `store-unavailable` | `closing` and `busy` end on their own. For `no-database-file`, `unsafe-directory`, `damaged` and `io` the operator checks `<DB_PATH>.exports` and the server's log. An export that was ready stays ready. |
| `preparation-failed` | Try again once. If it stays, the server's log says why. |

Only a copy for the agent can give these:

| Refusal | What to do |
| --- | --- |
| `no-worker` | Nothing here helps: this turn has no temporary files. Download the file from the card. |
| `worker-capacity` | Remove temporary files the turn no longer needs, then fetch it again, or download it from the card. |
| `unknown-export` | Call `session_export` in this conversation and use the id it gives. |
| `incomplete` | Fetch it again if `retry` is true. Otherwise download it from the card. |

## The SQLite requirement

The export measures an Activity value before SQLite returns it, with
`octet_length`, which SQLite has had since 3.43. A server that loaded an older
library refuses every export with `activity-size-unenforceable` before it reads
anything. There is no fallback that skips Activity or measures it afterwards.

The server logs the library it loaded when it starts:

```text
session export: SQLite 3.53.4 (2026-07-24 …) — octet_length supported
```

The [list of a session's exports](http-api.md#session-exports-additive-0470-2778)
says the same over HTTP: `limits.sqlite` holds the version that is loaded and
whether it is supported. Every export checks again before it reads anything, and
its result replaces the one from startup; `checkedAt` says when it was found.

[Hosting](hosting/README.md#session-evidence-export) says what to do when that
line says `unsupported`.
