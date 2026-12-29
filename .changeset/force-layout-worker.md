---
"@schlessera/brain-ui-react": minor
---

Pass the new graph layout worker URL to run force iterations off the main thread. Without a worker, the graph yields between small batches. Both modes yield during placement so large graphs stay responsive as they appear.
