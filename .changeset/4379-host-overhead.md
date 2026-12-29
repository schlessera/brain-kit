---
"@schlessera/brain-ui-server": patch
"@schlessera/brain-host-runtime": patch
"@schlessera/brain-ui-sdk": minor
---

A maintenance report the host cannot use is named instead of shown in part: an oversized, unfinished or unreadable report becomes one `report` step with the reason. A report without exactly one Git step is now `maintenance_report_invalid`. When only the final read of a finished run's output fails, the index and registry are still published and only the Git result is discarded. A scheduled run records that reason beside its exit code. `MaintenanceResult` gains the optional `stdoutReadFailed`.
