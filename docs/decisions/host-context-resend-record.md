# Record which host facts a turn resends, and why acknowledgement missed

**2026-12-18, [#6505](https://github.com/schlessera/brain-kit/issues/6505)**,
follow-up D5 of the [#5697](https://github.com/schlessera/brain-kit/issues/5697)
spike (cut C8).

## The problem

On a self-hosted instance about half of all user turns carried a host-context
block of about 9–10 KB. The #5697 capture shows a plain follow-up on the same
device resends nothing, so the rate comes either from inputs that change
between turns or from acknowledgements that miss. A miss is silent: the next
turn resends every key. Nothing recorded which happened, so the fixes that
follow (#6506, the device probe, posture switches) could not be ranked.

## Decision

**One content-free record per interactive turn.** `prepare` on the store
`sessionPromptContext` returns (`packages/ui-sdk/src/server/session-prompt-context.ts`)
names each fact its block carries with the UTF-8 byte length of the text it
carries for that fact (only the changed lines when, since #6506, a fact is sent
as those). The Claude backend reports those keys and sizes as the
`host_context_resend` activity event once the turn's acknowledgement ran or
was skipped (`createClaudeSdkTurn`, `packages/ui-backend-claude/src/sdk-options.ts`).
Keys are host identifiers; sizes are integers. No value, path or fact text is
recorded, because a fact such as the sandbox note or the device description
describes the owner's machine.

**A reason code for each silent miss.** `acknowledgeClaudeContext`
(`packages/ui-backend-claude/src/prompt-context.ts`) returns why it did not
acknowledge: `no_transcript` (absent or empty) or `text_differs` (no owned
entry with the prepared text). A worker that fails to finish throws before
acknowledgement runs, and the turn reports `worker_finish_failed`. A transcript
the host refuses (an alias, a special or oversized file, a read error) still
fails the turn, as before, and the turn reports `transcript_refused` before
the error propagates, so every turn whose prompt was released keeps its record.

**Owner surfaces only.** The host keeps the first valid record per interactive
turn on the run's root span (`hostContextRecord`,
`packages/ui-server/src/activity/host-context.ts`), copying `key` and `bytes`
and refusing a record whose key is not an identifier, so a backend cannot put
fact text there. Run detail serves it as `hostContext`, and the window stats
sum it per key and per reason, beside the cache diagnostics of #2050, so a
week of records ranks the causes in one request. Neither reaches the
`query_activity` tool or any provider request
([provider-history.md](provider-history.md)).

## Not decided here

- Fixing any miss path or changing what is resent: that follows the data.
- The Pi backend: `prepare` gives it the keys and sizes, but it reports no
  event yet.
- Token counts: bytes only, so no model or key is needed to read the record.
