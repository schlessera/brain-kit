# Stored web results outlive their executor for at most an hour

**2026-12-28, for [#2766](https://github.com/schlessera/brain-kit/issues/2766).**
Carries out the maintainer's
[2026-10-15 retention ruling A](https://github.com/schlessera/brain-kit/issues/1863)
on the web executor epic: a result is readable again in its own session after
an executor restart or a chat resume, within finite storage and time, and no
executor stays alive to provide that. This record settles where results live,
the bounds, and what the owner of a lost result is told.

## Decision

- **The host keeps the results, in the UI database.** The pinned extension
  writes each result to its Pi session's journal and restores it from there
  when a session starts. The executor reports every such entry to the host,
  and the host starts the session's next executor with the entries it kept.
  Pi's own session start then restores them. The broker saves a result before
  it answers the call that made it (`createWebBroker`,
  `packages/ui-server/src/web-tools/broker.ts`; `createWebResultStore`,
  `packages/ui-server/src/web-tools/result-store.ts`).
- **The owner is the exact login and chat.** Each read asks the store again by
  principal and session. The executor's own id never leaves the host and
  grants nothing. If another login of the same account continues the chat, it
  gets `unknown_handle` for the first login's results and searches again. That
  costs one repeated search; matching by account would widen who can read them.
- **Sixty minutes, counted from when the result was made.** That is also the
  maximum. The extension refuses to restore anything an hour old
  (`CACHE_TTL_MS` in its `storage.ts`), and the host does not rewrite a
  result's time to get around that. Reading a result does not extend it.
- **64 results and 16 MiB per chat, 64 MiB for the host.** The oldest result
  goes first. 64 is the number of handles an executor already kept. One result
  is at most 3 MiB, because it crosses to the host as one line of at most
  4 MiB, so a chat holds at least five of the largest and 64 averaging
  256 KiB. The host total is four full chats. These follow from the bounds in
  the code; nobody measured the sizes of results in real use, so the retention
  and both sizes can be set (`BRAIN_UI_WEB_RESULT_*`).
- **A changed web configuration or credential makes older results
  unreadable.** Each result carries a keyed digest of the extension pin, the
  host's web configuration and its provider keys. Neither is stored. An idle
  executor started under the old configuration is replaced at the next call. A
  rotation back makes the results readable again until they expire.
- **A lost result says why, to its owner only.** `result_expired` or
  `result_unavailable`, decided before an executor starts, with nothing
  searched again. The row stays for a day without its content so that the
  answer survives. Anyone else gets `unknown_handle`, as for a guessed handle.
- **Cleanup runs at start, every five minutes and on a read of an expired
  result.** Deleting a chat removes its rows, and a deleted chat stores nothing
  more. Stored bytes go with the last row that refers to them.

## If the store fails

The answers of the
[guard checklist](proportionate-containment.md#checklist-for-a-new-or-changed-guard):

- **Trigger:** a failed read or write of the result store. It does not cover a
  damaged record. The extension checks each one when it restores it, and a
  record it leaves out is answered as a failed read of that result.
- **Restriction:** a failed write restricts nothing: the result stays readable
  from its live executor. A failed read refuses that one `get_search_content`
  call as `unavailable`. Answering from the executor instead would skip the
  ownership and expiry check. Searches and fetches go on.
- **Recovery:** by itself, at the next call.
- **Record:** a `WARN` line in the server log, with the error's type only.
- **Isolation:** a failed read in one chat leaves every other chat's readable
  (`packages/ui-server/tests/web-result-store.test.ts`).

## Alternatives rejected

- **Keep the executor alive for the retention.** The ruling excludes it, and it
  does not survive a server restart.
- **Keep each session's private directory.** It holds a copy of the web
  configuration with its literal keys, and a directory has no quota or
  ownership check of its own.
- **Extend a result's life when it is read.** Its content is a snapshot of the
  web, and the extension would still refuse it after an hour.
- **Store results in the conversation.** They would become provider-facing
  history, which [provider-history.md](provider-history.md) rules out.

## Not covered

A chat that continues another one by handoff does not inherit its results: it
knows only its reviewed first message ([session-handoff.md](session-handoff.md)).
Result snapshots for a fork are
[#2767](https://github.com/schlessera/brain-kit/issues/2767).
