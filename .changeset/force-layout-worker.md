---
"@schlessera/brain-ui-react": minor
---

Pass the new graph layout worker URL to run force iterations off the main thread. Without a worker, the graph can pause within an iteration to handle input. Both modes yield during placement and between indexing and drawing the first force scene.
