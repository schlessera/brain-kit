---
"@schlessera/brain-host-runtime": patch
---

A native stage's deletion that its worker's unknown end refused, a prepared native output's or a native maintenance stage's, is no longer run once and forgotten when that end is confirmed. It becomes an entry of the process's cleanup reconciler, run at once and retried on the reconciler's capped backoff until it succeeds, keeping the stage, its checkpoint reference and its output-staging capacity meanwhile and releasing them once. The process's shutdown stops the retries: no attempt starts after it, though one already running may still finish. Each distinct cause of a failed deletion is one `worker_cleanup` line on the host's log, with `site: "native_stage"`, the stage's id, what it keeps, and the error's class and code where each is one the host knows, never its message; a deletion that succeeds after a failure is one `resolved` line.
