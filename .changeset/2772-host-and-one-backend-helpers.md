---
"@schlessera/brain-ui-sdk": minor
"@schlessera/brain-backend-claude": minor
"@schlessera/brain-backend-pi": minor
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-server": patch
---

`@schlessera/brain-ui-sdk/server` now exports `execWrapperSpawnOptions`, the spawn option a wrapped child needs, and `VERSION_PROBE_TIMEOUT_MS`, the time a runtime has to answer a probe. Each shipped backend exports how it names a painted mask: `claudeMaskFilename` and `claudeReportedMaskPath`, `piMaskFilename` and `piReportedMaskPath`. The server reads that rule from the loaded backend package. All six are experimental until 1.0. Behavior is unchanged.
