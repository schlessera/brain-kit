---
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

Sync now commits mechanical-edit operations to `.brain-cache/mtime-acknowledgements.json`, combines concurrent changes across clones and reports whether the snapshot reached a local commit or the remote. Hosted sync distinguishes publication to the mirror from a successful outward push. The paths and hashes of gitignored or uncommitted markdown stay in the local index, and provider-restricted turns cannot read the checkpoint. `brain sync push` refuses a `main` that dropped committed operations. Pulls still rebase by default, but merge when both sides recorded acknowledgements. A damaged index or an invalid checkpoint holds back only acknowledgements: notes still sync, also from a hosted sync, and the run ends `failed` with the cause. `checkpoint.contentSynced` in the sync JSON marks that case. An edit of the checkpoint that sync cannot commit is kept exactly as you left it while new remote commits are pulled. To stop sharing acknowledgements, remove the file from Git and ignore it: sync publishes that removal instead of restoring the file.
