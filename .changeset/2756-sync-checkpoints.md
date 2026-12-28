---
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

Sync now commits mechanical-edit operations to `.brain-cache/mtime-acknowledgements.json`, combines concurrent changes across clones and reports whether the snapshot reached a local commit or the remote. Hosted sync distinguishes publication to the mirror from a successful outward push. The paths and hashes of gitignored or uncommitted markdown stay in the local index, and provider-restricted turns cannot read the checkpoint. `brain sync push` refuses a `HEAD` that dropped committed operations. A damaged index or an invalid checkpoint holds back only acknowledgements: notes still sync, and the run ends `failed` with the cause.
