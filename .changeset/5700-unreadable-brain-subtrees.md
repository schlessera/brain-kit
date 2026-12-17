---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-kit": minor
"@schlessera/brain-ui-react": minor
---

A directory inside the brain that the server's user cannot read no longer fails every maintenance launch. The Git attribute walk that runs before each launch skips a directory below the brain root that it cannot list or search (`EACCES` or `EPERM`), so the hourly scratch prune, the `brain --version` probe and other `brain` commands keep running. The skipped directory contributes no Git attributes, and its tracked files are neither masked nor reported as deleted. An unreadable brain root, or any other error, still refuses the launch.

Each launch that skips a directory logs one `WARN` with every skipped path and its error code. `GET /api/status` and `POST /api/status/worker-host` carry the latest attribute walk's skips as `runtime.workerHost.unreadableSubtrees` (`{ checkedAt, paths, more }`, at most 20 paths plus a count of the rest; typed as `UnreadableSubtreesStatus`). A walk that skips nothing removes it, and a launch that walks nothing (Git inputs collected privately under a separate worker identity, or no Git metadata) leaves it unchanged. `brain-ui-cron` launches write the `WARN` to stderr. `@schlessera/brain-ui-kit` adds `UnreadableFoldersNotice`, and the app's worker host notices show it above the composer while the entry is present.
