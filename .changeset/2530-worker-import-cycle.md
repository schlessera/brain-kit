---
"@schlessera/brain-host-runtime": patch
---

Break the import cycle between the worker launcher, its sandbox and the maintenance worker. Sandbox preparation and the scratch check now live in modules above the launcher, so importing any one of them first initializes the same way. Exports and worker behaviour are unchanged.
