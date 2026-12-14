# Shorten the proof that holds up a merge

[Issue #6195](https://github.com/schlessera/brain-kit/issues/6195) targets
under 30 minutes from local preflight start to the squash's own green main
run. This amends [server-side merge](server-side-merge.md) and the
[unit partition counts](hosted-proof-topology.md). The [FIFO
queue](merge-queue.md) and the exact candidate gates still apply.

## Use the time before a merge reaches the front

Opening a ready PR starts confirmation. A second ready transition cancels
that work. For a core PR with `confirm=true`, the merge job checks the newest
CI run's changeset receipt for a confirming event and the exact head and
base (`currentConfirmation`, `scripts/merge/land.ts`). It can wait for that
run while holding the slot. A failure or superseded attempt refuses the merge.
A server-side refresh requests a new confirmation. Only the complete
aggregate, individual checkout evidence and live gates authorize a squash.

## Give the serialized proof more runners

On [main](https://github.com/schlessera/brain-kit/actions/runs/49302657668),
the eight unit jobs spent 393–656 seconds in unit proof. Replaying all 2,117
completed file times against the existing weights gave a maximum of 609,
355 and 309 seconds at eight, twelve and sixteen partitions respectively.
These estimates divide each partition's total by two workers and exclude
setup, contention and indivisible files.

Ready confirmation uses up to 16 partitions. The other cadences use up to 12
because heavy proof can run alongside them (`UNIT_PARTITIONS`,
`scripts/proof-shards.ts`). Each additional job pays for checkout, install
and runtime setup. Keep two workers per partition, the same discovery and
the same reviewed weights and repetition budgets. Measure the slowest job
and total runner time when comparing epochs.

## Limit cold image acquisition

One [browser job](https://github.com/schlessera/brain-kit/issues/6187)
spent 834 seconds pulling an image that its siblings fetched in 23 and 40
seconds. Before offline execution, `prepareBrowserImage`
(`scripts/ci-browser-image.ts`) checks for the exact digest. On a cold
runner it gives a pull two minutes, reaps a stalled client and retries the
same digest once. A pull error, a second timeout or missing digest evidence
fails setup. No test is retried and no job or test deadline changes.
