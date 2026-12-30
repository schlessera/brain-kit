---
"@schlessera/brain": minor
"@schlessera/brain-ui-server": minor
---

Add `@schlessera/brain/host` for capture planning, indexing, document edits,
review, compute and site permission. The server checks its optional core peer
before using each supported entry. Hosts using those operations should install
the matching core release. Graph, voice and storage retain their own minima.
Graph and voice with core 0.40 through 0.43.1 now read the index in
`.brain-index/` instead of a leftover root-level `brain.db`.
