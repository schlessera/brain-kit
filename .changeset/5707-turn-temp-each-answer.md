---
"@schlessera/brain-common": patch
"@schlessera/brain-host-runtime": patch
---

The sandbox note's turn-temp rule now says that each answer is a new turn: nothing in turn temp survives into the next answer of the same conversation, so a `/tmp` or `$BRAIN_WORKER_SCRATCH` path made earlier no longer exists (#5707). When `.brain/scratch/` is writable, its line adds that it also keeps work in progress a later answer needs, and that this is `.brain/scratch/`, not `$BRAIN_WORKER_SCRATCH`. Core's read-only refusal repeats the rule word for word. A live session receives the reworded note once, on its next turn, as new host context; the restricted (autonomous) note is unchanged.
