# A surviving tab waits for the share review lock

The [2026-10-22 ruling](https://github.com/schlessera/brain-kit/issues/2573#issuecomment-6338197315)
replaces the one-second recovery scan from [#1804](https://github.com/schlessera/brain-kit/issues/1804).
A tab can disappear during review, and a suspended tab can resume a long upload.
An elapsed timeout cannot safely distinguish the two.

Queue one native Web Lock request per known share behind its current owner.
The lock spans review and upload. On grant, recover from durable storage and
return immediately if the share is gone. Stop waiting when the last consumer
of the account session leaves. A tab without Web Locks keeps the original
and reports that review is unavailable.

Account-scoped broadcasts prompt another read when a share is claimed,
confirmed or retired. They carry only the change kind and share ID. A message
cannot confer ownership or consent. The
[offline retention rules](design-kit/offline-continuity.md) still apply.

Scan on mount, on return to the foreground and once per visible minute to
cover missed messages or a lost lock request. Use the same wake-ups before
loading the review component, so the lazy gate stays quiet between scans.
