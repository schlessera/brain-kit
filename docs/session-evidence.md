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
2. **Credential and settings files.** The result of a file read becomes
   `{"excluded":"config-path","bytes":n}` when the call names `.env`, `.env.*`,
   `*.key`, `*.pem`, `auth.json`, `credentials*`, `brain.config.*`, anything
   under `.claude/` or `.pi/`, or a settings file of this host. Names are
   compared without regard to case.
3. **Results that cannot be checked.** A result whose call is missing, or whose
   call names no path that can be read, becomes
   `{"excluded":"unverifiable-call","bytes":n}`. The file prefers leaving out a
   harmless result to exporting an unchecked one.
4. **Runtime configuration entries** are counted, without content.
5. **Recorded thinking** is counted and its position kept. The text is never
   written.
6. **Images and other binary attachments** are counted with their size.
7. **Principals.** Activity's account columns are never read into the file.

What these rules do not cover:

- A shell command can print a secret, for example `env` or `cat .env`. Rule 2
  applies to the runtimes' own file readers, not to shells.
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

An export runs under four limits, and exceeding one refuses the whole export.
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

## The SQLite requirement

The export measures an Activity value before SQLite returns it, with
`octet_length`, which SQLite has had since 3.43. A server that loaded an older
library refuses every export with `activity-size-unenforceable` before it reads
anything. There is no fallback that skips Activity or measures it afterwards.

The server logs the library it loaded when it starts:

```text
session export: SQLite 3.53.4 (2026-07-24 …) — octet_length supported
```

[Hosting](hosting/README.md#session-evidence-export) says what to do when that
line says `unsupported`.
