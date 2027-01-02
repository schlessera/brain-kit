---
"@schlessera/brain-ui-server": patch
---

Changing or undoing a Calendar event no longer gets slower as the brain keeps more records of other Google changes. Before each such request the host read and parsed every record of the brain, in every chat, to find evidence about that one event. It now goes straight to the records that name the event. What counts as evidence, and every decision made from it, is unchanged.
