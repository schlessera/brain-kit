---
"@schlessera/brain-ui-server": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-ui-react": minor
---

**Breaking (pre-1.0):** saved GitHub repository and owner rules now trust verified immutable input (#3615). This is the repository half of the G6 supersession the session-safety ruling records: an input a rule trusts no longer restricts its chat.

A `reference_read` whose bytes the host read from a sealed managed acquisition records its input occurrence before it returns a byte. When a saved repository or owner rule matches the read's fresh stable identity, its approved owner and its same-owner rename evidence under a healthy policy, the occurrence carries `github_read` provenance and a trusted admission naming the rule, policy hash and trust revision, and creates no unresolved trigger. Otherwise it is ordinary workspace input, as before. A policy Settings can only keep as last valid (invalid, unreadable or a symlink) trusts nothing until a fresh valid policy is read; a transfer, a reused repository name or owner namespace, missing metadata, a rule removed before the bytes return and a result that is not exactly the prepared bytes all leave the input untrusted. Worktree, source-view, shell and file-tool reads of repository content never inherit a rule. Rules grant no private access, recipient permission, Git write or byte allowance, and removing one affects only later reads.

Settings' `capabilities.repositoryRules` is true on a host whose immutable reads apply the rules, which enables adding and editing repository and owner rules there. `server_hello.safetyCapabilities` keeps `repositoryRules: false`.

Session safety history adds `sessionSafetyRepositoryProvenance` to `server_hello.capabilities` and the opt-in `includeRepositoryProvenance` on `safety_read` (`repositories=1` over HTTP). Only an opted-in reader receives `github_read` provenance and the trusted admission of a file input; others receive null provenance and no admission for that record, and show it for review. The chat policy panel names such a read's repository and commit.

"Trust this repository": an untrusted immutable read keeps its verified `github_read` provenance, and its own row in the chat policy panel offers "Always allow…" for that repository when the host advertises `sessionSafetyRepositoryRules`. The combined review takes `future.scope: "repository"`, verifies the repository's identity again at review, saves an incoming-only repository rule and accepts only that input; its prepared review now carries `review.repositoryIdentity`. Owner-wide rules stay in Settings.
