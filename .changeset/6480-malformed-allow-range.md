---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
---

A malformed `ssrf.allowRanges` entry in the host's `web-search.json` no longer stops the host web executor from launching (#6480). The entry allows no range, the valid entries still apply, and the host log reports each malformed entry once (`web executor configuration: ignored a malformed ssrf.allowRanges entry`). A non-string entry, an `allowRanges` that is not a list and an `ssrf` that is not an object are reported the same way instead of being dropped silently. An allow range's prefix must now be plain decimal digits: `10.0.0.0/` and `10.0.0.0/8/24` are malformed rather than read as `/0` or `/8`.
