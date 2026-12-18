---
"@schlessera/brain": minor
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-host-runtime": patch
---

An agent can now find out that an optional first-party module would add a missing capability, instead of improvising one (#5705).

`brain module list --json` adds a `catalogue` key: the first-party modules the brain neither declares in `package.json` nor configures, each with its `key`, its one-line `description` and an `install` step addressed to the brain's owner. `enabled` and `available` are unchanged, and human output does not show the catalogue.

New hosted sessions carry one fixed system-prompt line: before improvising a capability the brain lacks, such as scraping video pages, run `brain module list --json` and report the matching `catalogue` entry's install hint to the owner rather than attempting the install. Existing sessions keep their prompt.

The sandbox note's provider-relay line now says video goes through the relay only for `brain video watch` when the video module is enabled, and the core `share` skill tells the owner how to add the video module when it is not enabled.
